use std::cell::OnceCell;

use super::SyntaxFinding;
use super::tree::*;
use crate::model::ExceptionAdapter;
use crate::ts::*;

const RULE: &str = "lilac/no-exception-flow";

/// Reports production exception flow outside the adapters registered for this module.
pub fn check(tree: &Tree, adapters: &[&ExceptionAdapter]) -> Vec<SyntaxFinding> {
    let facts = Facts {
        tree,
        promises: OnceCell::new(),
        captures: OnceCell::new(),
        callbacks: OnceCell::new(),
        stream_controllers: OnceCell::new(),
    };
    let mut findings = Vec::new();
    let mut add = |node: Node, kind: &'static str, message: &str, owner: Node| {
        let allowed = adapters.iter().any(|adapter| {
            direction_allows(&adapter.direction, kind)
                && adapter.identity.export_name == tree.containing_symbol(owner)
        });
        if !allowed {
            findings.push(tree.finding_of(RULE, kind, node, message, owner));
        }
    };
    for &node in &tree.nodes {
        match node.kind() {
            Kind::TryStatement => add(
                node,
                "try-statement",
                "Use object-form Result.try or Result.tryPromise; production try statements are forbidden",
                node,
            ),
            Kind::ThrowStatement if !facts.is_captured_throw(node) => add(
                node,
                "throw",
                "Return a typed Result error; throw only in an exactly registered adapter",
                node,
            ),
            Kind::NewExpression => {
                for call in facts.used_reject_calls(node) {
                    add(
                        call,
                        "rejection-callback",
                        "Return Promise<Result<T, E>> instead of invoking a Promise reject channel",
                        call,
                    );
                }
            }
            Kind::CallExpression => {
                if let Some(flow) = facts.call_flow(node) {
                    add(flow.node, flow.kind, flow.message, flow.owner);
                }
            }
            _ => {}
        }
    }
    findings
}

/// No direction allows a try statement.
fn direction_allows(direction: &str, kind: &str) -> bool {
    match kind {
        "throw" | "promise-catch" | "rejection-callback" => true,
        "promise-reject" | "stream-error-signal" => direction == "signal-host",
        _ => false,
    }
}

struct Flow {
    node: Node,
    kind: &'static str,
    message: &'static str,
    owner: Node,
}

struct Facts<'t> {
    tree: &'t Tree,
    promises: OnceCell<Promises>,
    captures: OnceCell<Captures>,
    callbacks: OnceCell<Map<&'static str, Option<Node>>>,
    stream_controllers: OnceCell<Set<&'static str>>,
}

