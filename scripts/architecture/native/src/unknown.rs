//! Rules about `unknown` values and the code that interprets them.

use crate::cx::Cx;
use crate::exceptions::{OBSERVE_PANIC, SIGNAL_HOST};
use crate::identity::{NodeIdentity, identity_matches, identity_owns};
use crate::registry::is_implemented_callable;
use crate::ts::*;
use crate::types::{is_structured, is_unknown, signature_is_default_library};

const COERCERS: [&str; 3] = [
    "BooleanConstructor",
    "NumberConstructor",
    "StringConstructor",
];

/// An intrinsic that reads values out of its argument, with the argument `bind` already fixed.
struct ExtractionIntrinsic {
    bound_source: Option<Node>,
}

pub fn declaration_owner_name(declaration: Option<Node>) -> Option<String> {
    let name = declaration?.ancestors().find_map(|owner| {
        let named = is_interface_declaration(owner)
            || is_class_declaration(owner)
            || is_module_declaration(owner);
        if named { owner.name() } else { None }
    })?;
    Some(name.source_text().replace(['"', '\''], ""))
}

fn is_intrinsic_coercer(signature: Signature) -> bool {
    signature_is_default_library(signature)
        && declaration_owner_name(signature.declaration())
            .is_some_and(|owner| COERCERS.contains(&owner.as_str()))
}

/// `Object.entries`, `Object.values`, `Reflect.get`, `Reflect.has`, or a primitive constructor.
fn is_extraction_intrinsic(signature: Signature) -> bool {
    if !signature_is_default_library(signature) {
        return false;
    }
    let declaration = signature.declaration();
    let Some(owner) = declaration_owner_name(declaration) else {
        return false;
    };
    let name = declaration
        .and_then(NodeExt::name_node)
        .filter(|name| is_identifier(*name))
        .map(NodeExt::txt);
    match owner.as_str() {
        "ObjectConstructor" => matches!(name, Some("entries" | "values")),
        "Reflect" => matches!(name, Some("get" | "has")),
        owner => COERCERS.contains(&owner),
    }
}

/// An argument or element, unless it spreads another value.
fn single_value(values: &[Node], index: usize) -> Option<Node> {
    let value = values.get(index).copied()?;
    (!is_spread_element(value)).then_some(value)
}

fn has_decoder_name(identity: &NodeIdentity) -> bool {
    let path = identity.symbol_path.as_str();
    let name = path.rsplit('.').next().unwrap_or(path);
    let is_reader = name
        .strip_prefix("read")
        .is_some_and(|rest| rest.starts_with(|first: char| first.is_ascii_uppercase()));
    is_reader
        || ["decode", "normalize", "parse", "project"]
            .iter()
            .any(|prefix| name.starts_with(prefix))
}

fn identity_key(identity: &NodeIdentity) -> String {
    format!("{}#{}", identity.module, identity.symbol_path)
}

