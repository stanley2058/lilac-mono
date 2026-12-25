use crate::cx::{Cx, Fallible};
use crate::identity::identity_matches;
use crate::infrastructure::has_export_modifier;
use crate::model::{SqliteTransactionAdapterRegistration, SqliteTransactionConsumerRegistration};
use crate::registry::is_callable_implementation;
use crate::result_boundaries::node_is_within;
use crate::symbols::is_const_variable;
use crate::ts::*;
use crate::types::{BETTER_RESULT, MAX_VISITED_PROPERTIES, signature_name};

const BUN_SQLITE: &str = "bun:sqlite";

struct Transaction {
    registration: &'static SqliteTransactionAdapterRegistration,
    adapter: Node,
    sentinel: Option<Symbol>,
    operation: Option<Symbol>,
    call: Option<Node>,
    callback: Option<Node>,
    capture: Option<Node>,
    captured: Set<Symbol>,
    causes: Set<Symbol>,
    callback_state: Set<Symbol>,
}

struct StoredSentinel {
    creation: Node,
    err_branch: Node,
}

#[derive(Default)]
struct Evidence {
    stored_sentinels: Vec<StoredSentinel>,
    panic_classifier_calls: Vec<Node>,
    driver_classifier_calls: Vec<Node>,
    /// Where the adapter first treats the captured cause as an ordinary failure.
    first_classification: Option<u32>,
    first_panic_rethrow: Option<u32>,
    sentinel_thrown: bool,
    sentinel_recognized: bool,
    driver_error_returned: bool,
    unknown_rethrown: bool,
    atomicity_escalated: bool,
}

impl Evidence {
    fn note_classification(&mut self, node: Node) {
        let position = node.start();
        let first = self.first_classification.unwrap_or(position);
        self.first_classification = Some(first.min(position));
    }

    fn panic_controls_rethrow(&self) -> bool {
        self.first_panic_rethrow.is_some_and(|rethrow| {
            self.first_classification
                .is_none_or(|classification| rethrow < classification)
        })
    }

    fn problems(&self) -> impl Iterator<Item = &'static str> {
        unmet([
            (
                self.sentinel_thrown,
                "raw driver callback does not throw the rollback sentinel",
            ),
            (
                self.sentinel_recognized,
                "adapter does not recognize the exact rollback sentinel",
            ),
            (
                self.panic_controls_rethrow(),
                "exact Panic classifier result does not control rethrow of the captured cause",
            ),
            (
                self.driver_error_returned,
                "returned driver Err does not derive from the exact SQLite driver classifier result",
            ),
            (
                self.unknown_rethrown,
                "adapter does not rethrow unknown defects",
            ),
            (
                self.atomicity_escalated,
                "adapter does not escalate unknown transaction atomicity",
            ),
        ])
    }
}

