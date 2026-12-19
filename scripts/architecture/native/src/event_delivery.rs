//! Registered event delivery: raw message boundaries, handlers, delivery policies and consumers.

use crate::cx::{Cx, Fallible};
use crate::identity::expression_name;
use crate::infrastructure::UNDECODED;
use crate::model::{
    EventDeliveryApiRegistration, EventDeliveryConsumerRegistration, ExternalSymbolIdentity,
    RawEventMessageBoundaryRegistration,
};
use crate::registry::{is_callable_implementation, is_named_callable_declaration};
use crate::symbols::selected_property;
use crate::ts::*;
use crate::types::is_unknown;

/// The first method with one of these names that the container of `declaration` still declares.
fn sibling_method(declaration: Node, names: &[&str]) -> Option<Node> {
    let container = declaration
        .parent()
        .filter(|owner| is_interface_declaration(*owner) || is_class_declaration(*owner))?;
    container.members().iter().copied().find(|member| {
        (is_method_signature_declaration(*member) || is_method_declaration(*member))
            && member
                .name()
                .filter(|name| is_identifier(*name) || is_string_literal_like(*name))
                .is_some_and(|name| names.contains(&name.txt()))
    })
}

fn legacy_name(member: Node) -> &'static str {
    member.name().map_or("<unknown>", NodeExt::source_text)
}

