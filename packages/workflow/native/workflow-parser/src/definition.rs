//! What a workflow module must look like, and the static metadata it declares.

use std::collections::HashSet;

use serde::Serialize;

use crate::host_calls::{self, Options};
use crate::tree::*;
use crate::value::{self, Members};
use crate::{HOST_CALLS, is_context_name, is_host_call};

const DEFINITION_PROPERTIES: [&str; 6] =
    ["name", "description", "input", "resources", "limits", "run"];

/// Core checks the options before it reports the error, because their calls come first.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Definition {
    host_call_options: Vec<Options>,
    metadata: Option<Members>,
    error: Option<String>,
}

pub fn read(text: &str) -> Definition {
    let mut host_call_options = Vec::new();
    let (metadata, error) = match read_metadata(text, &mut host_call_options) {
        Ok(metadata) => (Some(metadata), None),
        Err(error) => (None, Some(error)),
    };
    Definition {
        host_call_options,
        metadata,
        error,
    }
}

fn read_metadata(text: &str, options: &mut Vec<Options>) -> Result<Members, String> {
    let source = Source::parse(text.to_owned());
    let definition = definition_object(source, text)?;
    host_calls::check_arguments(source, options)?;
    static_metadata(definition)
}

fn definition_object(source: Source, text: &str) -> Result<Node, String> {
    if let Some(error) = source.syntax_error() {
        return Err(format!("Invalid workflow JavaScript syntax: {error}"));
    }
    if has_source_map(text) {
        return Err("Workflow source-map indirection is not allowed".into());
    }
    each_node(source.root(), &mut check_forbidden_syntax)?;
    let statements = source.statements();
    let (Some(&first), Some(&last)) = (statements.first(), statements.last()) else {
        return Err("Workflow first statement must import defineWorkflow".into());
    };
    check_import(first)?;
    if last.kind() != Kind::ExportAssignment || last.as_export_assignment().is_export_equals() {
        return Err("Workflow last statement must be the default defineWorkflow export".into());
    }
    let helpers = &statements[1..statements.len() - 1];
    check_top_level(source, helpers)?;
    let call = expression(last);
    if callee(call) != Some("defineWorkflow") || arguments(call).len() != 1 {
        return Err("Default export must be defineWorkflow({...})".into());
    }
    let definition = arguments(call)[0];
    if !is_object_literal_expression(definition) {
        return Err("defineWorkflow requires one object literal".into());
    }
    host_calls::check_bindings(source, helpers, definition)?;
    Ok(definition)
}

/// Finds `# sourceMappingURL =` and `@ sourceMappingURL =`, with any whitespace between the parts.
fn has_source_map(text: &str) -> bool {
    let is_space = |character: char| {
        character == '\u{FEFF}' || (character.is_whitespace() && character != '\u{85}')
    };
    text.match_indices("sourceMappingURL").any(|(start, name)| {
        let before = text[..start].trim_end_matches(is_space);
        let after = text[start + name.len()..].trim_start_matches(is_space);
        before.ends_with(['#', '@']) && after.starts_with('=')
    })
}

fn check_forbidden_syntax(node: Node) -> Result<(), String> {
    if is_numeric_literal(node) {
        return value::finite_number(node).map(|_| ());
    }
    if is_call_expression(node) && expression(node).kind() == Kind::ImportKeyword {
        return Err("Dynamic import is not allowed in workflows".into());
    }
    if let Some(name @ ("require" | "eval" | "Function")) = callee(node) {
        return Err(format!("{name} is not allowed in workflows"));
    }
    if node.kind() == Kind::NewExpression {
        let constructor = expression(node);
        if is_identifier(constructor) && text(constructor) == "Function" {
            return Err("Function constructor is not allowed in workflows".into());
        }
    }
    Ok(())
}