fn unmet<const N: usize>(
    requirements: [(bool, &'static str); N],
) -> impl Iterator<Item = &'static str> {
    requirements
        .into_iter()
        .filter_map(|(met, problem)| (!met).then_some(problem))
}

fn is_named_class(node: Node) -> bool {
    is_class_declaration(node) && node.name().is_some()
}

fn enclosing_within(node: Node, boundary: Node, accepts: fn(Node) -> bool) -> Option<Node> {
    node.ancestors()
        .take_while(|owner| *owner != boundary)
        .find(|owner| accepts(*owner))
}

fn plain_first_argument(call: Node) -> Option<Node> {
    let argument = call.arguments().first().copied()?;
    (!is_spread_element(argument)).then_some(argument)
}

/// Whether the inline driver callback itself holds the node, not a function nested in it.
fn is_run_by_driver(node: Node, transaction: &Transaction) -> bool {
    let callback = transaction
        .call
        .and_then(plain_first_argument)
        .map(unwrap_expression);
    let holder = node.ancestors().find(|owner| is_function_like(*owner));
    holder.is_some() && holder == callback
}

fn branch_guarantees_throw(branch: Node, thrown: Node) -> bool {
    if branch == thrown {
        return true;
    }
    is_block(branch)
        && matches!(branch.statements(), [only] if branch_guarantees_throw(*only, thrown))
}

impl Cx<'_> {
    pub fn analyze_sqlite_transaction_adapter(
        &mut self,
        registration: &'static SqliteTransactionAdapterRegistration,
    ) -> Fallible {
        let adapter = self.require_registered_node(
            "SQLite transaction adapter",
            None,
            &registration.identity,
            is_callable_implementation,
        )?;
        let sentinel = self.require_registered_node(
            "SQLite rollback sentinel",
            None,
            &registration.rollback_sentinel,
            is_named_class,
        )?;
        let classifier = self.require_registered_node(
            "SQLite driver error classifier",
            None,
            &registration.driver_error_classifier,
            is_callable_implementation,
        )?;
        let transaction = self.sqlite_transaction(registration, adapter, sentinel);
        let evidence = self.transaction_evidence(&transaction);

        let mut problems = self.adapter_signature_problems(registration, adapter);
        problems.extend(self.transaction_call_problems(&transaction));
        problems.extend(evidence.problems());
        problems.extend(unmet([(
            !has_export_modifier(sentinel),
            "rollback sentinel is exported instead of private",
        )]));
        problems.extend(self.driver_classifier_problems(classifier));
        if problems.is_empty() {
            return Ok(());
        }
        self.report(
            "architecture/sqlite-transaction-adapter-contract",
            adapter,
            format!(
                "SQLite transaction adapter {} is invalid: {}.",
                registration.identity.export_name,
                problems.join("; "),
            ),
            "Use one private rollback sentinel inside the raw callback, preserve Panic exactly, map only classified driver failures, and rethrow unknown defects.",
        );
        Ok(())
    }

    fn sqlite_transaction(
        &mut self,
        registration: &'static SqliteTransactionAdapterRegistration,
        adapter: Node,
        sentinel: Node,
    ) -> Transaction {
        let call = self.find_driver_transaction(adapter);
        let callback = call.and_then(plain_first_argument).and_then(|callback| {
            self.callable_expression_declaration(callback, &mut Set::default())
        });
        let capture = call.and_then(|call| self.enclosing_result_try_capture(call));
        let captured: Set<Symbol> = capture
            .and_then(|capture| self.variable_symbol_for_expression(capture))
            .into_iter()
            .collect();
        let causes = self.captured_cause_symbols(adapter, &captured);
        let operation = adapter.parameters().get(registration.operation_parameter);
        Transaction {
            registration,
            adapter,
            sentinel: sentinel
                .name()
                .and_then(|name| self.canonical_symbol_at(name)),
            operation: operation
                .and_then(|operation| operation.name())
                .and_then(|name| self.symbol_at(name)),
            call,
            callback,
            capture,
            captured,
            causes: self.symbols_derived_within(adapter, causes),
            callback_state: callback
                .map(|callback| self.symbols_assigned_within(callback))
                .unwrap_or_default(),
        }
    }

    fn find_driver_transaction(&mut self, node: Node) -> Option<Node> {
        if is_call_expression(node) {
            let signature = self.resolved_signature(node);
            if self.signature_comes_from(signature, BUN_SQLITE)
                && signature_name(signature) == Some("transaction")
            {
                return Some(node);
            }
        }
        let mut found = None;
        any_child(node, |child| {
            found = self.find_driver_transaction(child);
            found.is_some()
        });
        found
    }

    fn transaction_evidence(&mut self, transaction: &Transaction) -> Evidence {
        let mut evidence = Evidence::default();
        each_node(transaction.adapter, &mut |node| match node.kind() {
            Kind::CallExpression => self.note_classifier_call(node, transaction, &mut evidence),
            Kind::BinaryExpression => self.note_sentinel_use(node, transaction, &mut evidence),
            Kind::ThrowStatement => self.note_throw(node, transaction, &mut evidence),
            Kind::NewExpression => {
                evidence.atomicity_escalated |= self.escalates_unknown_atomicity(node, transaction);
            }
            _ => {}
        });
        // Where a cause goes is known only once every classifier call is.
        each_node(transaction.adapter, &mut |node| match node.kind() {
            Kind::ThrowStatement if self.is_panic_rethrow(node, transaction, &evidence) => {
                evidence.first_panic_rethrow.get_or_insert(node.start());
            }
            Kind::ReturnStatement => {
                evidence.driver_error_returned |= self.returns_driver_error(node, &evidence);
            }
            _ => {}
        });
        evidence
    }

    fn note_classifier_call(
        &mut self,
        call: Node,
        transaction: &Transaction,
        evidence: &mut Evidence,
    ) {
        let classifies_cause = plain_first_argument(call)
            .is_some_and(|argument| self.is_exact_captured_cause(argument, transaction));
        if !classifies_cause {
            return;
        }
        let registration = transaction.registration;
        if self.external_call_matches(call, &registration.panic_classifier) {
            evidence.panic_classifier_calls.push(call);
        }
        if self.calls_driver_classifier(call, registration) {
            evidence.driver_classifier_calls.push(call);
            evidence.note_classification(call);
        }
    }

    fn calls_driver_classifier(
        &mut self,
        call: Node,
        registration: &SqliteTransactionAdapterRegistration,
    ) -> bool {
        let declaration = self.resolved_signature(call).declaration();
        declaration.is_some_and(|declaration| {
            identity_matches(
                &registration.driver_error_classifier,
                self.identity(declaration),
            )
        })
    }

    fn note_sentinel_use(
        &mut self,
        node: Node,
        transaction: &Transaction,
        evidence: &mut Evidence,
    ) {
        match operator(node) {
            Kind::EqualsToken => {
                let stored = self.stored_sentinel(node, transaction);
                evidence.stored_sentinels.extend(stored);
            }
            Kind::InstanceOfKeyword if self.is_captured_cause(left(node), transaction) => {
                let class = unwrap_expression(right(node));
                if class.source_text() == "Error" {
                    evidence.note_classification(node);
                }
                evidence.sentinel_recognized |= self.names_sentinel(class, transaction);
            }
            Kind::EqualsEqualsEqualsToken | Kind::EqualsEqualsToken => {
                evidence.sentinel_recognized |=
                    self.compares_cause_to_sentinel(left(node), right(node), transaction)
                        || self.compares_cause_to_sentinel(right(node), left(node), transaction);
            }
            _ => {}
        }
    }

    fn compares_cause_to_sentinel(
        &mut self,
        cause: Node,
        sentinel: Node,
        transaction: &Transaction,
    ) -> bool {
        self.is_captured_cause(cause, transaction) && self.is_sentinel(sentinel, transaction)
    }

    fn note_throw(&mut self, node: Node, transaction: &Transaction, evidence: &mut Evidence) {
        let thrown = unwrap_expression(node.inner());
        if !is_identifier(thrown) {
            return;
        }
        evidence.sentinel_thrown |= is_run_by_driver(node, transaction)
            && self.throws_stored_sentinel(node, &evidence.stored_sentinels);
        evidence.unknown_rethrown |= self.is_captured_cause(thrown, transaction);
    }

    fn throws_stored_sentinel(&mut self, node: Node, stored: &[StoredSentinel]) -> bool {
        let thrown = unwrap_expression(node.inner());
        let source = self
            .symbol_at(thrown)
            .and_then(|symbol| self.latest_symbol_source(symbol, thrown))
            .map(unwrap_expression);
        stored.iter().any(|sentinel| {
            source == Some(sentinel.creation) && node_is_within(node, sentinel.err_branch)
        })
    }

    fn stored_sentinel(
        &mut self,
        assignment: Node,
        transaction: &Transaction,
    ) -> Option<StoredSentinel> {
        let stored = unwrap_expression(left(assignment));
        let created = unwrap_expression(right(assignment));
        if !is_run_by_driver(assignment, transaction)
            || !is_identifier(stored)
            || !is_new_expression(created)
            || !self.names_sentinel(created.inner(), transaction)
        {
            return None;
        }
        let result = unwrap_expression(*created.arguments().first()?);
        if !is_identifier(result) {
            return None;
        }
        let symbol = self.canonical_symbol_at(result)?;
        let source = self.stable_symbol_source(symbol, result)?;
        if !self.calls_operation(unwrap_expression(source), transaction) {
            return None;
        }
        let guard = enclosing_within(assignment, transaction.callback?, is_if_statement)?;
        let err_branch = guard.as_if_statement().then_statement;
        let condition = unwrap_expression(guard.inner());
        if !node_is_within(assignment, err_branch)
            || !is_call_expression(condition)
            || !self.is_immutable_local_result_err_guard(condition)
            || !self.expression_derives_from_symbols(
                condition,
                &Set::from_iter([symbol]),
                &mut Set::default(),
            )
        {
            return None;
        }
        Some(StoredSentinel {
            creation: created,
            err_branch,
        })
    }

    fn calls_operation(&mut self, value: Node, transaction: &Transaction) -> bool {
        is_call_expression(value)
            && transaction.operation.is_some()
            && self.symbol_at(value.inner()) == transaction.operation
    }

    fn escalates_unknown_atomicity(&mut self, created: Node, transaction: &Transaction) -> bool {
        let Some(class) = self.canonical_symbol_at(unwrap_expression(created.inner())) else {
            return false;
        };
        if class.get().name() != "Panic"
            || !self.symbol_comes_from_package(Some(class), BETTER_RESULT)
            || !created.source_text().contains("atomicity is unknown")
        {
            return false;
        }
        let adapter = transaction.adapter;
        enclosing_within(created, adapter, is_throw_statement)
            .and_then(|thrown| enclosing_within(thrown, adapter, is_if_statement))
            .is_some_and(|guard| {
                self.expression_derives_from_symbols(
                    guard.inner(),
                    &transaction.callback_state,
                    &mut Set::default(),
                )
            })
    }

    fn is_exact_captured_cause(&mut self, expression: Node, transaction: &Transaction) -> bool {
        let value = unwrap_expression(expression);
        let Some(symbol) = self.expression_symbol(value) else {
            return false;
        };
        transaction.causes.contains(&symbol) && !self.symbol_is_mutated(symbol, value.source_file())
    }

    fn is_captured_cause(&mut self, expression: Node, transaction: &Transaction) -> bool {
        self.expression_derives_exclusively_from_symbols(
            expression,
            &transaction.causes,
            &mut Set::default(),
        ) || self.expression_derives_from_captured_cause(
            expression,
            &transaction.captured,
            &mut Set::default(),
        )
    }

    fn is_sentinel(&mut self, expression: Node, transaction: &Transaction) -> bool {
        let value = unwrap_expression(expression);
        if is_new_expression(value) {
            return self.names_sentinel(value.inner(), transaction);
        }
        let Some(sentinel) = transaction.sentinel else {
            return false;
        };
        let value_type = self.type_at(value);
        self.type_contains_exact_symbol(value_type, sentinel, &mut Set::default())
    }

    fn names_sentinel(&mut self, class: Node, transaction: &Transaction) -> bool {
        transaction.sentinel.is_some() && self.canonical_symbol_at(class) == transaction.sentinel
    }

    fn is_panic_rethrow(
        &mut self,
        node: Node,
        transaction: &Transaction,
        evidence: &Evidence,
    ) -> bool {
        let thrown = node.inner();
        if !self.is_captured_cause(thrown, transaction) {
            return false;
        }
        node.ancestors()
            .take_while(|owner| *owner != transaction.adapter)
            .filter(|owner| {
                is_if_statement(*owner)
                    && branch_guarantees_throw(owner.as_if_statement().then_statement, node)
            })
            .any(|guard| {
                evidence.panic_classifier_calls.iter().any(|&call| {
                    plain_first_argument(call)
                        .is_some_and(|argument| self.same_canonical_symbol(argument, thrown))
                        && self.is_result_of_call(guard.inner(), call)
                })
            })
    }

    fn same_canonical_symbol(&mut self, first: Node, second: Node) -> bool {
        let first = self.expression_symbol(first);
        first.is_some() && first == self.expression_symbol(second)
    }

    fn is_result_of_call(&mut self, condition: Node, call: Node) -> bool {
        let value = unwrap_expression(condition);
        if value == call {
            return true;
        }
        self.expression_symbol(value)
            .and_then(|symbol| self.stable_symbol_source(symbol, value))
            .is_some_and(|source| unwrap_expression(source) == call)
    }

    fn returns_driver_error(&mut self, node: Node, evidence: &Evidence) -> bool {
        let Some(returned) = node.expression().map(unwrap_expression) else {
            return false;
        };
        if !is_call_expression(returned)
            || !self.calls_package_member(returned, BETTER_RESULT, "Result.err")
        {
            return false;
        }
        let Some(error) = plain_first_argument(returned).map(unwrap_expression) else {
            return false;
        };
        evidence
            .driver_classifier_calls
            .iter()
            .any(|call| self.holds_classified_error(error, *call))
    }

    fn holds_classified_error(&mut self, error: Node, call: Node) -> bool {
        let Some(symbol) = self.variable_symbol_for_expression(call) else {
            return false;
        };
        if self.expression_symbol(error) != Some(symbol) {
            return false;
        }
        let [declaration] = symbol.declarations() else {
            return false;
        };
        is_const_variable(*declaration)
            && declaration.initializer().map(unwrap_expression) == Some(call)
            && !self.symbol_is_mutated(symbol, error.source_file())
    }

    fn adapter_signature_problems(
        &mut self,
        registration: &SqliteTransactionAdapterRegistration,
        adapter: Node,
    ) -> Vec<&'static str> {
        let parameters = adapter.parameters();
        let database = parameters.get(registration.database_parameter);
        let takes_database = database.is_some_and(|database| {
            let database_type = self.type_at(*database);
            self.type_is_package_type(database_type, BUN_SQLITE, &["Database"])
        });
        let operation = parameters.get(registration.operation_parameter);
        let operation_returns_result = operation.is_some_and(|operation| {
            let operation_type = self.type_at(*operation);
            let signature = self.call_signatures(operation_type).first().copied();
            signature.is_some_and(|signature| self.returns_direct_result(signature))
        });
        let signature = self.declared_signature(adapter);
        unmet([
            (
                takes_database,
                "registered database parameter is not bun:sqlite Database",
            ),
            (
                operation_returns_result,
                "registered operation callback does not return Result",
            ),
            (
                self.returns_direct_result(signature),
                "adapter does not return a direct Result",
            ),
        ])
        .collect()
    }

    fn returns_direct_result(&mut self, signature: Signature) -> bool {
        let returned = self.return_type(signature);
        self.is_direct_result_type(returned)
    }

    fn transaction_call_problems(&mut self, transaction: &Transaction) -> Vec<&'static str> {
        let callback_returns_plain_value = transaction.callback.is_some_and(|callback| {
            let signature = self.declared_signature(callback);
            let returned = self.return_type(signature);
            !self.type_contains_result(returned, callback)
        });
        unmet([
            (
                transaction.call.is_some(),
                "adapter does not call bun:sqlite Database.transaction",
            ),
            (
                transaction.capture.is_some(),
                "raw driver call is not captured by object-form Result.try",
            ),
            (
                callback_returns_plain_value,
                "raw driver callback returns Result",
            ),
        ])
        .collect()
    }

    fn driver_classifier_problems(&mut self, classifier: Node) -> Vec<&'static str> {
        let untyped = TypeFlags::Any | TypeFlags::Unknown;
        let takes_typed_input = classifier
            .parameters()
            .first()
            .is_some_and(|input| !self.type_at(*input).has(untyped));
        let signature = self.declared_signature(classifier);
        let returned = self.return_type(signature);
        let returns_open_type = self.type_contains_flags_within(
            returned,
            untyped | TypeFlags::Never,
            classifier,
            false,
            MAX_VISITED_PROPERTIES,
        );
        unmet([
            (
                takes_typed_input,
                "driver classifier input is missing or untyped",
            ),
            (
                !returns_open_type,
                "driver classifier return is not a closed specific type",
            ),
        ])
        .collect()
    }

    pub fn analyze_sqlite_transaction_consumer(
        &mut self,
        registration: &'static SqliteTransactionConsumerRegistration,
    ) -> Fallible {
        let owner = self.require_registered_node(
            "SQLite transaction consumer",
            None,
            &registration.identity,
            is_callable_implementation,
        )?;
        if self.owner_calls(owner, &registration.adapter) {
            return Ok(());
        }
        self.report(
            "architecture/sqlite-transaction-consumer",
            owner,
            format!(
                "SQLite transaction consumer {} does not call registered adapter {}.",
                registration.identity.export_name,
                registration.adapter.identity.key(),
            ),
            "Route the transaction through the registered Result adapter; do not call the raw driver transaction API directly.",
        );
        Ok(())
    }
}
