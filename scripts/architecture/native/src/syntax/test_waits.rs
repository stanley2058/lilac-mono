//! Finds tests that wait for a fixed time instead of for what they need.

use super::SyntaxFinding;
use super::tree::*;
use crate::ts::*;

/// What names of the file refer to.
struct Names {
    bun: Set<&'static str>,
    bun_sleep: Set<&'static str>,
    set_timeout: Set<&'static str>,
    timers: Set<&'static str>,
    promise_timeout: Set<&'static str>,
    promise_timers: Set<&'static str>,
    /// Results of `Promise.withResolvers`, and their `resolve` functions.
    resolvers: Set<&'static str>,
    resolve: Set<&'static str>,
    numbers: Map<&'static str, f64>,
    wrappers: Map<&'static str, Wrapper>,
}

/// A local function that waits for as long as one of its parameters says.
#[derive(Clone, Copy)]
struct Wrapper {
    parameter: usize,
    kind: &'static str,
}

pub fn check(tree: &Tree) -> Vec<SyntaxFinding> {
    let names = Names::of(tree);
    let mut findings = Vec::new();
    let mut reported = Set::default();
    for &node in &tree.nodes {
        let Some(wait) = names.fixed_wait(node) else {
            continue;
        };
        let Some(statement) = std::iter::once(node)
            .chain(node.ancestors())
            .find(|node| tsrs_ast::is_statement(*node))
        else {
            continue;
        };
        let is_justifiable = wait.milliseconds != 0.0;
        if is_justifiable && is_justified(tree, statement) {
            continue;
        }
        if !reported.insert(tree.start(statement)) {
            continue;
        }
        let advice = if is_justifiable {
            "add an immediately preceding // test-wait-justification: <specific reason> comment"
        } else {
            "zero-duration progression timers cannot be justified, await an observable completion signal instead"
        };
        let message = format!("{}; {advice}", wait.description);
        findings.push(tree.finding("lilac/no-fixed-test-wait", wait.kind, node, message));
    }
    findings
}

struct Wait {
    kind: &'static str,
    description: &'static str,
    milliseconds: f64,
}

fn is_justified(tree: &Tree, statement: Node) -> bool {
    let lines = tsrs_scanner::get_ecma_line_starts(tree.file.get());
    let start = tree.start(statement);
    let line = lines.partition_point(|line| *line <= start) - 1;
    if line == 0 {
        return false;
    }
    let previous = &tree.text()[lines[line - 1] as usize..lines[line] as usize];
    previous
        .trim()
        .strip_prefix("//")
        .and_then(|comment| {
            comment
                .trim_start()
                .strip_prefix("test-wait-justification:")
        })
        .is_some_and(|reason| !reason.trim().is_empty())
}

fn is_timers(module: &str) -> bool {
    matches!(module, "node:timers" | "timers")
}

fn is_promise_timers(module: &str) -> bool {
    matches!(module, "node:timers/promises" | "timers/promises")
}

fn required_module(expression: Node) -> Option<&'static str> {
    if !is_call_expression(expression) || identifier_name(callee(expression)) != Some("require") {
        return None;
    }
    match expression.get().arguments() {
        [module] if is_string_literal(*module) => Some(module.txt()),
        _ => None,
    }
}

/// `receiver.member` or `receiver["member"]` where the receiver is a plain name.
fn named_member(expression: Node) -> Option<(&'static str, &'static str)> {
    if !is_property_access_expression(expression) && !is_element_access_expression(expression) {
        return None;
    }
    let (receiver, member) = member_access(expression)?;
    Some((identifier_name(receiver)?, member))
}

fn makes_resolvers(expression: Node) -> bool {
    is_call_expression(expression)
        && named_member(callee(expression)) == Some(("Promise", "withResolvers"))
}

fn is_const(declaration: Node) -> bool {
    declaration
        .parent()
        .is_some_and(is_variable_declaration_list)
        && declaration.is_const_declared()
}