impl Facts<'_> {
    fn promises(&self) -> &Promises {
        self.promises.get_or_init(|| Promises::of(self.tree))
    }

    fn call_flow(&self, call: Node) -> Option<Flow> {
        let member = member_access(callee(call));
        if self.is_promise_reject(call, member) {
            return Some(Flow {
                node: call,
                kind: "promise-reject",
                message: "Return Result.err instead of Promise.reject",
                owner: call,
            });
        }
        let (receiver, method) = member?;
        match method {
            "catch" => {
                let callback = call.get().arguments().first().copied();
                Some(Flow {
                    node: call,
                    kind: "promise-catch",
                    message: "Use Result.tryPromise for ordinary rejection capture; reserve .catch for an exact host signal contract",
                    owner: callback
                        .filter(|callback| !is_spread_element(*callback))
                        .map_or(call, |callback| self.callback_owner(callback)),
                })
            }
            "then" => {
                let rejection = rejection_argument(call)?;
                Some(Flow {
                    node: rejection,
                    kind: "rejection-callback",
                    message: "Capture rejection in a named Result-returning adapter before composition",
                    owner: self.callback_owner(rejection),
                })
            }
            _ => self
                .signals_host_error(call, receiver, method)
                .then_some(Flow {
                    node: call,
                    kind: "stream-error-signal",
                    message: "Map the Result to the host error signal in an exactly registered framework adapter",
                    owner: call,
                }),
        }
    }

    fn is_promise_reject(&self, call: Node, member: Option<(Node, &str)>) -> bool {
        let at = self.tree.start(call);
        match member {
            Some((receiver, "reject")) => self.promises().is_constructor(receiver, at),
            Some(_) => false,
            None => referenced_name(callee(call))
                .is_some_and(|name| self.promises().reject_functions.holds(name, at)),
        }
    }

    /// The body that handles a rejection, where the file shows it.
    fn callback_owner(&self, callback: Node) -> Node {
        let written = unwrap_expression(callback);
        if is_function_value(written) {
            return written.body().unwrap_or(callback);
        }
        let named = identifier_name(written)
            .and_then(|name| *self.callbacks().get(name)?)
            .and_then(|function| function.body());
        named.unwrap_or(callback)
    }

    /// Functions by name, without the names that several functions share.
    fn callbacks(&self) -> &Map<&'static str, Option<Node>> {
        self.callbacks.get_or_init(|| {
            let mut callbacks = Map::default();
            for &node in &self.tree.nodes {
                let named = match named_value(node) {
                    Some((name, value)) if is_function_value(value) => Some((name, value)),
                    None if is_function_declaration(node) && node.body().is_some() => {
                        node.name().map(|name| (name.txt(), node))
                    }
                    _ => None,
                };
                if let Some((name, function)) = named {
                    callbacks
                        .entry(name)
                        .and_modify(|known| *known = None)
                        .or_insert(Some(function));
                }
            }
            callbacks
        })
    }

    fn signals_host_error(&self, call: Node, receiver: Node, method: &str) -> bool {
        let argument = call.get().arguments().first().copied();
        match method {
            "emit" => argument.is_some_and(|name| is_string_literal(name) && name.txt() == "error"),
            "destroy" => argument.is_some_and(looks_like_error),
            "error" => identifier_name(receiver)
                .is_some_and(|name| self.stream_controllers().contains(name)),
            _ => false,
        }
    }

    fn stream_controllers(&self) -> &Set<&'static str> {
        self.stream_controllers
            .get_or_init(|| stream_controllers(self.tree))
    }

    /// Calls of the `reject` parameter in `new Promise((resolve, reject) => ...)`.
    fn used_reject_calls(&self, node: Node) -> Vec<Node> {
        let Some(executor) = executor(node) else {
            return Vec::new();
        };
        let reject = written_parameters(executor)
            .nth(1)
            .and_then(|parameter| identifier_name(parameter.name()?));
        let (Some(reject), Some(body)) = (reject, executor.body()) else {
            return Vec::new();
        };
        if !self
            .promises()
            .is_constructor(callee(node), self.tree.start(node))
        {
            return Vec::new();
        }
        let mut aliases = vec![reject];
        let mut changed = true;
        while changed {
            changed = false;
            each_written_node(body, &mut |child| {
                if let Some((name, value)) = named_value(child)
                    && referenced_name(value).is_some_and(|value| aliases.contains(&value))
                    && !aliases.contains(&name)
                {
                    aliases.push(name);
                    changed = true;
                }
            });
        }
        let mut calls = Vec::new();
        each_written_node(body, &mut |child| {
            if is_call_expression(child)
                && referenced_name(callee(child)).is_some_and(|name| aliases.contains(&name))
            {
                calls.push(child);
            }
        });
        calls
    }

    /// Whether the throw sits directly in the `try` callback of an object-form Result capture.
    fn is_captured_throw(&self, node: Node) -> bool {
        let Some(property) = node
            .ancestors()
            .find(|owner| is_function_like(*owner))
            .and_then(|function| function.parent())
            .filter(|parent| is_property_assignment(*parent))
        else {
            return false;
        };
        let is_try = property.name().is_some_and(|name| {
            (is_identifier(name) || is_string_literal_like(name)) && name.txt() == "try"
        });
        if !is_try {
            return false;
        }
        let mut argument = property.up();
        while is_parenthesized_expression(argument.up()) || is_jsdoc_cast(argument.up()) {
            argument = argument.up();
        }
        let call = argument.up();
        is_call_expression(call)
            && call.get().arguments().first() == Some(&argument)
            && self
                .captures
                .get_or_init(|| Captures::of(self.tree))
                .is_capture(call, self.tree.start(call))
    }
}

fn executor(node: Node) -> Option<Node> {
    node.get()
        .arguments()
        .first()
        .copied()
        .filter(|argument| is_function_value(*argument))
}

fn is_nullish(expression: Node) -> bool {
    let value = unwrap_expression(expression);
    match value.kind() {
        Kind::NullKeyword => true,
        Kind::Identifier => value.txt() == "undefined",
        Kind::VoidExpression => is_numeric_literal(value.inner()),
        _ => false,
    }
}

fn rejection_argument(call: Node) -> Option<Node> {
    let mut fixed = 0;
    for &argument in call.get().arguments() {
        if is_spread_element(argument) {
            if fixed <= 1 {
                return Some(argument);
            }
            continue;
        }
        if fixed == 1 && !is_nullish(argument) {
            return Some(argument);
        }
        fixed += 1;
    }
    None
}

fn looks_like_error(expression: Node) -> bool {
    if is_spread_element(expression) {
        return false;
    }
    let value = unwrap_expression(expression);
    is_new_expression(value)
        || identifier_name(value).is_some_and(|name| {
            ["cause", "e", "err", "error", "reason"]
                .iter()
                .any(|known| name.eq_ignore_ascii_case(known))
        })
}

fn is_controller_type(text: &str) -> bool {
    text.lines().any(|line| {
        line.find("Stream")
            .is_some_and(|start| line[start..].contains("Controller"))
    })
}

