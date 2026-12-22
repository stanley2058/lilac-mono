//! Where a workflow may call the host APIs. Core identifies a call by its place in the source, so one
//! call site must not run in ways that Core cannot tell apart.

use std::collections::{HashMap, HashSet};

use serde::Serialize;

use crate::definition::{host_bindings, is_function_value, parameter_names};
use crate::is_host_call;
use crate::tree::*;
use crate::value::{self, Members};

/// An options object as far as the source decides it. Core owns the option schemas.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    call: &'static str,
    names: Vec<&'static str>,
    values: Members,
    has_dynamic_shape: bool,
    has_dynamic_value: bool,
}

struct Helper {
    name: &'static str,
    parameters: Vec<&'static str>,
    body: Node,
}

struct Module {
    source: Source,
    helpers: Vec<Helper>,
    /// Indexes into `helpers`.
    by_name: HashMap<&'static str, usize>,
    run: Node,
}

pub fn check_bindings(source: Source, statements: &[Node], definition: Node) -> Result<(), String> {
    let Some(run) = run_method(definition)? else {
        return Ok(());
    };
    let bindings = parameters(run).first().copied().and_then(host_bindings);
    let (Some(run), Some(bindings)) = (body(run), bindings) else {
        return Ok(());
    };
    let helpers = helpers(source, statements);
    let names = helpers.iter().enumerate();
    let module = Module {
        source,
        by_name: names.map(|(index, helper)| (helper.name, index)).collect(),
        helpers,
        run,
    };
    module.check_calls(run, &bindings)?;
    for helper in &module.helpers {
        let parameters = helper.parameters.iter().copied();
        let bindings = parameters.filter(|name| is_host_call(name)).collect();
        module.check_calls(helper.body, &bindings)?;
    }
    for name in module.host_calling() {
        module.check_invocations(name)?;
        for body in module.bodies() {
            each_node(body, &mut |node| check_direct_reference(name, node))?;
        }
    }
    Ok(())
}

fn run_method(definition: Node) -> Result<Option<Node>, String> {
    for &property in definition.properties() {
        let Some(name) = property.name().filter(|_| is_method_declaration(property)) else {
            continue;
        };
        if value::property_name(name)? == "run" {
            return Ok(Some(property));
        }
    }
    Ok(None)
}

fn helpers(source: Source, statements: &[Node]) -> Vec<Helper> {
    let mut helpers = Vec::new();
    let mut add = |name: Option<Node>, function: Node| {
        let (Some(name), Some(body)) = (name, body(function)) else {
            return;
        };
        helpers.push(Helper {
            name: text(name),
            parameters: parameter_names(source, function),
            body,
        });
    };
    for &statement in statements {
        if is_function_declaration(statement) {
            add(statement.name(), statement);
            continue;
        }
        for &declaration in declarations(statement) {
            let value = initializer(declaration).filter(|value| is_function_value(*value));
            if let Some(value) = value {
                add(declaration.name(), value);
            }
        }
    }
    helpers
}

impl Module {
    fn bodies(&self) -> impl Iterator<Item = Node> {
        std::iter::once(self.run).chain(self.helpers.iter().map(|helper| helper.body))
    }

    fn helper(&self, name: &str) -> Option<&Helper> {
        self.by_name.get(name).map(|&index| &self.helpers[index])
    }

    fn check_calls(&self, body: Node, bindings: &HashSet<&'static str>) -> Result<(), String> {
        self.check_node(body, body, bindings)
    }

    fn check_node(
        &self,
        node: Node,
        body: Node,
        bindings: &HashSet<&'static str>,
    ) -> Result<(), String> {
        if is_call_expression(node) {
            return self.check_call(node, body, bindings);
        }
        if is_identifier(node) && is_host_call(text(node)) && !names_a_member(node) {
            return Err(format!(
                "Workflow host API {} may only be called directly or forwarded unchanged",
                text(node)
            ));
        }
        each_child(node, &mut |child| self.check_node(child, body, bindings))
    }