impl Names {
    fn of(tree: &Tree) -> Self {
        let mut names = Self {
            bun: Set::from_iter(["Bun"]),
            bun_sleep: Set::default(),
            set_timeout: Set::from_iter(["setTimeout"]),
            timers: Set::default(),
            promise_timeout: Set::default(),
            promise_timers: Set::default(),
            resolvers: Set::default(),
            resolve: Set::default(),
            numbers: Map::default(),
            wrappers: Map::default(),
        };
        for import in tree.imports() {
            if is_timers(import.module) {
                names.timers.extend(import.namespace());
                names.set_timeout.extend(imported_timeouts(&import));
            }
            if is_promise_timers(import.module) {
                names.promise_timers.extend(import.namespace());
                names.promise_timeout.extend(imported_timeouts(&import));
            }
        }
        let declarations: Vec<Node> = tree
            .nodes
            .iter()
            .copied()
            .filter(|node| is_variable_declaration(*node))
            .collect();
        let mut constants: Map<&str, usize> = Map::default();
        for &declaration in declarations.iter().filter(|node| is_const(**node)) {
            if let Some(name) = declaration.name().and_then(identifier_name) {
                *constants.entry(name).or_default() += 1;
            }
        }
        while names.follow_declarations(&declarations, &constants) {}
        for &node in &tree.nodes {
            let named = if is_function_declaration(node) {
                node.name().map(|name| (name.txt(), node))
            } else {
                named_value(node).filter(|(_, value)| is_function_value(*value))
            };
            if let Some((name, function)) = named
                && let Some(wrapper) = names.wrapper(function)
            {
                names.wrappers.insert(name, wrapper);
            }
        }
        names
    }

    fn size(&self) -> usize {
        let sets = [
            &self.bun,
            &self.bun_sleep,
            &self.set_timeout,
            &self.timers,
            &self.promise_timeout,
            &self.promise_timers,
            &self.resolvers,
            &self.resolve,
        ];
        sets.iter().map(|set| set.len()).sum::<usize>() + self.numbers.len()
    }

    fn follow_declarations(
        &mut self,
        declarations: &[Node],
        constants: &Map<&'static str, usize>,
    ) -> bool {
        let known = self.size();
        for &declaration in declarations {
            let (Some(target), Some(value)) = (declaration.name(), declaration.initializer())
            else {
                continue;
            };
            let Some(name) = identifier_name(target) else {
                self.destructure(target, value);
                continue;
            };
            self.name_value(name, value);
            if is_const(declaration)
                && constants.get(name) == Some(&1)
                && let Some(number) = self.number(value).filter(|number| number.is_finite())
            {
                self.numbers.insert(name, number);
            }
        }
        self.size() > known
    }

    fn name_value(&mut self, name: &'static str, value: Node) {
        if makes_resolvers(value) {
            self.resolvers.insert(name);
            return;
        }
        if let Some(module) = required_module(value) {
            if is_timers(module) {
                self.timers.insert(name);
            }
            if is_promise_timers(module) {
                self.promise_timers.insert(name);
            }
            return;
        }
        if let Some(source) = identifier_name(value) {
            let sets = [
                &mut self.bun,
                &mut self.bun_sleep,
                &mut self.set_timeout,
                &mut self.timers,
                &mut self.promise_timeout,
                &mut self.promise_timers,
                &mut self.resolvers,
                &mut self.resolve,
            ];
            for set in sets {
                if set.contains(source) {
                    set.insert(name);
                }
            }
            return;
        }
        if let Some((receiver, member)) = named_member(value) {
            self.name_member(name, receiver, member);
        }
    }

    fn name_member(&mut self, name: &'static str, receiver: &str, member: &str) {
        match member {
            "resolve" if self.resolvers.contains(receiver) => {
                self.resolve.insert(name);
            }
            "sleep" if self.bun.contains(receiver) => {
                self.bun_sleep.insert(name);
            }
            "setTimeout" => {
                if self.timers.contains(receiver) {
                    self.set_timeout.insert(name);
                }
                if self.promise_timers.contains(receiver) {
                    self.promise_timeout.insert(name);
                }
            }
            _ => {}
        }
    }

    fn destructure(&mut self, pattern: Node, value: Node) {
        if !is_object_binding_pattern(pattern) {
            return;
        }
        let module = required_module(value);
        for &element in pattern.get().elements() {
            let Some(local) = element.name() else {
                continue;
            };
            let member = element.property_name().unwrap_or(local);
            let (Some(name), Some(member)) = (identifier_name(local), static_name(member)) else {
                continue;
            };
            if let Some(receiver) = identifier_name(value) {
                self.name_member(name, receiver, member);
            }
            if member == "resolve" && makes_resolvers(value) {
                self.resolve.insert(name);
            }
            if member == "setTimeout" && module.is_some_and(is_timers) {
                self.set_timeout.insert(name);
            }
            if member == "setTimeout" && module.is_some_and(is_promise_timers) {
                self.promise_timeout.insert(name);
            }
        }
    }

