use crate::cx::{Cx, Fallible};
use crate::model::ResultDecoderRegistration;
use crate::registry::is_callable_implementation;
use crate::symbols::property_name_text;
use crate::ts::*;
use crate::types::MAX_VISITED_PROPERTIES;

pub const UNDECODED: TypeFlags = TypeFlags::Any
    .union(TypeFlags::Unknown)
    .union(TypeFlags::Never);

pub fn has_export_modifier(node: Node) -> bool {
    node.modifier_nodes()
        .iter()
        .any(|modifier| modifier.kind() == Kind::ExportKeyword)
}

pub fn is_initialized_variable(node: Node) -> bool {
    is_variable_declaration(node) && node.initializer().is_some()
}

pub fn object_literal_initializer(declaration: Node) -> Option<Node> {
    declaration
        .initializer()
        .map(unwrap_expression)
        .filter(|object| is_object_literal_expression(*object))
}

/// Sorted and without repeats.
pub fn missing_values<'a, L: AsRef<str>, R: AsRef<str>>(
    left: &'a [L],
    right: &[R],
) -> Vec<&'a str> {
    let mut missing: Vec<&str> = left
        .iter()
        .map(AsRef::as_ref)
        .filter(|value| !right.iter().any(|other| other.as_ref() == *value))
        .collect();
    missing.sort_unstable();
    missing.dedup();
    missing
}

impl Cx<'_> {
    pub fn where_rule_covers(
        &mut self,
        rule: &str,
        module: &str,
        judge: impl FnOnce(&mut Self) -> Fallible,
    ) -> Fallible {
        if !self.rule_applies(&format!("architecture/{rule}"), module) {
            return Ok(());
        }
        judge(self)
    }

    pub fn property_string_value(&mut self, property: Node) -> Option<String> {
        let name = property.name()?;
        if !is_computed_property_name(name) {
            return property_name_text(name).map(str::to_owned);
        }
        let computed = self.type_at(name.inner());
        string_literal_text(computed)
    }

    pub fn declared_result(&mut self, declaration: Node) -> Option<(Type, Type)> {
        let signature = self.declared_signature(declaration);
        signature.declaration()?;
        let returned = self.return_type(signature);
        if !self.is_direct_result_type(returned) {
            return None;
        }
        self.result_type_arguments(returned)
    }

    pub fn is_specific_error(&mut self, error: Type, location: Node) -> bool {
        !self.type_contains_flags_within(error, UNDECODED, location, false, MAX_VISITED_PROPERTIES)
    }

    fn written_or_inferred_type(&mut self, node: Node) -> Type {
        match node.written_type() {
            Some(written) => self.type_from_type_node(written),
            None => self.type_at(node),
        }
    }

    pub fn analyze_result_decoder(
        &mut self,
        registration: &'static ResultDecoderRegistration,
    ) -> Fallible {
        let declaration = self.require_registered_node(
            "Result decoder",
            None,
            &registration.identity,
            is_callable_implementation,
        )?;
        let parameters = declaration.parameters();
        let input = parameters.get(registration.input_parameter).copied();
        let result = self.declared_result(declaration);
        let mut failures: Vec<&str> = Vec::new();
        if !declaration.type_parameters().is_empty() {
            failures.push("decoder is generic");
        }
        if input.is_none() {
            failures.push("registered input parameter does not exist");
        }
        if !input.is_some_and(|input| self.decoder_accepts_unknown(input)) {
            failures.push("registered input does not contain unknown boundary data");
        }
        if result.is_none() {
            failures.push("return type is not a direct better-result Result<T, E>");
        }
        if !result
            .is_some_and(|(success, _)| !self.type_contains_flags(success, UNDECODED, declaration))
        {
            failures.push("Result success type is not fully decoded");
        }
        if !result.is_some_and(|(_, error)| self.is_specific_error(error, declaration)) {
            failures.push("Result error type is not specific");
        }
        if failures.is_empty() {
            return Ok(());
        }
        self.report(
            "architecture/result-decoder-contract",
            input.unwrap_or(declaration),
            format!(
                "Registered Result decoder {} is invalid: {}.",
                registration.identity.export_name,
                failures.join("; "),
            ),
            "Decode the exact boundary input with a non-generic callable returning Result<Decoded, SpecificError>.",
        );
        Ok(())
    }

    fn decoder_accepts_unknown(&mut self, input: Node) -> bool {
        let input_type = self.written_or_inferred_type(input);
        self.type_contains_unknown(input_type, input)
    }
}

pub fn string_literal_text(node_type: Type) -> Option<String> {
    if !node_type.has(TypeFlags::StringLiteral) {
        return None;
    }
    node_type.literal_text()
}