    fn check_call(
        &self,
        call: Node,
        body: Node,
        bindings: &HashSet<&'static str>,
    ) -> Result<(), String> {
        check_member_call(expression(call))?;
        let name = callee(call);
        let host_call = name.filter(|name| is_host_call(name));
        if let Some(name) = host_call {
            if !bindings.contains(name) {
                return Err(format!(
                    "Workflow host API {name} is not bound in this scope"
                ));
            }
            if is_in_unscoped_callback(call, body) {
                return Err(format!(
                    "Workflow host API {name} cannot be called from an unscoped callback"
                ));
            }
        }
        let helper = name.and_then(|name| self.helper(name));
        let parameters = helper.map_or(&[][..], |helper| &helper.parameters);
        self.check_forwarded(call, parameters, bindings)?;
        for (index, &argument) in arguments(call).iter().enumerate() {
            if !is_identifier(argument) || !is_host_call(text(argument)) {
                self.check_node(argument, body, bindings)?;
                continue;
            }
            let name = text(argument);
            if !bindings.contains(name) || parameters.get(index) != Some(&name) {
                return Err(format!(
                    "Workflow host API {name} may only be forwarded to a same-named helper parameter"
                ));
            }
        }
        if host_call.is_some() {
            return Ok(());
        }
        self.check_node(expression(call), body, bindings)
    }

    fn check_forwarded(
        &self,
        call: Node,
        parameters: &[&'static str],
        bindings: &HashSet<&'static str>,
    ) -> Result<(), String> {
        for (index, &parameter) in parameters.iter().enumerate() {
            if !is_host_call(parameter) {
                continue;
            }
            let argument = arguments(call).get(index);
            let forwards = argument
                .is_some_and(|argument| is_identifier(*argument) && text(*argument) == parameter);
            if !forwards || !bindings.contains(parameter) {
                return Err(format!(
                    "Workflow helper {} requires same-named host binding {parameter}",
                    self.source.text(expression(call))
                ));
            }
        }
        Ok(())
    }

    /// The helpers that reach a host call, directly or through other helpers.
    fn host_calling(&self) -> Vec<&'static str> {
        let calls: Vec<HashSet<&str>> = self
            .helpers
            .iter()
            .map(|helper| called_names(helper.body))
            .collect();
        let callers = || self.helpers.iter().zip(&calls);
        let mut found: Vec<&'static str> = callers()
            .filter(|(_, calls)| calls.iter().any(|name| is_host_call(name)))
            .map(|(helper, _)| helper.name)
            .collect();
        let mut reaching: HashSet<&str> = found.iter().copied().collect();
        loop {
            let before = found.len();
            for (helper, calls) in callers() {
                if !calls.is_disjoint(&reaching) && reaching.insert(helper.name) {
                    found.push(helper.name);
                }
            }
            if found.len() == before {
                return found;
            }
        }
    }

    fn check_invocations(&self, name: &str) -> Result<(), String> {
        let mut invocations = Vec::new();
        for body in self.bodies() {
            each_node(body, &mut |node| {
                if callee(node) == Some(name) {
                    invocations.push(node);
                }
                Ok(())
            })?;
        }
        if invocations.len() > 1 {
            return Err(format!(
                "Workflow helper {name} contains host calls and cannot be invoked from multiple call sites"
            ));
        }
        for invocation in invocations {
            self.check_invocation(name, invocation)?;
        }
        Ok(())
    }

    fn check_invocation(&self, name: &str, invocation: Node) -> Result<(), String> {
        let mut ancestor = parent(invocation);
        while let Some(node) = ancestor.filter(|node| !is_function_like(*node)) {
            if is_loop(node) {
                return Err(format!(
                    "Workflow helper {name} contains host calls and cannot be invoked from a loop"
                ));
            }
            ancestor = parent(node);
        }
        let Some(container) = ancestor else {
            return Ok(());
        };
        let is_helper = body(container)
            .is_some_and(|body| self.helpers.iter().any(|helper| helper.body == body));
        if is_method_declaration(container) || is_helper || is_scoped_callback(container) {
            return Ok(());
        }
        Err(format!(
            "Workflow helper {name} contains host calls and cannot be invoked from an unscoped callback"
        ))
    }
}

fn called_names(body: Node) -> HashSet<&'static str> {
    let mut names = HashSet::new();
    let _ = each_node(body, &mut |node| {
        names.extend(callee(node));
        Ok(())
    });
    names
}

fn names_a_member(identifier: Node) -> bool {
    parent(identifier).is_some_and(|parent| {
        let is_member = matches!(
            parent.kind(),
            Kind::PropertyAccessExpression | Kind::PropertyAssignment | Kind::MethodDeclaration
        );
        is_member && parent.name() == Some(identifier)
    })
}