fn stream_controllers(tree: &Tree) -> Set<&'static str> {
    let mut controllers = Set::default();
    if !tree.text().contains("Stream") {
        return controllers;
    }
    let mut add = |parameter: Option<Node>| {
        let name = parameter.and_then(|parameter| identifier_name(parameter.name()?));
        controllers.extend(name);
    };
    for &node in &tree.nodes {
        if is_parameter(node) {
            let is_controller = node
                .written_type()
                .is_some_and(|written| is_controller_type(tree.source(written)));
            if is_controller {
                add(Some(node));
            }
            continue;
        }
        if !is_new_expression(node)
            || !matches!(
                tree.source(callee(node)),
                "ReadableStream" | "TransformStream"
            )
        {
            continue;
        }
        let Some(&source) = node.get().arguments().first() else {
            continue;
        };
        if is_function_value(source) {
            add(written_parameters(source).next());
            continue;
        }
        if !is_object_literal_expression(source) {
            continue;
        }
        for &member in source.get().properties() {
            if !is_method_declaration(member) {
                continue;
            }
            match member.name().and_then(static_name) {
                Some("start" | "pull" | "flush") => add(written_parameters(member).next()),
                Some("transform") => add(written_parameters(member).nth(1)),
                _ => {}
            }
        }
    }
    controllers
}

/// Names that hold the global Promise constructor or its `reject`.
#[derive(Default)]
struct Promises {
    constructors: Provenance,
    reject_functions: Provenance,
}

impl Promises {
    fn of(tree: &Tree) -> Self {
        let mut found = Self::default();
        if !tree.binding_counts().contains_key("Promise") {
            found.constructors.holds_unbound("Promise");
        }
        while found.follow_names(tree) {}
        found
    }

    fn follow_names(&mut self, tree: &Tree) -> bool {
        let mut changed = false;
        for &node in &tree.nodes {
            let Some((name, value)) = named_value(node) else {
                continue;
            };
            let at = tree.start(node);
            if self.is_constructor(value, at) {
                changed |= self.constructors.set(tree, name, at);
            }
            if let Some((receiver, "reject")) = member_access(value)
                && self.is_constructor(receiver, at)
            {
                changed |= self.reject_functions.set(tree, name, at);
            }
        }
        changed
    }

    fn is_constructor(&self, expression: Node, at: u32) -> bool {
        if let Some(name) = referenced_name(expression) {
            return self.constructors.holds(name, at);
        }
        is_global_member(expression, "Promise")
    }
}

fn is_global_member(expression: Node, member: &str) -> bool {
    member_access(expression).is_some_and(|(receiver, name)| {
        name == member && referenced_name(receiver) == Some("globalThis")
    })
}

/// Names that hold `Result`, the better-result module, or one of its capture functions.
#[derive(Default)]
struct Captures {
    functions: Provenance,
    modules: Provenance,
    results: Provenance,
}

impl Captures {
    fn of(tree: &Tree) -> Self {
        let mut found = Self::default();
        for import in tree.imports() {
            if import.module != "better-result" || import.is_type_only() {
                continue;
            }
            let at = tree.start(import.statement);
            if let Some(name) = import.namespace()
                && !tree.is_mutated(name)
            {
                found.modules.set(tree, name, at);
            }
            for name in import.value_names() {
                if name.imported == "Result" && !tree.is_mutated(name.local) {
                    found.results.set(tree, name.local, at);
                }
            }
        }
        while found.follow_names(tree) {}
        found
    }

    fn follow_names(&mut self, tree: &Tree) -> bool {
        let mut changed = false;
        for &node in &tree.nodes {
            let Some((name, value)) = named_value(node) else {
                continue;
            };
            if tree.is_mutated(name) {
                continue;
            }
            let at = tree.start(node);
            if self.is_result(value, at) {
                changed |= self.results.set(tree, name, at);
            }
            if self.is_capture_function(value, at) {
                changed |= self.functions.set(tree, name, at);
            }
        }
        changed
    }

    fn is_result(&self, expression: Node, at: u32) -> bool {
        if let Some(name) = referenced_name(expression) {
            return self.results.holds(name, at);
        }
        member_access(expression).is_some_and(|(receiver, member)| {
            member == "Result"
                && referenced_name(receiver).is_some_and(|name| self.modules.holds(name, at))
        })
    }

    fn is_capture_function(&self, expression: Node, at: u32) -> bool {
        member_access(expression).is_some_and(|(receiver, member)| {
            matches!(member, "try" | "tryPromise") && self.is_result(receiver, at)
        })
    }

    fn is_capture(&self, call: Node, at: u32) -> bool {
        match referenced_name(callee(call)) {
            Some(name) => self.functions.holds(name, at),
            None => self.is_capture_function(callee(call), at),
        }
    }
}
