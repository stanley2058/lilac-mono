//! Judges registered Result decoders and unknown-free modules, with questions that the checks of
//! other registered infrastructure share.

use crate::cx::{Cx, Fallible};
use crate::model::{ResultDecoderRegistration, UnknownFreeModuleRegistration};
use crate::registry::is_callable_implementation;
use crate::symbols::property_name_text;
use crate::ts::*;
use crate::types::MAX_VISITED_PROPERTIES;

/// Flags that a decoded value or a specific error must not reach.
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

/// The values of `left` that `right` lacks, sorted and without repeats.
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

    /// The name of an object member, when it is written out or computed from one string literal.
    pub fn property_string_value(&mut self, property: Node) -> Option<String> {
        let name = property.name()?;
        if !is_computed_property_name(name) {
            return property_name_text(name).map(str::to_owned);
        }
        let computed = self.type_at(name.inner());
        string_literal_text(computed)
    }

    /// The success and error types a callable declares as a direct `Result`.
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

    /// The type a declaration writes out, or the type the compiler infers for it.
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

    pub fn analyze_unknown_free_module(
        &mut self,
        registration: &'static UnknownFreeModuleRegistration,
    ) -> Fallible {
        let module = &registration.module;
        let Some(file) = self.production_module(module) else {
            return Err(format!(
                "Unknown-free module {}/{module} must resolve to exactly one source module; found 0.",
                self.ws.name,
            ));
        };
        let mut reported: Set<u32> = Set::default();
        each_node(file.node(), &mut |node| {
            let Some(declared) = self.unknown_free_declaration_type(node) else {
                return;
            };
            if !self.type_contains_unknown(declared, node) || !reported.insert(node.start()) {
                return;
            }
            self.report(
                "architecture/unknown-free-module",
                node,
                format!(
                    "Unknown-free module {module} exposes unknown through {}.",
                    unknown_free_declaration_description(node),
                ),
                "Project boundary data before rendering; parameters, returns, aliases, properties, generics, maps, unions, and locals must be recursively unknown-free.",
            );
        });
        Ok(())
    }

    fn unknown_free_declaration_type(&mut self, node: Node) -> Option<Type> {
        if is_type_alias_declaration(node) {
            return node
                .written_type()
                .map(|aliased| self.type_from_type_node(aliased));
        }
        if is_parameter(node)
            || is_variable_declaration(node)
            || is_property_declaration(node)
            || is_property_signature_declaration(node)
        {
            return Some(self.written_or_inferred_type(node));
        }
        if !is_function_like(node) || is_constructor_declaration(node) {
            return None;
        }
        let signature = self.declared_signature(node);
        signature.declaration()?;
        Some(self.return_type(signature))
    }
}

pub fn string_literal_text(node_type: Type) -> Option<String> {
    if !node_type.has(TypeFlags::StringLiteral) {
        return None;
    }
    node_type.literal_text()
}

fn unknown_free_declaration_description(node: Node) -> String {
    let description = match node.kind() {
        Kind::Parameter => "parameter",
        Kind::VariableDeclaration => "local",
        Kind::PropertyDeclaration | Kind::PropertySignature => "property",
        Kind::TypeAliasDeclaration => "type alias",
        _ => return "return type".to_owned(),
    };
    let name = node.name().map_or("", NodeExt::source_text);
    format!("{description} {name}")
}