impl Cx<'_> {
    fn handler_signature(&mut self, handler: Node) -> Option<Signature> {
        let handler_type = self.type_at(handler);
        self.call_signatures(handler_type).first().copied()
    }

    fn signature_parameter_type(&mut self, signature: Signature, index: usize) -> Option<Type> {
        let parameter = signature.get().parameters().get(index).copied()?;
        let declaration = parameter
            .value_declaration()
            .or_else(|| parameter.declarations().first().copied())?;
        Some(self.type_of_symbol_at(parameter, declaration))
    }

    fn hides_commit(&mut self, signature: Option<Signature>, context_parameter: usize) -> bool {
        signature
            .and_then(|signature| self.signature_parameter_type(signature, context_parameter))
            .is_some_and(|context| self.property(context, "commit").is_none())
    }

    fn is_message_type(&mut self, node_type: Type, message: &ExternalSymbolIdentity) -> bool {
        self.type_is_package_type(node_type, &message.package, &[&message.export_name])
    }

    fn message_type_is_unknown(
        &mut self,
        node_type: Type,
        message: &ExternalSymbolIdentity,
    ) -> bool {
        if self.is_message_type(node_type, message) {
            return carries_unknown(node_type);
        }
        node_type.has(TypeFlags::Union)
            && node_type
                .parts()
                .iter()
                .any(|member| self.message_type_is_unknown(*member, message))
    }

    fn message_type_contains_specialization(
        &mut self,
        node_type: Type,
        message: &ExternalSymbolIdentity,
    ) -> bool {
        if self.is_message_type(node_type, message) {
            return !carries_unknown(node_type);
        }
        node_type.has(TypeFlags::Union)
            && node_type
                .parts()
                .iter()
                .any(|member| self.message_type_contains_specialization(*member, message))
    }

    fn type_node_specializes_message(
        &mut self,
        node: Node,
        message: &ExternalSymbolIdentity,
    ) -> bool {
        if !is_type_reference_node(node) {
            return false;
        }
        let [argument] = node.type_arguments() else {
            return false;
        };
        let referenced = self.type_from_type_node(node);
        self.is_message_type(referenced, message) && argument.kind() != Kind::UnknownKeyword
    }

    pub fn analyze_raw_event_message_boundary(
        &mut self,
        registration: &'static RawEventMessageBoundaryRegistration,
    ) -> Fallible {
        let declaration = self.require_registered_node(
            "Raw event message boundary",
            None,
            &registration.identity,
            is_named_callable_declaration,
        )?;
        self.analyze_raw_handler(registration, declaration);
        if let Some(legacy) = sibling_method(declaration, &["subscribeDelivery"]) {
            self.report(
                "architecture/raw-event-message-boundary",
                legacy,
                format!(
                    "Legacy raw event delivery API {} remains declared beside the enforced receive boundary.",
                    legacy_name(legacy),
                ),
                "Remove legacy raw subscription aliases and keep one non-generic transport-owned delivery API.",
            );
        }
        each_node(declaration, &mut |node| {
            self.analyze_message_assertion(registration, node);
        });
        Ok(())
    }

    fn analyze_raw_handler(
        &mut self,
        registration: &'static RawEventMessageBoundaryRegistration,
        declaration: Node,
    ) {
        let parameters = declaration.parameters();
        let handler = parameters.get(registration.handler_parameter).copied();
        let signature = handler.and_then(|handler| self.handler_signature(handler));
        let message_type = signature.and_then(|signature| {
            self.signature_parameter_type(signature, registration.message_parameter)
        });
        let mut failures: Vec<&str> = Vec::new();
        if !declaration.type_parameters().is_empty() {
            failures.push("raw receive API is generic");
        }
        if !self.hides_commit(signature, registration.context_parameter) {
            failures.push("raw handler context exposes commit");
        }
        let message = &registration.message_type;
        let receives_unknown = message_type.is_some_and(|message_type| {
            self.message_type_is_unknown(message_type, message)
                && !self.message_type_contains_specialization(message_type, message)
        });
        if !receives_unknown {
            self.report(
                "architecture/raw-event-message-boundary",
                handler.unwrap_or(declaration),
                format!(
                    "Raw event boundary {} does not receive the registered Message<unknown> type.",
                    registration.identity.export_name,
                ),
                "Expose decoded transport messages as Message<unknown>; specialize payloads only after codec validation.",
            );
        }
        if !failures.is_empty() {
            self.report(
                "architecture/raw-event-message-boundary",
                handler.unwrap_or(declaration),
                format!(
                    "Raw event boundary {} is invalid: {}.",
                    registration.identity.export_name,
                    failures.join("; "),
                ),
                "Use a non-generic Message<unknown> receive boundary with transport-owned acknowledgement.",
            );
        }
    }

    fn analyze_message_assertion(
        &mut self,
        registration: &'static RawEventMessageBoundaryRegistration,
        node: Node,
    ) {
        if !is_as_expression(node) && !is_type_assertion(node) {
            return;
        }
        if !node.written_type().is_some_and(|asserted| {
            self.type_node_specializes_message(asserted, &registration.message_type)
        }) {
            return;
        }
        self.report(
            "architecture/raw-event-message-boundary",
            node,
            format!(
                "Raw event boundary {} specializes a message through an assertion.",
                registration.identity.export_name,
            ),
            "Keep Message<unknown> through the raw receive boundary and invoke a registered codec before specialization.",
        );
    }

    /// Whether the type is `Promise<Result<void, E>>` with a specific error.
    fn is_typed_handler_result(&mut self, node_type: Type) -> bool {
        if node_type.display_name() != Some("Promise") {
            return false;
        }
        let Some(&result) = self.type_arguments(node_type).first() else {
            return false;
        };
        if !self.is_direct_result_type(result) {
            return false;
        }
        let (success, error) = self.leading_type_arguments(result);
        success.is_some_and(|success| success.has(TypeFlags::Void))
            && error.is_some_and(|error| !error.has(UNDECODED))
    }

    pub fn analyze_event_delivery_handler(
        &mut self,
        registration: &'static EventDeliveryApiRegistration,
    ) -> Fallible {
        let declaration = self.require_registered_node(
            "Event delivery API",
            None,
            &registration.identity,
            is_named_callable_declaration,
        )?;
        self.analyze_handler_contract(registration, declaration);
        let forbidden = ["subscribeTopicResult", "fetchTopicResult", "subscribeType"];
        if let Some(legacy) = sibling_method(declaration, &forbidden) {
            self.report(
                "architecture/event-handler-result",
                legacy,
                format!(
                    "Legacy event delivery API {} remains declared beside the enforced Result API.",
                    legacy_name(legacy),
                ),
                "Remove legacy handler-owned or pre-final Result API aliases instead of preserving compatibility shims.",
            );
        }
        Ok(())
    }

    fn analyze_handler_contract(
        &mut self,
        registration: &'static EventDeliveryApiRegistration,
        declaration: Node,
    ) {
        let parameters = declaration.parameters();
        let handler = parameters.get(registration.handler_parameter).copied();
        let signature = handler.and_then(|handler| self.handler_signature(handler));
        let returned = signature.map(|signature| self.return_type(signature));
        let mut failures: Vec<&str> = Vec::new();
        if !returned.is_some_and(|returned| self.is_typed_handler_result(returned)) {
            failures.push("handler does not return Promise<Result<void, E>> with a typed error");
        }
        if !self.hides_commit(signature, registration.handler_context_parameter) {
            failures.push("handler context exposes commit");
        }
        let message_parameter = registration.handler_message_parameter;
        if !signature
            .is_some_and(|signature| signature.get().parameters().len() > message_parameter)
        {
            failures.push("registered handler message parameter does not exist");
        }
        if failures.is_empty() {
            return;
        }
        self.report(
            "architecture/event-handler-result",
            handler.unwrap_or(declaration),
            format!(
                "Event delivery API {} is invalid: {}.",
                registration.identity.export_name,
                failures.join("; "),
            ),
            "Use a decoded-message handler returning Promise<Result<void, E>> and keep acknowledgement out of handler context.",
        );
    }

    fn switch_uses_parameter(&mut self, node: Node, parameter: Node) -> bool {
        let Some(name) = parameter.name().filter(|name| is_identifier(*name)) else {
            return false;
        };
        let switched = node.inner();
        if self.expression_derives_from_switch(switched, name, &mut Set::default()) {
            return true;
        }
        selected_property(switched).is_some_and(|selected| {
            self.expression_derives_from_switch(selected.receiver, name, &mut Set::default())
        })
    }

    fn delivery_policy_switch_issue(&mut self, node: Node, parameter: Node) -> Option<String> {
        let switched = node.inner();
        let parameter_type = self.type_at(parameter);
        let domain = self.switch_domain(node).or_else(|| {
            let switched_type = self.type_at(switched);
            let owned = self.type_is_project_owned(parameter_type, &mut Set::default());
            self.literal_domain(switched_type, parameter_type, owned)
        });
        let Some(domain) = domain else {
            return Some("delivery error is not a project-owned closed union".into());
        };
        let block = node.as_switch_statement().case_block;
        let clauses = block.as_case_block().clauses.nodes();
        let mut handled: Set<String> = Set::default();
        for &clause in clauses {
            if is_default_clause(clause) {
                continue;
            }
            let label = self.type_at(clause.inner());
            handled.extend(self.literal_key(label).map(|(key, _)| key));
        }
        let missing: Vec<&str> = domain
            .keys
            .iter()
            .filter(|(key, _)| !handled.contains(key))
            .map(|(_, display)| display.as_str())
            .collect();
        if !missing.is_empty() {
            return Some(format!("missing {}", missing.join(", ")));
        }
        let default = clauses.iter().find(|clause| is_default_clause(**clause))?;
        (!self.default_contains_never_sink(*default, switched))
            .then(|| "uses a silent default".into())
    }

    fn collect_policy_switches(
        &mut self,
        node: Node,
        policy: Node,
        error: Node,
        switches: &mut Vec<Node>,
    ) {
        if node != policy && is_function_like(node) {
            return;
        }
        if is_switch_statement(node) && self.switch_uses_parameter(node, error) {
            switches.push(node);
        }
        each_child(node, |child| {
            self.collect_policy_switches(child, policy, error, switches);
        });
    }

    pub fn analyze_event_delivery_policy(
        &mut self,
        registration: &'static EventDeliveryApiRegistration,
    ) -> Fallible {
        let policy = self.require_registered_node(
            "Event delivery policy",
            None,
            &registration.delivery_policy,
            is_named_callable_declaration,
        )?;
        let parameters = policy.parameters();
        let error = parameters
            .get(registration.delivery_error_parameter)
            .copied();
        let mut switches: Vec<Node> = Vec::new();
        if let Some(error) = error {
            self.collect_policy_switches(policy, policy, error, &mut switches);
        }
        let issue = error.and_then(|error| {
            switches.iter().find_map(|&node| {
                let issue = self.delivery_policy_switch_issue(node, error)?;
                Some((node, issue))
            })
        });
        if !switches.is_empty() && issue.is_none() {
            return Ok(());
        }
        let (node, issue) = issue.unwrap_or_else(|| {
            let issue = "no switch over the registered error parameter";
            (error.unwrap_or(policy), issue.into())
        });
        self.report(
            "architecture/event-delivery-policy-exhaustiveness",
            node,
            format!(
                "Event delivery policy {} is not exhaustive: {issue}.",
                registration.delivery_policy.export_name,
            ),
            "Map every delivery error variant explicitly to commit, retry, park-pending, dead-letter, or stop without a silent default.",
        );
        Ok(())
    }

    pub fn assert_event_delivery_consumer_resolves(
        &mut self,
        registration: &'static EventDeliveryConsumerRegistration,
    ) -> Fallible {
        let identity = &registration.identity;
        let owner = self.require_registered_node(
            "Event delivery consumer",
            None,
            identity,
            is_callable_implementation,
        )?;
        let actual = self.event_delivery_operations(owner, &registration.api_package);
        let registered = &registration.operations;
        let missing: Vec<&str> = registered
            .iter()
            .map(String::as_str)
            .filter(|operation| !actual.contains(operation))
            .collect();
        let undeclared: Vec<&str> = actual
            .into_iter()
            .filter(|operation| !registered.iter().any(|known| known == operation))
            .collect();
        if missing.is_empty() && undeclared.is_empty() {
            return Ok(());
        }
        Err(format!(
            "Event delivery consumer {}/{} operation registration drifted; missing {}; undeclared {}.",
            self.ws.name,
            identity.key(),
            joined_or_none(&missing),
            joined_or_none(&undeclared),
        ))
    }

    /// The delivery operations of the package that `owner` calls, in the order it first calls them.
    fn event_delivery_operations(&mut self, owner: Node, package: &str) -> Vec<&'static str> {
        let mut operations: Vec<&'static str> = Vec::new();
        each_node(owner, &mut |node| {
            if !is_call_expression(node) {
                return;
            }
            let Some(operation @ ("subscribeTopic" | "fetchTopic")) = expression_name(node.inner())
            else {
                return;
            };
            let signature = self.resolved_signature(node);
            if self.signature_comes_from(signature, package) && !operations.contains(&operation) {
                operations.push(operation);
            }
        });
        operations
    }
}

fn carries_unknown(message: Type) -> bool {
    let argument = message.alias_type_arguments().first();
    argument.is_some_and(|argument| is_unknown(*argument))
}

fn joined_or_none(operations: &[&str]) -> String {
    if operations.is_empty() {
        return "none".to_owned();
    }
    operations.join(", ")
}