    fn number(&self, expression: Node) -> Option<f64> {
        if let Some((operator, operand)) = unary_operand(expression) {
            let operand = self.number(operand)?;
            return match operator {
                Kind::PlusToken => Some(operand),
                Kind::MinusToken => Some(-operand),
                _ => None,
            };
        }
        if is_jsdoc_cast(expression) {
            return self.number(expression.inner());
        }
        match expression.kind() {
            Kind::Identifier => self.numbers.get(expression.txt()).copied(),
            Kind::ParenthesizedExpression => self.number(expression.inner()),
            Kind::NumericLiteral => expression.txt().parse().ok(),
            Kind::BinaryExpression => {
                let (left, right) = (
                    self.number(left(expression))?,
                    self.number(right(expression))?,
                );
                match operator(expression) {
                    Kind::PlusToken => Some(left + right),
                    Kind::MinusToken => Some(left - right),
                    Kind::AsteriskToken => Some(left * right),
                    Kind::SlashToken if right != 0.0 => Some(left / right),
                    _ => None,
                }
            }
            _ => None,
        }
    }

    /// A known time to wait.
    fn duration(&self, expression: Node) -> Option<f64> {
        self.number(expression)
            .filter(|number| number.is_finite() && *number >= 0.0)
    }

    fn fixed_wait(&self, node: Node) -> Option<Wait> {
        if is_new_expression(node) {
            let fixed = self.resolving_timeout(node, &mut |duration| self.duration(duration))?;
            let zero = self.resolving_timeout(node, &mut |duration| {
                self.duration(duration).filter(|wait| *wait == 0.0)
            });
            return Some(Wait {
                kind: "promise-timeout",
                description: "fixed setTimeout-backed Promise progression delay",
                milliseconds: zero.unwrap_or(fixed),
            });
        }
        if !is_call_expression(node) {
            return None;
        }
        let duration = |index: usize| {
            let argument = node.get().arguments().get(index)?;
            self.duration(*argument)
        };
        let promise_wait = |kind, description, index| {
            let milliseconds = duration(index).filter(|_| !guards_rejection(node))?;
            Some(Wait {
                kind,
                description,
                milliseconds,
            })
        };
        if self.is_bun_sleep(node) {
            return promise_wait("bun-sleep", "fixed Bun.sleep progression delay", 0);
        }
        if self.is_promise_timeout(node) {
            return promise_wait(
                "node-timer-promise",
                "fixed node:timers/promises progression delay",
                0,
            );
        }
        let wrapped = identifier_name(callee(node))
            .and_then(|name| self.wrappers.get(name))
            .and_then(|wrapper| {
                promise_wait(
                    wrapper.kind,
                    "fixed local sleep/wait wrapper progression delay",
                    wrapper.parameter,
                )
            });
        if wrapped.is_some() {
            return wrapped;
        }
        let callback = node.get().arguments().first()?;
        if !self.is_set_timeout(node) || !self.resolves(*callback) {
            return None;
        }
        Some(Wait {
            kind: "promise-timeout",
            description: "fixed setTimeout-backed Promise progression delay",
            milliseconds: duration(1)?,
        })
    }

    fn is_bun_sleep(&self, call: Node) -> bool {
        self.calls(call, &self.bun_sleep, &self.bun, "sleep")
    }

    fn is_promise_timeout(&self, call: Node) -> bool {
        self.calls(
            call,
            &self.promise_timeout,
            &self.promise_timers,
            "setTimeout",
        )
    }

    fn is_set_timeout(&self, call: Node) -> bool {
        self.calls(call, &self.set_timeout, &self.timers, "setTimeout")
            || matches!(
                named_member(callee(call)),
                Some(("globalThis" | "global", "setTimeout"))
            )
    }

    fn calls(
        &self,
        call: Node,
        functions: &Set<&'static str>,
        modules: &Set<&'static str>,
        member: &str,
    ) -> bool {
        if let Some(name) = identifier_name(callee(call)) {
            return functions.contains(name);
        }
        named_member(callee(call))
            .is_some_and(|(receiver, name)| name == member && modules.contains(receiver))
    }

    fn is_resolve(&self, expression: Node) -> bool {
        if let Some(name) = identifier_name(expression) {
            return self.resolve.contains(name);
        }
        named_member(expression).is_some_and(|(receiver, member)| {
            member == "resolve" && self.resolvers.contains(receiver)
        })
    }