fn check_import(statement: Node) -> Result<(), String> {
    if statement.kind() != Kind::ImportDeclaration {
        return Err("Workflow first statement must import defineWorkflow".into());
    }
    let import = statement.as_import_declaration();
    if !is_string_literal(import.module_specifier)
        || text(import.module_specifier) != "@lilac/workflow"
    {
        return Err("Workflow may import only from \"@lilac/workflow\"".into());
    }
    if import.attributes().is_some() {
        return Err("Workflow import attributes are not allowed".into());
    }
    let not_exact = || {
        String::from(
            "Workflow import must be exactly: import { defineWorkflow } from \"@lilac/workflow\"",
        )
    };
    let clause = import.import_clause.ok_or_else(not_exact)?;
    let clause = clause.as_import_clause();
    let bindings = clause.named_bindings.ok_or_else(not_exact)?;
    if matches!(
        clause.phase_modifier(),
        Kind::TypeKeyword | Kind::SourceKeyword
    ) || clause.name.is_some()
        || bindings.kind() != Kind::NamedImports
    {
        return Err(not_exact());
    }
    let &[imported] = bindings.elements() else {
        return Err(not_exact());
    };
    if imported.property_name().is_some()
        || imported.name().map(text) != Some("defineWorkflow")
        || imported.is_type_only()
    {
        return Err("defineWorkflow cannot be aliased or imported as a type".into());
    }
    Ok(())
}

fn check_top_level(source: Source, statements: &[Node]) -> Result<(), String> {
    let mut bindings = HashSet::from(["defineWorkflow"]);
    let mut bind = |name: &'static str| {
        if is_context_name(name) || !bindings.insert(name) {
            return Err(format!(
                "Workflow helper cannot use reserved or duplicate binding: {name}"
            ));
        }
        Ok(())
    };
    for &statement in statements {
        if is_function_declaration(statement) {
            let Some(name) = statement.name() else {
                return Err("Workflow helper function declarations must be named".into());
            };
            bind(text(name))?;
            check_helper(source, statement)?;
            continue;
        }
        if !is_variable_statement(statement) || !is_constant(statement) {
            return Err(
                "Workflow top level may contain only pure function declarations and const declarations"
                    .into(),
            );
        }
        for &declaration in declarations(statement) {
            let name = declaration.name().filter(|name| is_identifier(*name));
            let (Some(name), Some(value)) = (name, initializer(declaration)) else {
                return Err(
                    "Workflow top-level constants require an identifier and initializer".into(),
                );
            };
            let name = text(name);
            bind(name)?;
            if is_function_value(value) {
                check_helper(source, value)?;
                continue;
            }
            value::literal(value).map_err(|_| {
                format!(
                    "Workflow top-level constant {name} must be a static JSON literal or function"
                )
            })?;
        }
    }
    Ok(())
}

pub fn is_function_value(node: Node) -> bool {
    is_arrow_function(node) || is_function_expression(node)
}

fn check_helper(source: Source, helper: Node) -> Result<(), String> {
    let Some(body) = body(helper) else {
        return Err("Workflow helper functions require a body".into());
    };
    if let Some(name) = helper.name().map(text)
        && (name == "defineWorkflow" || is_context_name(name))
    {
        return Err(format!(
            "Workflow helper cannot use reserved binding: {name}"
        ));
    }
    check_helper_parameters(&parameters(helper))?;
    let names = parameter_names(source, helper);
    each_node(body, &mut |node| match callee(node) {
        Some(name) if is_host_call(name) && !names.contains(&name) => Err(format!(
            "Workflow helper must receive host API {name} as a same-named parameter"
        )),
        _ => Ok(()),
    })?;
    check_shadowing(body)
}

/// As written, so a name with an escape does not count as the name it stands for.
pub fn parameter_names(source: Source, function: Node) -> Vec<&'static str> {
    let names = parameters(function)
        .into_iter()
        .filter_map(|node| node.name());
    names.map(|name| source.text(name)).collect()
}

fn check_helper_parameters(parameters: &[Node]) -> Result<(), String> {
    let mut seen = HashSet::new();
    for &node in parameters {
        let parameter = node.as_parameter_declaration();
        if parameter.dot_dot_dot_token().is_some()
            || parameter.initializer().is_some()
            || !is_identifier(parameter.name)
        {
            return Err("Workflow helper parameters must be plain identifiers".into());
        }
        let name = text(parameter.name);
        if !seen.insert(name) {
            return Err(format!("Duplicate workflow helper parameter: {name}"));
        }
    }
    Ok(())
}

