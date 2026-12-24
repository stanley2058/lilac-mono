use crate::cx::{Cx, Fallible};
use crate::identity::{NodeIdentity, expression_name, identity_matches, identity_owns};
use crate::model::{
    ApprovedExceptionAdapter, CompatibilitySink, ExceptionAdapter, ExternalSymbolIdentity,
    FinalExceptionIdentity, SymbolIdentity,
};
use crate::registry::{function_has_implementation, is_implemented_callable};
use crate::ts::*;
use crate::types::{BETTER_RESULT, is_default_library_declaration};
use crate::unknown::declaration_owner_name;

pub const SIGNAL_HOST: &str = "signal-host";
pub const OBSERVE_PANIC: &str = "observe-panic";

const PANIC_CHECK: &str = "Panic.is";
const LANGUAGE_HOST_FAILURE_SIGNAL: &str = "language host failure signal";

#[derive(Default)]
struct PanicFlow {
    /// `Panic.is` calls on a value that comes from a parameter.
    checks: Vec<Node>,
    signals: Vec<PanicSignal>,
}

#[derive(Clone, Copy)]
struct PanicSignal {
    node: Node,
    expression: Node,
}

/// An adapter that its workspace must register with exactly this direction.
struct FinalAdapter {
    identity: &'static SymbolIdentity,
    direction: &'static str,
}

fn callable_body(node: Node) -> Option<Node> {
    if function_has_implementation(node) {
        node.body()
    } else {
        None
    }
}

fn own_nodes(owner: Node) -> Vec<Node> {
    let mut nodes = Vec::new();
    collect_own_nodes(owner, &mut nodes);
    nodes
}

fn collect_own_nodes(node: Node, nodes: &mut Vec<Node>) {
    nodes.push(node);
    each_child(node, |child| {
        if !is_function_like(child) {
            collect_own_nodes(child, nodes);
        }
    });
}

fn first_argument(call: Node) -> Option<Node> {
    let argument = call.arguments().first().copied()?;
    (!is_spread_element(argument)).then_some(argument)
}

fn branch_guarantees_signal(branch: Node, signal: Node) -> bool {
    if branch == signal || signal.parent() == Some(branch) {
        return true;
    }
    if !is_block(branch) {
        return false;
    }
    let [only] = branch.statements() else {
        return false;
    };
    branch_guarantees_signal(*only, signal)
}

fn import_declaration_package(declaration: Node) -> Option<&'static str> {
    let import = std::iter::once(declaration)
        .chain(declaration.ancestors())
        .find(|node| is_import_declaration(*node))?;
    let specifier = import.module_specifier()?;
    is_string_literal(specifier).then(|| specifier.txt())
}

fn declaration_references_package(declaration: Node, package: &str) -> bool {
    let imports_package = import_declaration_package(declaration)
        .and_then(|imported| imported.strip_prefix(package))
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'));
    imports_package || file_path(declaration).contains(&format!("/node_modules/{package}/"))
}

fn adapter_matches_approval(
    adapter: &ExceptionAdapter,
    approval: &ApprovedExceptionAdapter,
) -> bool {
    adapter.category == approval.category
        && adapter.external_api == approval.external_api
        && adapter.reason == approval.reason
}

/// Drops the numbers that tell callbacks with equal paths apart.
fn normalized_callback_identity(identity: &str) -> String {
    let parts = identity.split('.').map(|part| match part.rsplit_once('@') {
        Some((name, number))
            if !number.is_empty() && number.bytes().all(|digit| digit.is_ascii_digit()) =>
        {
            name
        }
        _ => part,
    });
    parts.collect::<Vec<_>>().join(".")
}

fn module_has_host_signal(file: Node) -> bool {
    own_nodes(file).into_iter().any(|node| {
        is_throw_statement(node)
            || (is_call_expression(node)
                && matches!(
                    expression_name(node.inner()),
                    Some("reject" | "error" | "exit" | "abort")
                ))
    })
}

