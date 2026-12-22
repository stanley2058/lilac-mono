//! Where Core edits a workflow module to run it as a script.

use serde::Serialize;

use crate::definition::{context_elements, is_plain_context_binding};
use crate::is_host_call;
use crate::tree::*;

/// Offsets count UTF-16 code units.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Module {
    import: Range,
    /// From `export default` to the definition object.
    export: Range,
    /// From the definition object to the end of the `defineWorkflow` call.
    export_end: Range,
    host_calls: Vec<HostCall>,
}

#[derive(Serialize)]
struct Range {
    start: u32,
    end: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HostCall {
    kind: &'static str,
    start: u32,
    arguments_start: u32,
    has_arguments: bool,
}

pub fn locate(text: &str) -> Result<Module, String> {
    let source = Source::parse(text.to_owned());
    let statements = source.statements();
    let import = statements.first();
    let import = import.filter(|node| node.kind() == Kind::ImportDeclaration);
    let Some(&import) = import else {
        return Err("Workflow compiler expected the validated virtual import".into());
    };
    let export = statements.last();
    let export = export.filter(|node| node.kind() == Kind::ExportAssignment);
    let Some(&export) = export else {
        return Err("Workflow compiler expected the validated default export".into());
    };
    let call = expression(export);
    if !is_call_expression(call) {
        return Err("Workflow definition call is missing".into());
    }
    let definition = arguments(call).first();
    let Some(&definition) = definition.filter(|node| is_object_literal_expression(**node)) else {
        return Err("Workflow definition object is missing".into());
    };
    check_context(definition)?;
    Ok(Module {
        import: Range {
            start: source.start_offset(import),
            end: source.end_offset(import),
        },
        export: Range {
            start: source.start_offset(export),
            end: source.start_offset(definition),
        },
        export_end: Range {
            start: source.end_offset(definition),
            end: source.end_offset(call),
        },
        host_calls: host_calls(source)?,
    })
}

fn check_context(definition: Node) -> Result<(), String> {
    let run = definition.properties().iter().copied().find(|property| {
        let name = property.name().filter(|_| is_method_declaration(*property));
        name.is_some_and(|name| plain_name(name) == Ok("run"))
    });
    let run = run.filter(|run| body(*run).is_some());
    let parameter = run.and_then(|run| parameters(run).first().copied());
    let Some(context) = parameter.and_then(context_elements) else {
        return Err("Workflow run context must use object destructuring".into());
    };
    for element in context {
        if is_plain_context_binding(element, plain_name) != Ok(true) {
            return Err(
                "Workflow run context may destructure only unaliased declared workflow APIs".into(),
            );
        }
    }
    Ok(())
}

fn plain_name(name: Node) -> Result<&'static str, String> {
    if is_identifier(name) || is_string_literal(name) {
        return Ok(text(name));
    }
    Err("the name is computed".into())
}

fn host_calls(source: Source) -> Result<Vec<HostCall>, String> {
    let mut calls = Vec::new();
    each_node(source.root(), &mut |node| {
        let Some(kind) = callee(node).filter(|name| is_host_call(name)) else {
            return Ok(());
        };
        calls.push(HostCall {
            kind,
            start: source.start_offset(node),
            arguments_start: source.arguments_offset(node),
            has_arguments: !arguments(node).is_empty(),
        });
        Ok(())
    })?;
    Ok(calls)
}