    /// Whether a callback settles a promise from `Promise.withResolvers`.
    fn resolves(&self, callback: Node) -> bool {
        self.is_resolve(callback)
            || function_body(callback).is_some_and(|body| {
                any_written_node(body, &mut |node| {
                    is_call_expression(node) && self.is_resolve(callee(node))
                })
            })
    }

    /// What `read` makes of the time after which `new Promise(...)` resolves.
    fn resolving_timeout<T>(
        &self,
        node: Node,
        read: &mut dyn FnMut(Node) -> Option<T>,
    ) -> Option<T> {
        if identifier_name(callee(node)) != Some("Promise") {
            return None;
        }
        let executor = *node.get().arguments().first()?;
        let body = function_body(executor)?;
        let resolve = identifier_name(written_parameters(executor).next()?.name()?)?;
        let mut found = None;
        any_written_node(body, &mut |node| {
            if is_call_expression(node)
                && self.is_set_timeout(node)
                && let [callback, duration, ..] = node.get().arguments()
                && calls_name(*callback, resolve)
            {
                found = read(*duration);
            }
            found.is_some()
        });
        found
    }

    fn wrapper(&self, function: Node) -> Option<Wrapper> {
        let body = function.body()?;
        let parameters: Vec<Option<&str>> = written_parameters(function)
            .map(|parameter| identifier_name(parameter.name()?))
            .collect();
        let parameter = |duration: Node| {
            let duration = if is_parenthesized_expression(duration) {
                duration.inner()
            } else {
                duration
            };
            let duration = if is_jsdoc_cast(duration) {
                duration.inner()
            } else {
                duration
            };
            let name = identifier_name(duration)?;
            parameters.iter().position(|known| *known == Some(name))
        };
        self.wrapper_in(body, &parameter)
    }

    /// Functions below the body wait on their own.
    fn wrapper_in(&self, node: Node, parameter: &dyn Fn(Node) -> Option<usize>) -> Option<Wrapper> {
        let own = if is_new_expression(node) {
            self.resolving_timeout(node, &mut |duration| parameter(duration))
                .map(|parameter| (parameter, "promise-timeout"))
        } else if is_call_expression(node) {
            let kind = if self.is_bun_sleep(node) {
                Some("bun-sleep")
            } else if self.is_promise_timeout(node) {
                Some("node-timer-promise")
            } else {
                None
            };
            let duration = node.get().arguments().first().copied();
            kind.and_then(|kind| Some((parameter(duration?)?, kind)))
        } else {
            None
        };
        if let Some((parameter, kind)) = own {
            return Some(Wrapper { parameter, kind });
        }
        let mut found = None;
        each_child(node, |child| {
            let is_function = is_function_value(child)
                || is_function_declaration(child)
                || is_method_declaration(child);
            if found.is_none() && !is_function {
                found = self.wrapper_in(child, parameter);
            }
        });
        found
    }
}

fn imported_timeouts(import: &Import) -> impl Iterator<Item = &'static str> {
    import
        .names()
        .filter(|name| name.imported == "setTimeout")
        .map(|name| name.local)
}

fn function_body(node: Node) -> Option<Node> {
    is_function_value(node).then(|| node.body()).flatten()
}

fn calls_name(callback: Node, name: &str) -> bool {
    if let Some(callback) = identifier_name(callback) {
        return callback == name;
    }
    function_body(callback).is_some_and(|body| {
        any_written_node(body, &mut |node| {
            is_call_expression(node) && identifier_name(callee(node)) == Some(name)
        })
    })
}

/// Whether the wait only bounds other work: `sleep(100).then(() => reject(...))`.
fn guards_rejection(call: Node) -> bool {
    let access = call.up();
    if !is_property_access_expression(access)
        || access.inner() != call
        || called_name(access) != Some("then")
    {
        return false;
    }
    let then_call = access.up();
    is_call_expression(then_call)
        && callee(then_call) == access
        && then_call
            .get()
            .arguments()
            .first()
            .and_then(|callback| function_body(*callback))
            .is_some_and(only_rejects)
}

fn only_rejects(body: Node) -> bool {
    if !is_block(body) {
        return is_rejection(body);
    }
    let statements = body.get().statements();
    !statements.is_empty()
        && statements.iter().all(|statement| match statement.kind() {
            Kind::ThrowStatement => true,
            Kind::ExpressionStatement | Kind::ReturnStatement => {
                statement.expression().is_some_and(is_rejection)
            }
            _ => false,
        })
}

fn is_rejection(expression: Node) -> bool {
    is_call_expression(expression)
        && matches!(called_name(callee(expression)), Some("reject" | "abort"))
}