fn open_protocol_switch_input(node: Node) -> Node {
    let switched = node.inner();
    if is_property_access_expression(switched) || is_element_access_expression(switched) {
        return switched.inner();
    }
    switched
}

impl Cx<'_> {
    pub fn assert_open_protocol_adapter_resolves(&mut self, identity: &SymbolIdentity) -> Fallible {
        self.require_callable("Open-protocol adapter", identity, is_implemented_callable)
    }

    pub fn assert_operational_result_api_resolves(&mut self, api: &SymbolIdentity) -> Fallible {
        self.require_callable("Operational Result API", api, |node| {
            is_implemented_callable(node) || is_method_signature_declaration(node)
        })
    }

    /// A sink that no longer exists would leave its rule without calls to judge.
    pub fn assert_compatibility_output_resolves(&mut self, sink: &CompatibilitySink) -> Fallible {
        let Some(identity) = sink.local() else {
            return Ok(());
        };
        self.require_callable("Compatibility output", identity, is_implemented_callable)
    }

    fn require_callable(
        &mut self,
        description: &str,
        identity: &SymbolIdentity,
        accepts: fn(Node) -> bool,
    ) -> Fallible {
        let found = self.registered_nodes(None, identity, accepts).len();
        if found == 1 {
            return Ok(());
        }
        Err(format!(
            "{description} {}/{} must resolve to exactly one callable implementation; found {found}.",
            self.ws.name,
            identity.key(),
        ))
    }

    fn is_signal_host(&mut self, declaration: Node) -> bool {
        let identity = self.identity(declaration);
        self.ws.exception_adapters.iter().any(|adapter| {
            adapter.direction == SIGNAL_HOST
                && adapter.identity.module == identity.module
                && adapter.identity.export_name == identity.export_name
        }) || self.is_signal_host_elsewhere(declaration)
    }

    /// Whether another workspace registers the callable as a signal to its host.
    pub fn is_signal_host_elsewhere(&mut self, declaration: Node) -> bool {
        let workspace = self.ws;
        self.shared
            .analysis
            .signal_hosts
            .iter()
            .filter(|signal| signal.package_name != workspace.package_name)
            .any(|signal| self.declares(declaration, signal))
    }

    fn called_implementation(&mut self, call: Node) -> Option<Node> {
        let declaration = self.resolved_signature(call).declaration()?;
        is_implemented_callable(declaration).then_some(declaration)
    }

    fn panic_flow(&mut self, function: Node, body: Node) -> PanicFlow {
        let panic_check = ExternalSymbolIdentity {
            package: BETTER_RESULT.to_owned(),
            export_name: PANIC_CHECK.to_owned(),
        };
        let inputs: Vec<Symbol> = function
            .parameters()
            .iter()
            .filter_map(|parameter| self.canonical_symbol_at(parameter.name()?))
            .collect();
        let mut flow = PanicFlow::default();
        for node in own_nodes(body) {
            if is_throw_statement(node) {
                flow.signals.push(PanicSignal {
                    node,
                    expression: node.inner(),
                });
            }
            if !is_call_expression(node) {
                continue;
            }
            let Some(argument) = first_argument(node) else {
                continue;
            };
            if self.external_call_matches(node, &panic_check)
                && self.derives_from_one_of(argument, &inputs)
            {
                flow.checks.push(node);
            }
            if self
                .called_implementation(node)
                .is_some_and(|called| self.is_signal_host(called))
            {
                flow.signals.push(PanicSignal {
                    node,
                    expression: argument,
                });
            }
        }
        flow
    }

    fn derives_from_one_of(&mut self, expression: Node, inputs: &[Symbol]) -> bool {
        inputs.iter().any(|input| {
            self.expression_derives_exclusively_from_symbols(
                expression,
                &Set::from_iter([*input]),
                &mut Set::default(),
            )
        })
    }

    fn is_same_canonical_expression(&mut self, one: Node, other: Node) -> bool {
        let one = unwrap_expression(one);
        let other = unwrap_expression(other);
        if one.kind() != other.kind() {
            return false;
        }
        match one.kind() {
            Kind::Identifier => {
                let symbol = self.canonical_symbol_at(one);
                symbol.is_some() && symbol == self.canonical_symbol_at(other)
            }
            Kind::PropertyAccessExpression => {
                one.name().map(NodeExt::txt) == other.name().map(NodeExt::txt)
                    && self.is_same_canonical_expression(one.inner(), other.inner())
            }
            Kind::ElementAccessExpression => {
                element_argument(one).source_text() == element_argument(other).source_text()
                    && self.is_same_canonical_expression(one.inner(), other.inner())
            }
            _ => false,
        }
    }

    fn observes_panic(&mut self, function: Node, body: Node) -> bool {
        let PanicFlow { checks, signals } = self.panic_flow(function, body);
        signals.into_iter().any(|signal| {
            checks
                .iter()
                .any(|check| self.check_guards_signal(*check, signal, function))
        })
    }

    fn check_guards_signal(&mut self, check: Node, signal: PanicSignal, function: Node) -> bool {
        let Some(checked) = first_argument(check) else {
            return false;
        };
        if !self.is_same_canonical_expression(signal.expression, checked) {
            return false;
        }
        let guard = signal
            .node
            .ancestors()
            .take_while(|owner| *owner != function)
            .find(|owner| is_if_statement(*owner));
        let Some(guard) = guard else { return false };
        let guarded = guard.as_if_statement().then_statement;
        if !branch_guarantees_signal(guarded, signal.node) {
            return false;
        }
        let condition = unwrap_expression(guard.inner());
        if condition == check {
            return true;
        }
        if !is_identifier(condition) {
            return false;
        }
        let Some(symbol) = self.canonical_symbol_at(condition) else {
            return false;
        };
        self.stable_symbol_source(symbol, condition)
            .is_some_and(|source| unwrap_expression(source) == check)
    }

    fn callable_has_exception_relationship(&mut self, function: Node, direction: &str) -> bool {
        let Some(body) = callable_body(function) else {
            return false;
        };
        if direction == OBSERVE_PANIC {
            return self.observes_panic(function, body);
        }
        let owner = self.identity(function);
        self.signals_host(body, owner)
    }

    fn signals_host(&mut self, node: Node, owner: &NodeIdentity) -> bool {
        is_throw_statement(node)
            || (is_call_expression(node) && self.call_signals_host(node, owner))
            || any_child(node, |child| self.signals_host(child, owner))
    }

    fn call_signals_host(&mut self, call: Node, owner: &NodeIdentity) -> bool {
        let name = expression_name(call.inner()).unwrap_or("");
        if name.starts_with("reject")
            || matches!(name, "error" | "throwIfAborted" | "reportFatalPanic")
        {
            return true;
        }
        let Some(called) = self.called_implementation(call) else {
            return false;
        };
        let identity = self.identity(called);
        let calls_itself =
            identity.module == owner.module && identity.export_name == owner.export_name;
        !calls_itself && self.is_signal_host(called)
    }

    fn declaration_belongs_to(&mut self, declaration: Node, package: &str) -> bool {
        declaration_references_package(declaration, package)
            || self.declaration_package_name(Some(declaration)) == Some(package)
    }

    fn references_package(&mut self, node: Node, package: &str) -> bool {
        match node.kind() {
            Kind::Identifier => self.symbol_at(node).is_some_and(|symbol| {
                symbol
                    .declarations()
                    .iter()
                    .any(|declaration| self.declaration_belongs_to(*declaration, package))
            }),
            Kind::CallExpression | Kind::NewExpression => self
                .resolved_signature(node)
                .declaration()
                .is_some_and(|declaration| self.declaration_belongs_to(declaration, package)),
            _ => false,
        }
    }

    fn callable_references_package(&mut self, function: Node, package: &str) -> bool {
        callable_body(function).is_some_and(|body| {
            own_nodes(body)
                .into_iter()
                .any(|node| self.references_package(node, package))
        })
    }

    fn callable_references_date_time_format(&mut self, function: Node) -> bool {
        let Some(body) = callable_body(function) else {
            return false;
        };
        own_nodes(body)
            .into_iter()
            .filter(|node| is_call_expression(*node) || is_new_expression(*node))
            .any(|node| {
                let declaration = self.resolved_signature(node).declaration();
                is_default_library_declaration(declaration)
                    && declaration_owner_name(declaration)
                        .is_some_and(|owner| owner.contains("DateTimeFormat"))
            })
    }

    fn has_recognizable_external_api(
        &mut self,
        adapter: &ExceptionAdapter,
        approval: &ApprovedExceptionAdapter,
        declaration: Node,
    ) -> bool {
        let package = adapter.external_api.package.as_str();
        let export_name = adapter.external_api.export_name.as_str();
        let direction = adapter.direction.as_str();
        match approval.relationship.as_str() {
            "language-runtime" => match package {
                "global" if export_name == LANGUAGE_HOST_FAILURE_SIGNAL => {
                    self.callable_has_exception_relationship(declaration, direction)
                }
                "global" => !export_name.trim().is_empty(),
                "Intl" => self.callable_references_date_time_format(declaration),
                _ => false,
            },
            "panic-brand" => {
                package == BETTER_RESULT
                    && export_name == PANIC_CHECK
                    && direction == OBSERVE_PANIC
                    && self.callable_has_exception_relationship(declaration, direction)
            }
            "host-contract" => direction == SIGNAL_HOST,
            "external-package" => {
                package != self.ws.package_name
                    && self.callable_references_package(declaration, package)
            }
            _ => false,
        }
    }

    /// Callbacks whose numbers have shifted are matched in source order, provided that each
    /// registration still has one candidate.
    fn exception_adapter_declarations(&mut self, adapter: &'static ExceptionAdapter) -> Vec<Node> {
        let identity = &adapter.identity;
        let direct = self.registered_nodes(None, identity, is_implemented_callable);
        if !direct.is_empty() {
            return direct;
        }
        let normalized = normalized_callback_identity(&identity.export_name);
        let mut registered: Vec<&str> = Vec::new();
        let workspace = self.ws;
        for candidate in &workspace.exception_adapters {
            let name = candidate.identity.export_name.as_str();
            if candidate.identity.module == identity.module
                && normalized_callback_identity(name) == normalized
                && !registered.contains(&name)
            {
                registered.push(name);
            }
        }
        let declarations = self.registered_declarations(self.root, &identity.module);
        let mut candidates: Vec<Node> = declarations
            .iter()
            .filter(|(name, _)| normalized_callback_identity(name) == normalized)
            .flat_map(|(_, declarations)| declarations.iter().copied())
            .filter(|node| {
                is_implemented_callable(*node)
                    && self.callable_has_exception_relationship(*node, &adapter.direction)
            })
            .collect();
        candidates.sort_by_key(|node| node.start());
        if registered.len() != candidates.len() {
            return Vec::new();
        }
        let position = registered
            .iter()
            .position(|name| *name == identity.export_name);
        position
            .map(|index| candidates[index])
            .into_iter()
            .collect()
    }

    pub fn assert_exception_adapter_resolves(
        &mut self,
        adapter: &'static ExceptionAdapter,
    ) -> Fallible {
        self.check_exception_adapter(adapter).map_err(|failure| {
            let key = adapter.identity.key();
            format!("Exception adapter {}/{key} {failure}", self.ws.name)
        })
    }

    fn check_exception_adapter(&mut self, adapter: &'static ExceptionAdapter) -> Fallible {
        let workspace = self.ws;
        let analysis = self.shared.analysis;
        let approval = analysis
            .approved_exception_adapters
            .iter()
            .rfind(|approval| {
                approval.workspace == workspace.name
                    && approval.callable == adapter.identity
                    && approval.mode == adapter.direction
            })
            .filter(|approval| adapter_matches_approval(adapter, approval));
        let Some(approval) = approval else {
            return Err("is not an exact member of the approved global catalog.".to_owned());
        };
        if adapter.identity.export_name == "<module>" {
            return Err("is not an exact callable identity.".to_owned());
        }
        let declarations = self.exception_adapter_declarations(adapter);
        let [declaration] = declarations[..] else {
            return Err(format!(
                "does not resolve to production code as exactly one callable; found {}.",
                declarations.len(),
            ));
        };
        if !self.has_recognizable_external_api(adapter, approval, declaration) {
            return Err("has no recognizable externalApi or host relationship.".to_owned());
        }
        if !self.callable_has_exception_relationship(declaration, &adapter.direction) {
            return Err(format!(
                "has no smallest-callable {} relationship.",
                adapter.direction,
            ));
        }
        Ok(())
    }

    pub fn assert_final_exception_adapters_resolve(&mut self) -> Fallible {
        let mut resolved: Map<&SymbolIdentity, Vec<Node>> = Map::default();
        for expected in self.expected_final_adapters() {
            self.check_final_adapter(&expected, &mut resolved)
                .map_err(|failure| {
                    let key = expected.identity.key();
                    format!("Final exception adapter {}/{key} {failure}", self.ws.name)
                })?;
        }
        Ok(())
    }

    fn expected_final_adapters(&self) -> Vec<FinalAdapter> {
        let workspace = &self.ws.name;
        let identities = &self.shared.policy.final_exception_identities;
        let here = |identities: &'static [FinalExceptionIdentity]| {
            identities
                .iter()
                .filter(|identity| identity.workspace == *workspace)
                .map(|identity| &identity.callable)
        };
        let expect = |identity, direction| FinalAdapter {
            identity,
            direction,
        };
        let signals = here(&identities.signals).map(|identity| {
            let preserves = identity.export_name.starts_with("preserve");
            expect(
                identity,
                if preserves {
                    OBSERVE_PANIC
                } else {
                    SIGNAL_HOST
                },
            )
        });
        let panics = here(&identities.reviewed_panics);
        let fatal_signals = here(&identities.fatal_signals);
        signals
            .chain(panics.map(|identity| expect(identity, OBSERVE_PANIC)))
            .chain(fatal_signals.map(|identity| expect(identity, SIGNAL_HOST)))
            .collect()
    }

    fn check_final_adapter(
        &mut self,
        expected: &FinalAdapter,
        resolved: &mut Map<&'static SymbolIdentity, Vec<Node>>,
    ) -> Fallible {
        let direction = expected.direction;
        let workspace = self.ws;
        let adapter = workspace.exception_adapters.iter().find(|candidate| {
            candidate.identity == *expected.identity && candidate.direction == direction
        });
        let Some(adapter) = adapter else {
            return Err(format!("lacks {direction}."));
        };
        if !self.has_expected_final_metadata(adapter) {
            return Err(format!(
                "has fabricated or mismatched {direction} metadata."
            ));
        }
        if !resolved.contains_key(expected.identity) {
            let declarations = self.final_adapter_declarations(adapter);
            if declarations.is_empty() {
                return Err("does not resolve to production code.".to_owned());
            }
            resolved.insert(expected.identity, declarations);
        }
        let has_relationship = resolved[expected.identity].iter().any(|declaration| {
            if is_source_file(*declaration) {
                return direction == SIGNAL_HOST && module_has_host_signal(*declaration);
            }
            self.callable_has_exception_relationship(*declaration, direction)
        });
        if !has_relationship {
            return Err(format!(
                "has no smallest-callable {direction} relationship."
            ));
        }
        Ok(())
    }

    fn has_expected_final_metadata(&self, adapter: &ExceptionAdapter) -> bool {
        let fatal_signals = &self.shared.policy.final_exception_identities.fatal_signals;
        let reports_fatal_panic = fatal_signals
            .iter()
            .any(|signal| signal.workspace == self.ws.name && signal.callable == adapter.identity);
        let (category, package, export_name) = if adapter.direction == OBSERVE_PANIC {
            ("defect-supervisor", BETTER_RESULT, PANIC_CHECK)
        } else if reports_fatal_panic {
            (
                "defect-supervisor",
                "@stanley2058/lilac-core",
                "fatal Panic reporter",
            )
        } else {
            ("compatibility", "global", LANGUAGE_HOST_FAILURE_SIGNAL)
        };
        adapter.category == category
            && adapter.external_api.package == package
            && adapter.external_api.export_name == export_name
    }

    fn final_adapter_declarations(&mut self, adapter: &'static ExceptionAdapter) -> Vec<Node> {
        if adapter.identity.export_name != "<module>" {
            return self.exception_adapter_declarations(adapter);
        }
        self.production_module(&adapter.identity.module)
            .map(NodeExt::node)
            .into_iter()
            .collect()
    }

    pub fn analyze_open_protocol_adapter(&mut self, node: Node) {
        let identity = self.identity(node);
        let workspace = self.ws;
        let adapter = workspace
            .open_protocol_adapters
            .iter()
            .find(|candidate| identity_matches(&candidate.identity, identity));
        let Some(adapter) = adapter else { return };

        let protocol = &adapter.external_protocol;
        let parameter = node.parameters().get(adapter.protocol_parameter);
        let input_valid = parameter
            .and_then(|parameter| parameter.written_type())
            .is_some_and(|declared| {
                self.type_node_is_exact_external_protocol(
                    declared,
                    &protocol.package,
                    &protocol.export_name,
                    &mut Set::default(),
                )
            });

        let discriminant = adapter.fallback_variant.discriminant.as_str();
        let fallback = adapter.fallback_variant.value.as_str();
        let signature = self.declared_signature(node);
        let returned = self.return_type(signature);
        let output_closed = self.is_closed_local_discriminated_union(returned, discriminant, node);
        let output_has_fallback = output_closed
            && returned.parts().iter().any(|member| {
                self.discriminant_value(*member, discriminant, node)
                    .as_deref()
                    == Some(fallback)
            });
        let returns_fallback = self.function_returns_fallback(node, discriminant, fallback);

        let requirements = [
            (
                input_valid,
                "the registered parameter is not the named external protocol",
            ),
            (
                output_closed,
                "the return type is not a project-owned closed discriminated union",
            ),
            (
                output_has_fallback,
                "the return union lacks the registered fallback variant",
            ),
            (
                returns_fallback,
                "the implementation never explicitly returns the fallback variant",
            ),
        ];
        let failures: Vec<&str> = requirements
            .into_iter()
            .filter(|(satisfied, _)| !satisfied)
            .map(|(_, failure)| failure)
            .collect();
        if failures.is_empty() {
            return;
        }
        self.report(
            "architecture/open-protocol-normalization",
            node,
            format!(
                "Open-protocol adapter {} is invalid: {}.",
                identity.symbol_path,
                failures.join("; "),
            ),
            "Normalize the exact external protocol to a project-owned closed union and explicitly return the registered fallback variant.",
        );
    }

    pub fn analyze_open_protocol_switch(&mut self, node: Node) {
        let input = open_protocol_switch_input(node);
        let workspace = self.ws;
        let adapters: Vec<_> = workspace
            .open_protocol_adapters
            .iter()
            .filter(|adapter| {
                self.expression_is_exact_external_protocol(
                    input,
                    &adapter.external_protocol.package,
                    &adapter.external_protocol.export_name,
                    &mut Set::default(),
                )
            })
            .collect();
        if adapters.is_empty() {
            return;
        }
        let identity = self.identity(node);
        if adapters
            .iter()
            .any(|adapter| identity_owns(&adapter.identity, identity))
        {
            return;
        }
        let protocols: Vec<String> = adapters
            .iter()
            .map(|adapter| {
                let protocol = &adapter.external_protocol;
                format!("{}#{}", protocol.package, protocol.export_name)
            })
            .collect();
        self.report(
            "architecture/open-protocol-normalization",
            node,
            format!(
                "Open external protocol {} is switched directly in {}.",
                protocols.join(", "),
                identity.symbol_path,
            ),
            "Call the exactly registered open-protocol adapter and switch only on its closed local projection.",
        );
    }
}