/// A pattern binds its names through its elements, which `check_shadowing` also visits.
fn check_shadowing(body: Node) -> Result<(), String> {
    each_node(body, &mut |node| {
        let declares = matches!(
            node.kind(),
            Kind::VariableDeclaration
                | Kind::Parameter
                | Kind::BindingElement
                | Kind::FunctionDeclaration
                | Kind::FunctionExpression
                | Kind::ClassDeclaration
                | Kind::ClassExpression
        );
        let name = node.name().filter(|name| declares && is_identifier(*name));
        match name.map(text) {
            Some(name) if is_context_name(name) => Err(format!(
                "Workflow code cannot shadow reserved host API binding: {name}"
            )),
            _ => Ok(()),
        }
    })
}

fn static_metadata(definition: Node) -> Result<Members, String> {
    let mut metadata = Members::default();
    let mut seen = HashSet::new();
    for &property in definition.properties() {
        let Some(name) = property.name() else {
            return Err("Workflow definition properties must be named".into());
        };
        let name = value::property_name(name)?;
        if name == "capabilities" {
            return Err("Workflow definition property 'capabilities' was removed; rename resource bounds to 'resources'".into());
        }
        if !DEFINITION_PROPERTIES.contains(&name) {
            return Err(format!("Unknown workflow definition property: {name}"));
        }
        if !seen.insert(name) {
            return Err(format!("Duplicate workflow definition property: {name}"));
        }
        if name == "run" {
            check_run(property)?;
            continue;
        }
        let Some(value) = assigned_value(property) else {
            return Err(format!(
                "Workflow {name} must be an explicit static property"
            ));
        };
        metadata.0.push((name, value::literal(value)?));
    }
    if !seen.contains("run") {
        return Err("Workflow definition requires an async run method".into());
    }
    Ok(metadata)
}

fn check_run(run: Node) -> Result<(), String> {
    if !is_method_declaration(run) {
        return Err("Workflow run must use async method syntax".into());
    }
    let is_async = run
        .modifier_nodes()
        .iter()
        .any(|modifier| modifier.kind() == Kind::AsyncKeyword);
    let (Some(body), &[parameter], true) = (body(run), &parameters(run)[..], is_async) else {
        return Err(
            "Workflow run must be an async method with exactly one context parameter".into(),
        );
    };
    let Some(context) = context_elements(parameter) else {
        return Err("Workflow run context must use object destructuring".into());
    };
    for element in context {
        if !is_plain_context_binding(element, value::property_name)? {
            return Err(
                "Workflow run context may destructure only unaliased declared workflow APIs".into(),
            );
        }
    }
    check_shadowing(body)
}

/// The bindings of a destructured context parameter.
pub fn context_elements(parameter: Node) -> Option<Vec<Node>> {
    let pattern = parameter
        .name()
        .filter(|name| is_object_binding_pattern(*name))?;
    Some(pattern.elements().to_vec())
}

pub fn is_plain_context_binding(
    element: Node,
    property_name: impl Fn(Node) -> Result<&'static str, String>,
) -> Result<bool, String> {
    let binding = element.as_binding_element();
    let name = binding.name.filter(|name| is_identifier(*name));
    let Some(name) = name.map(text) else {
        return Ok(false);
    };
    if binding.dot_dot_dot_token().is_some() || binding.initializer().is_some() {
        return Ok(false);
    }
    let property = binding.property_name().map(property_name).transpose()?;
    Ok(property.is_none_or(|property| property == name) && is_context_name(name))
}

pub fn host_bindings(parameter: Node) -> Option<HashSet<&'static str>> {
    let elements = context_elements(parameter)?.into_iter();
    let names = elements.filter_map(|element| element.name());
    let names = names.filter(|name| is_identifier(*name)).map(text);
    Some(names.filter(|name| HOST_CALLS.contains(name)).collect())
}