fn check_member_call(callee: Node) -> Result<(), String> {
    if callee.kind() == Kind::PropertyAccessExpression {
        return match callee.name().map(text) {
            Some(name) if is_host_call(name) => {
                Err(format!("Workflow host API {name} must be called directly"))
            }
            _ => Ok(()),
        };
    }
    if callee.kind() != Kind::ElementAccessExpression {
        return Ok(());
    }
    let key = callee.as_element_access_expression().argument_expression();
    if (is_string_literal(key) || is_identifier(key)) && is_host_call(text(key)) {
        return Err("Workflow host APIs cannot be called through computed members".into());
    }
    Ok(())
}

fn is_loop(node: Node) -> bool {
    matches!(
        node.kind(),
        Kind::ForStatement
            | Kind::ForInStatement
            | Kind::ForOfStatement
            | Kind::WhileStatement
            | Kind::DoStatement
    )
}

/// Core scopes the calls inside a callback of these two host APIs.
fn is_scoped_callback(function: Node) -> bool {
    parent(function).is_some_and(|call| {
        matches!(callee(call), Some("pipeline" | "phase")) && arguments(call).contains(&function)
    })
}

fn is_in_unscoped_callback(call: Node, owner: Node) -> bool {
    let mut ancestor = parent(call);
    while let Some(node) = ancestor.filter(|node| *node != owner) {
        if is_function_like(node) {
            return body(node) != Some(owner) && !is_scoped_callback(node);
        }
        ancestor = parent(node);
    }
    false
}

fn check_direct_reference(name: &str, node: Node) -> Result<(), String> {
    if !is_identifier(node) || text(node) != name {
        return Ok(());
    }
    let is_direct = parent(node).is_some_and(|parent| match parent.kind() {
        Kind::FunctionDeclaration | Kind::VariableDeclaration => parent.name() == Some(node),
        Kind::CallExpression => expression(parent) == node,
        _ => false,
    });
    if is_direct {
        return Ok(());
    }
    Err(format!(
        "Workflow helper {name} contains host calls and must be invoked directly"
    ))
}

pub fn check_arguments(source: Source, found: &mut Vec<Options>) -> Result<(), String> {
    each_node(source.root(), &mut |node| {
        let Some(call) = callee(node) else {
            return Ok(());
        };
        let arguments = arguments(node);
        let count = arguments.len();
        let options = match call {
            "agent" if count < 2 => {
                return Err("Workflow agent() requires options with a profile".into());
            }
            "agent" if count > 2 => {
                return Err("Workflow agent() accepts exactly a prompt and options".into());
            }
            "parallel" if count != 1 => {
                return Err("Workflow parallel() accepts only an array of promises".into());
            }
            "pipeline" if count > 3 => {
                return Err(
                    "Workflow pipeline() accepts items, a callback, and optional options".into(),
                );
            }
            "waitForReply" if count > 1 => {
                return Err("Workflow waitForReply() accepts one optional options object".into());
            }
            "agent" => arguments.get(1),
            "pipeline" => arguments.get(2),
            "waitForReply" => arguments.first(),
            _ => None,
        };
        let options = options.filter(|options| is_object_literal_expression(**options));
        found.extend(options.map(|options| read_options(call, *options)));
        Ok(())
    })
}

fn read_options(call: &'static str, node: Node) -> Options {
    let mut options = Options {
        call,
        names: Vec::new(),
        values: Members::default(),
        has_dynamic_shape: false,
        has_dynamic_value: false,
    };
    for &property in node.properties() {
        let Some(name) = option_name(property) else {
            options.has_dynamic_shape = true;
            continue;
        };
        options.names.push(name);
        match assigned_value(property).and_then(|value| value::literal(value).ok()) {
            Some(value) => options.values.0.push((name, value)),
            None => options.has_dynamic_value = true,
        }
    }
    options
}

fn option_name(property: Node) -> Option<&'static str> {
    let is_named = matches!(
        property.kind(),
        Kind::PropertyAssignment | Kind::ShorthandPropertyAssignment
    );
    let name = property.name().filter(|_| is_named)?;
    if name.kind() == Kind::ComputedPropertyName {
        let key = expression(name);
        return (is_string_literal(key) || is_numeric_literal(key)).then(|| text(key));
    }
    value::property_name(name).ok()
}