impl Cx<'_> {
    pub fn analyze_parameter(&mut self, node: Node) {
        if !is_unknown(self.type_at(node)) {
            return;
        }
        let identity = self.identity(node);
        if self.is_unknown_parameter_registered(node, identity) {
            return;
        }
        let name = node.name().map_or("", NodeExt::source_text);
        self.report(
            "architecture/no-domain-unknown",
            node,
            format!("Internal parameter {name} carries domain data as unknown."),
            "Decode at the external boundary and type this internal parameter with the decoded domain type.",
        );
    }

    fn is_unknown_parameter_registered(&mut self, node: Node, identity: &NodeIdentity) -> bool {
        let workspace = self.ws;
        let adapts = |direction: &str| {
            workspace.exception_adapters.iter().any(|adapter| {
                adapter.direction == direction && identity_matches(&adapter.identity, identity)
            })
        };
        if !adapts(SIGNAL_HOST) && self.parameter_receives_captured_failure(node) {
            return true;
        }
        if workspace
            .boundary_decoders
            .iter()
            .any(|decoder| identity_owns(&decoder.identity, identity))
            || workspace
                .capability_predicates
                .iter()
                .any(|predicate| identity_matches(&predicate.identity, identity))
            || adapts(OBSERVE_PANIC)
        {
            return true;
        }
        let contract = self.parameter_contract_identity(node);
        workspace.opaque_unknown.iter().any(|exception| {
            identity_matches(&exception.identity, identity)
                || contract.is_some_and(|contract| identity_matches(&exception.identity, contract))
        })
    }

    /// Whether a `better-result` capture supplies the parameter's unknown value.
    pub fn parameter_receives_captured_failure(&self, parameter: Node) -> bool {
        let shared = self.shared;
        if shared
            .classifiers
            .get()
            .is_some_and(|classifiers| classifiers.contains(&parameter))
        {
            return true;
        }
        let function = parameter.up();
        if !is_function_like(function) || function.parameters().first() != Some(&parameter) {
            return false;
        }
        shared.callbacks.get().is_some_and(|callbacks| {
            callbacks.catch_mappers.contains(&function)
                || callbacks.match_handlers.contains(&function)
        })
    }

    fn registered_unknown_interpreter_owns(&self, identity: &NodeIdentity) -> bool {
        let workspace = self.ws;
        let registrations = [
            &workspace.boundary_decoders,
            &workspace.capability_predicates,
            &workspace.opaque_unknown,
        ];
        let mut owners = registrations
            .into_iter()
            .flatten()
            .map(|registration| &registration.identity)
            .chain(workspace.result_decoders.iter().map(|item| &item.identity))
            .chain(workspace.persisted_codecs.iter().map(|item| &item.identity))
            .chain(
                workspace
                    .open_protocol_adapters
                    .iter()
                    .map(|adapter| &adapter.identity),
            )
            .chain(
                workspace
                    .exception_adapters
                    .iter()
                    .filter(|adapter| adapter.direction == OBSERVE_PANIC)
                    .map(|adapter| &adapter.identity),
            );
        owners.any(|owner| identity_owns(owner, identity))
    }

    fn type_directly_contains_unknown(&mut self, node_type: Type, location: Node) -> bool {
        if is_unknown(node_type) {
            return true;
        }
        if node_type.is_union_or_intersection() {
            let mut members = node_type.parts().iter();
            return members.any(|member| self.type_directly_contains_unknown(*member, location));
        }
        if self.string_index_type(node_type).is_some_and(is_unknown)
            || self.number_index_type(node_type).is_some_and(is_unknown)
        {
            return true;
        }
        self.properties(node_type)
            .iter()
            .any(|property| is_unknown(self.declared_type_of_symbol(*property, location)))
    }

    fn captured_failure_owns(&mut self, expression: Node) -> bool {
        self.intrinsic_result_capture_owns_unknown(expression)
            || self.intrinsic_result_boundary_owns_unknown(expression)
    }

    pub fn analyze_unknown_member_read(&mut self, node: Node) {
        if !is_unknown(self.type_at(node)) {
            return;
        }
        let identity = self.identity(node);
        if self.registered_unknown_interpreter_owns(identity) {
            return;
        }
        let reads_captured_failure = if is_binding_element(node) {
            node.ancestors()
                .find(|owner| is_parameter(*owner))
                .is_some_and(|owner| self.parameter_receives_captured_failure(owner))
        } else {
            self.captured_failure_owns(node.inner())
        };
        if reads_captured_failure {
            return;
        }
        self.report(
            "architecture/no-unknown-member-read",
            node,
            format!(
                "Member {} in {} is read as unknown outside a registered boundary interpreter.",
                node.source_text(),
                identity.symbol_path,
            ),
            "Move the read into an exact registered decoder, capability check, or external exception adapter and return a closed typed projection.",
        );
    }

    fn has_call_signature(&mut self, expression: Node, matches: fn(Signature) -> bool) -> bool {
        let callee = self.type_at(expression);
        self.call_signatures(callee)
            .iter()
            .any(|signature| matches(*signature))
    }

    fn variable_initializer(&mut self, expression: Node) -> Option<Node> {
        let value = unwrap_expression(expression);
        if !is_identifier(value) {
            return None;
        }
        let symbol = self.symbol_at(value)?;
        let declaration = symbol
            .value_declaration()
            .or_else(|| symbol.declarations().first().copied())?;
        if !is_variable_declaration(declaration) {
            return None;
        }
        declaration.initializer()
    }

    /// The first argument in the list that a call passes to `apply`.
    fn first_applied_argument(&mut self, list: Node, seen: &mut Set<Node>) -> Option<Node> {
        let value = unwrap_expression(list);
        if !seen.insert(value) {
            return None;
        }
        if is_array_literal_expression(value) {
            return single_value(value.elements(), 0);
        }
        let initializer = self.variable_initializer(value)?;
        self.first_applied_argument(initializer, seen)
    }

    fn resolve_extraction_intrinsic(
        &mut self,
        expression: Node,
        seen: &mut Set<Node>,
    ) -> Option<ExtractionIntrinsic> {
        let value = unwrap_expression(expression);
        if !seen.insert(value) {
            return None;
        }
        if self.has_call_signature(value, is_extraction_intrinsic) {
            return Some(ExtractionIntrinsic { bound_source: None });
        }
        if is_call_expression(value)
            && let Some(target) = member_receiver(value.inner(), "bind")
        {
            self.resolve_extraction_intrinsic(target, seen)?;
            return Some(ExtractionIntrinsic {
                bound_source: single_value(value.arguments(), 1),
            });
        }
        let initializer = self.variable_initializer(value)?;
        self.resolve_extraction_intrinsic(initializer, seen)
    }

    /// The value that an intrinsic call iterates, reflects on, or coerces.
    fn extraction_argument(&mut self, call: Node) -> Option<Node> {
        let callee = unwrap_expression(call.inner());
        let arguments = call.arguments();
        if let Some(target) = member_receiver(callee, "call") {
            self.resolve_extraction_intrinsic(target, &mut Set::default())?;
            return single_value(arguments, 1);
        }
        if let Some(target) = member_receiver(callee, "apply") {
            self.resolve_extraction_intrinsic(target, &mut Set::default())?;
            let list = single_value(arguments, 1)?;
            return self.first_applied_argument(list, &mut Set::default());
        }
        let intrinsic = self.resolve_extraction_intrinsic(callee, &mut Set::default());
        if let Some(source) = intrinsic
            .as_ref()
            .and_then(|intrinsic| intrinsic.bound_source)
        {
            return Some(source);
        }
        if intrinsic.is_some()
            && let Some(argument) = single_value(arguments, 0)
        {
            return Some(argument);
        }
        let mapped = member_receiver(callee, "map")?;
        let mapper = arguments.first().copied()?;
        self.has_call_signature(mapper, is_intrinsic_coercer)
            .then_some(mapped)
    }

    pub fn expression_has_unknown_provenance(
        &mut self,
        expression: Node,
        seen: &mut Set<Node>,
    ) -> bool {
        let value = unwrap_expression(expression);
        if !seen.insert(value) {
            return false;
        }
        let value_type = self.type_at(value);
        if self.type_directly_contains_unknown(value_type, value) {
            return true;
        }
        if !value_type.has(TypeFlags::Any) {
            return false;
        }
        if is_call_expression(value)
            && let Some(source) = self.extraction_argument(value)
            && self.expression_has_unknown_provenance(source, seen)
        {
            return true;
        }
        self.variable_initializer(value)
            .is_some_and(|initializer| self.expression_has_unknown_provenance(initializer, seen))
    }

    /// The collection or value that a statement or expression takes apart.
    fn extraction_source(&mut self, node: Node) -> Option<Node> {
        match node.kind() {
            Kind::ForOfStatement => {
                let iterated = node.inner();
                let reported_at_call =
                    is_call_expression(iterated) && self.extraction_argument(iterated).is_some();
                (!reported_at_call).then_some(iterated)
            }
            Kind::SpreadElement | Kind::SpreadAssignment => Some(node.inner()),
            Kind::CallExpression => self.extraction_argument(node),
            _ => None,
        }
    }

    fn unknown_extraction_source(&mut self, node: Node) -> Option<Node> {
        let source = self.extraction_source(node)?;
        self.expression_has_unknown_provenance(source, &mut Set::default())
            .then_some(source)
    }

    pub fn analyze_unknown_extraction(&mut self, node: Node) {
        let Some(source) = self.unknown_extraction_source(node) else {
            return;
        };
        let identity = self.identity(node);
        if self.registered_unknown_interpreter_owns(identity) || self.captured_failure_owns(source)
        {
            return;
        }
        self.report(
            "architecture/no-unknown-member-read",
            node,
            format!(
                "Operation {} in {} extracts values from an unknown-bearing collection outside a registered boundary interpreter.",
                node.source_text(),
                identity.symbol_path,
            ),
            "Move iteration, reflective access, coercion, or manual assembly into an exact registered decoder and return a closed typed projection.",
        );
    }

    fn interprets_unknown(&mut self, node: Node) -> bool {
        if is_function_like(node) {
            return false;
        }
        let interprets = match node.kind() {
            Kind::ForOfStatement
            | Kind::SpreadElement
            | Kind::SpreadAssignment
            | Kind::CallExpression => self.unknown_extraction_source(node).is_some(),
            Kind::TypeOfExpression => is_unknown(self.type_at(node.inner())),
            Kind::BinaryExpression if operator(node) == Kind::InstanceOfKeyword => {
                is_unknown(self.type_at(left(node)))
            }
            Kind::PropertyAccessExpression | Kind::ElementAccessExpression => {
                is_unknown(self.type_at(node))
            }
            _ => false,
        };
        interprets || any_child(node, |child| self.interprets_unknown(child))
    }

    pub fn analyze_custom_decoder(&mut self, node: Node) {
        if !is_implemented_callable(node) || node.parameters().is_empty() {
            return;
        }
        let identity = self.identity(node);
        let key = identity_key(identity);
        if self.facts.reported_decoders.contains(&key)
            || self.registered_unknown_interpreter_owns(identity)
        {
            return;
        }
        let signature = self.declared_signature(node);
        let returned = self.return_type(signature);
        if !is_structured(returned) || !self.accepts_unknown(node) {
            return;
        }
        if self.type_contains_unknown(returned, node) {
            return;
        }
        let decodes = has_decoder_name(identity)
            || node
                .body()
                .is_some_and(|body| self.interprets_unknown(body));
        if !decodes {
            return;
        }
        self.facts.reported_decoders.insert(key);
        self.report(
            "architecture/no-unregistered-custom-decoder",
            node,
            format!(
                "Custom decoder {} converts an unknown-bearing input to a structured output without registered boundary provenance.",
                identity.symbol_path,
            ),
            "Register the exact decoder at its trust boundary or type the input if decoding already happened upstream.",
        );
    }

    fn accepts_unknown(&mut self, function: Node) -> bool {
        function.parameters().iter().any(|parameter| {
            let parameter_type = self.type_at(*parameter);
            self.type_directly_contains_unknown(parameter_type, *parameter)
        })
    }

    pub fn analyze_assertion(&mut self, node: Node) {
        if !is_unknown(self.type_at(node.inner())) {
            return;
        }
        let Some(asserted) = node.written_type() else {
            return;
        };
        if !is_structured(self.type_from_type_node(asserted)) {
            return;
        }
        self.report(
            "architecture/no-unknown-assertion",
            node,
            "Structured domain type is asserted directly from unknown.",
            "Use a registered complete decoder and pass its typed output to domain code.",
        );
    }

    pub fn analyze_predicate(&mut self, node: Node) {
        if !self.promises_structure_from_unknown(node) {
            return;
        }
        let identity = self.identity(node);
        let workspace = self.ws;
        if workspace
            .capability_predicates
            .iter()
            .any(|exception| identity_matches(&exception.identity, identity))
            || !self
                .facts
                .reported_predicates
                .insert(identity_key(identity))
        {
            return;
        }
        self.report(
            "architecture/no-rich-unknown-predicate",
            node,
            format!(
                "Predicate {} promises a structured type from unknown.",
                identity.symbol_path,
            ),
            "Replace it with a complete boundary schema decoder or register a narrow exact capability check.",
        );
    }

    fn promises_structure_from_unknown(&mut self, node: Node) -> bool {
        if !node.written_type().is_some_and(is_type_predicate_node) {
            return false;
        }
        let signature = self.declared_signature(node);
        let Some(predicate) = self.c.get_type_predicate_of_signature_exported(signature) else {
            return false;
        };
        let predicate = predicate.get();
        let (Some(promised), Some(index)) = (predicate.type_(), predicate.parameter_index()) else {
            return false;
        };
        let Some(&parameter) = node.parameters().get(index) else {
            return false;
        };
        is_unknown(self.type_at(parameter)) && is_structured(promised)
    }
}

/// The receiver of `receiver.member`.
fn member_receiver(expression: Node, member: &str) -> Option<Node> {
    if !is_property_access_expression(expression) || expression.name()?.txt() != member {
        return None;
    }
    Some(expression.inner())
}
