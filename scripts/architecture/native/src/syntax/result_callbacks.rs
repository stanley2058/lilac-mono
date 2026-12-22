//! Keeps async work out of the callbacks given to Result combinators.

use std::cell::OnceCell;

use super::SyntaxFinding;
use super::tree::*;
use crate::ts::*;

const COMBINATORS: [&str; 13] = [
    "andThen",
    "andThenAsync",
    "map",
    "mapError",
    "match",
    "tap",
    "tapAsync",
    "tapBoth",
    "tapBothAsync",
    "tapError",
    "tapErrorAsync",
    "tryRecover",
    "tryRecoverAsync",
];

pub fn check(tree: &Tree) -> Vec<SyntaxFinding> {
    let results = OnceCell::new();
    let mut findings = Vec::new();
    for call in tree.calls() {
        let Some((receiver, method)) = member_access(callee(call)) else {
            continue;
        };
        if !COMBINATORS.contains(&method) {
            continue;
        }
        let mut callbacks = Vec::new();
        for &argument in call.get().arguments() {
            collect_async_callbacks(argument, &mut callbacks);
        }
        if callbacks.is_empty() {
            continue;
        }
        let results = results.get_or_init(|| Results::of(tree));
        let at = tree.start(call);
        if !results.is_namespace(receiver, at) && !results.is_result(receiver, at, tree) {
            continue;
        }
        findings.extend(callbacks.into_iter().map(|callback| {
            tree.finding(
                "lilac/no-inline-async-result-callback",
                "inline-async-result-callback",
                callback,
                "Use a named Result-returning adapter or declarative Result.gen workflow",
            )
        }));
    }
    findings
}

fn collect_async_callbacks(node: Node, callbacks: &mut Vec<Node>) {
    if is_function_value(node) {
        if is_async(node) {
            callbacks.push(node);
        }
        return;
    }
    if !is_object_literal_expression(node) {
        return;
    }
    for &property in node.get().properties() {
        if is_property_assignment(property) {
            if let Some(value) = property.initializer() {
                collect_async_callbacks(value, callbacks);
            }
            continue;
        }
        if is_method_declaration(property) && is_async(property) {
            callbacks.push(property);
        }
    }
}

/// Names that hold `Result`, the better-result module, its `ok` and `err`, or a Result.
#[derive(Default)]
struct Results {
    modules: Set<&'static str>,
    types: Set<&'static str>,
    namespaces: Provenance,
    factories: Provenance,
    values: Provenance,
}

impl Results {
    fn of(tree: &Tree) -> Self {
        let mut found = Self::default();
        for import in tree.imports() {
            if import.module != "better-result" {
                continue;
            }
            found
                .modules
                .extend(import.namespace().filter(|name| !tree.is_mutated(name)));
            let at = tree.start(import.statement);
            for name in import.names() {
                if tree.is_mutated(name.local) {
                    continue;
                }
                match name.imported {
                    "Result" => {
                        found.namespaces.set(tree, name.local, at);
                        found.types.insert(name.local);
                    }
                    "ok" | "err" => {
                        found.factories.set(tree, name.local, at);
                    }
                    _ => {}
                }
            }
        }
        for &node in &tree.nodes {
            if (is_variable_declaration(node) || is_parameter(node))
                && let Some(name) = node.name().and_then(identifier_name)
                && !tree.is_mutated(name)
                && found.is_result_type(node)
            {
                found.values.set(tree, name, tree.start(node));
            }
        }
        while found.follow_names(tree) {}
        found
    }

    fn is_result_type(&self, declaration: Node) -> bool {
        declaration
            .written_type()
            .filter(|written| is_type_reference_node(*written))
            .and_then(|written| identifier_name(written.as_type_reference_node().type_name))
            .is_some_and(|name| self.types.contains(name))
    }

    fn follow_names(&mut self, tree: &Tree) -> bool {
        let mut changed = false;
        for &node in &tree.nodes {
            let declared = named_value(node);
            let Some((name, value)) = declared.or_else(|| assigned_value(node)) else {
                continue;
            };
            if tree.is_mutated(name) {
                continue;
            }
            let at = tree.start(node);
            if declared.is_some() && self.is_namespace(value, at) {
                changed |= self.namespaces.set(tree, name, at);
            }
            if self.is_result(value, at, tree) {
                changed |= self.values.set(tree, name, at);
            }
        }
        changed
    }

    fn is_namespace(&self, expression: Node, at: u32) -> bool {
        if let Some(name) = referenced_name(expression) {
            return self.namespaces.holds(name, at);
        }
        member_access(expression).is_some_and(|(receiver, member)| {
            member == "Result"
                && identifier_name(receiver).is_some_and(|name| self.modules.contains(name))
        })
    }

    fn is_result(&self, expression: Node, at: u32, tree: &Tree) -> bool {
        let value = unwrap_expression(expression);
        if let Some(name) = identifier_name(value) {
            return self.values.holds(name, at);
        }
        if !is_call_expression(value) {
            return false;
        }
        if let Some(name) = identifier_name(callee(value)) {
            return self.factories.holds(name, at);
        }
        let Some((receiver, method)) = member_access(callee(value)) else {
            return false;
        };
        let at = tree.start(value);
        (matches!(method, "err" | "ok" | "try") && self.is_namespace(receiver, at))
            || (COMBINATORS.contains(&method)
                && !method.ends_with("Async")
                && method != "match"
                && self.is_result(receiver, at, tree))
    }
}
