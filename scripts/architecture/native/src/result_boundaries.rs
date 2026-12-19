//! Which functions receive the unknown value that a `better-result` capture produced.

use crate::calls::call_receiver;
use crate::cx::Cx;
use crate::identity::expression_name;
use crate::model::ExternalSymbolIdentity;
use crate::registry::{function_return_expressions, is_implemented_callable};
use crate::ts::*;
use crate::types::{BETTER_RESULT, is_unknown, signature_name};

pub fn node_is_within(node: Node, owner: Node) -> bool {
    std::iter::once(node)
        .chain(node.ancestors())
        .any(|current| current == owner)
}

fn conditional_branches(node: Node) -> Option<(Node, Node)> {
    if !is_conditional_expression(node) {
        return None;
    }
    let conditional = node.as_conditional_expression();
    Some((conditional.when_true, conditional.when_false))
}

fn logical_operands(node: Node) -> Option<(Node, Node)> {
    let chooses_an_operand = is_binary_expression(node)
        && matches!(
            operator(node),
            Kind::QuestionQuestionToken | Kind::BarBarToken | Kind::AmpersandAmpersandToken
        );
    chooses_an_operand.then(|| (left(node), right(node)))
}

fn has_literal_argument(access: Node) -> bool {
    let argument = element_argument(access);
    is_string_literal_like(argument) || is_numeric_literal(argument)
}

/// The receiver of `receiver.cause`.
fn cause_owner(expression: Node) -> Option<Node> {
    let reads_cause = is_property_access_expression(expression)
        && expression.name().is_some_and(|name| name.txt() == "cause");
    reads_cause.then(|| expression.inner())
}

/// Syntax that does more than select parts of values it already has.
fn has_effect(node: Node) -> bool {
    match node.kind() {
        Kind::ThrowStatement
        | Kind::AwaitExpression
        | Kind::YieldExpression
        | Kind::CallExpression
        | Kind::PostfixUnaryExpression => true,
        Kind::BinaryExpression => tsrs_ast::is_assignment_operator(operator(node)),
        Kind::PrefixUnaryExpression => matches!(
            node.as_prefix_unary_expression().operator,
            Kind::PlusPlusToken | Kind::MinusMinusToken
        ),
        _ => false,
    }
}

fn is_property_name(node: Node) -> bool {
    let parent = node.up();
    is_identifier(node)
        && (is_property_assignment(parent) || is_property_access_expression(parent))
        && parent.name() == Some(node)
}

impl Cx<'_> {
    pub fn external_call_matches(&mut self, call: Node, identity: &ExternalSymbolIdentity) -> bool {
        self.calls_package_member(call, &identity.package, &identity.export_name)
    }

    /// Whether the call resolves to a declaration with the last name of `export_name`.
    pub fn calls_package_member(&mut self, call: Node, package: &str, export_name: &str) -> bool {
        let signature = self.resolved_signature(call);
        self.signature_comes_from(signature, package)
            && signature_name(signature) == export_name.rsplit('.').next()
    }

    /// Whether the type is the canonical symbol's own type or a union or intersection with it.
    pub fn type_contains_exact_symbol(
        &mut self,
        node_type: Type,
        symbol: Symbol,
        seen: &mut Set<Type>,
    ) -> bool {
        if !seen.insert(node_type) {
            return false;
        }
        if let Some(own) = node_type.alias_symbol().or(node_type.symbol())
            && self.canonical_symbol(own) == symbol
        {
            return true;
        }
        node_type
            .parts()
            .iter()
            .any(|part| self.type_contains_exact_symbol(*part, symbol, seen))
    }

    /// The stable source of an identifier whose symbol this walk has not followed yet.
    fn unseen_symbol_source(&mut self, identifier: Node, seen: &mut Set<Symbol>) -> Option<Node> {
        let symbol = self.canonical_symbol_at(identifier)?;
        if !seen.insert(symbol) {
            return None;
        }
        self.stable_symbol_source(symbol, identifier)
    }

    /// Whether any part of the expression reads one of the symbols.
    pub fn expression_derives_from_symbols(
        &mut self,
        expression: Node,
        sources: &Set<Symbol>,
        seen: &mut Set<Symbol>,
    ) -> bool {
        let value = unwrap_expression(expression);
        if is_identifier(value) {
            let symbol = self.canonical_symbol_at(value);
            if symbol.is_some_and(|symbol| sources.contains(&symbol)) {
                return true;
            }
            if let Some(source) = self.unseen_symbol_source(value, seen)
                && self.expression_derives_from_symbols(source, sources, seen)
            {
                return true;
            }
        }
        any_child(value, |child| {
            is_expression(child)
                && self.expression_derives_from_symbols(child, sources, &mut seen.clone())
        })
    }

    /// Whether the expression can only be one of the symbols or a member of one.
    pub fn expression_derives_exclusively_from_symbols(
        &mut self,
        expression: Node,
        sources: &Set<Symbol>,
        seen: &mut Set<Symbol>,
    ) -> bool {
        let value = unwrap_expression(expression);
        if is_identifier(value) {
            return self.identifier_derives_exclusively_from_symbols(value, sources, seen);
        }
        if is_property_access_expression(value) {
            return self.expression_derives_exclusively_from_symbols(value.inner(), sources, seen);
        }
        if is_element_access_expression(value) {
            return has_literal_argument(value)
                && self.expression_derives_exclusively_from_symbols(value.inner(), sources, seen);
        }
        let Some((first, second)) = conditional_branches(value).or_else(|| logical_operands(value))
        else {
            return false;
        };
        self.expression_derives_exclusively_from_symbols(first, sources, &mut seen.clone())
            && self.expression_derives_exclusively_from_symbols(second, sources, &mut seen.clone())
    }

    fn identifier_derives_exclusively_from_symbols(
        &mut self,
        identifier: Node,
        sources: &Set<Symbol>,
        seen: &mut Set<Symbol>,
    ) -> bool {
        let Some(symbol) = self.value_symbol(identifier) else {
            return false;
        };
        let symbol = self.canonical_symbol(symbol);
        if sources.contains(&symbol) {
            return true;
        }
        if !seen.insert(symbol) {
            return false;
        }
        let Some(source) = self.stable_symbol_source(symbol, identifier) else {
            return false;
        };
        self.expression_derives_exclusively_from_symbols(source, sources, seen)
    }

    fn callable_projects_unknown_only_from_symbols(
        &mut self,
        callable: Node,
        sources: &Set<Symbol>,
    ) -> bool {
        let Some(body) = callable.body() else {
            return false;
        };
        if function_return_expressions(callable).is_empty() {
            return false;
        }
        let mut observed_source = false;
        self.projects_unknown_only_from_symbols(body, sources, &mut observed_source)
            && observed_source
    }

    fn projects_unknown_only_from_symbols(
        &mut self,
        node: Node,
        sources: &Set<Symbol>,
        observed_source: &mut bool,
    ) -> bool {
        if is_function_like(node) {
            return true;
        }
        if has_effect(node) {
            return false;
        }
        if !is_property_name(node) && is_expression(node) && is_unknown(self.type_at(node)) {
            if !self.expression_derives_exclusively_from_symbols(node, sources, &mut Set::default())
            {
                return false;
            }
            *observed_source = true;
        }
        !any_child(node, |child| {
            !self.projects_unknown_only_from_symbols(child, sources, observed_source)
        })
    }

    /// Whether a call passes unknown input only from the symbols to a function that only reads it.
    fn visible_immutable_projection_call_derives_from_symbols(
        &mut self,
        expression: Node,
        sources: &Set<Symbol>,
    ) -> bool {
        let value = unwrap_expression(expression);
        if !is_call_expression(value)
            || value
                .arguments()
                .iter()
                .any(|argument| is_spread_element(*argument))
        {
            return false;
        }
        let Some(callable) = self.immutable_callable_expression_declaration(value.inner()) else {
            return false;
        };
        let parameters = callable.parameters();
        let mut projected: Set<Symbol> = Set::default();
        for (index, &argument) in value.arguments().iter().enumerate() {
            if !self.expression_has_unknown_provenance(argument, &mut Set::default()) {
                continue;
            }
            if !self.expression_derives_exclusively_from_symbols(
                argument,
                sources,
                &mut Set::default(),
            ) {
                return false;
            }
            // Arguments beyond the last parameter belong to a rest parameter.
            let parameter = parameters.get(index).or(parameters.last());
            let Some(name) = parameter.and_then(|parameter| parameter.name()) else {
                return false;
            };
            let Some(symbol) = self.canonical_symbol_at(name) else {
                return false;
            };
            projected.insert(symbol);
        }
        !projected.is_empty()
            && self.callable_projects_unknown_only_from_symbols(callable, &projected)
    }

    /// The nearest `Result.try` around a node that maps what it catches.
    pub fn enclosing_result_try_capture(&mut self, node: Node) -> Option<Node> {
        std::iter::once(node)
            .chain(node.ancestors())
            .find(|current| is_call_expression(*current) && self.is_mapped_result_try(*current))
    }

    fn is_mapped_result_try(&mut self, call: Node) -> bool {
        let signature = self.resolved_signature(call);
        self.signature_comes_from(signature, BETTER_RESULT)
            && (signature_name(signature) == Some("try")
                || expression_name(call.inner()) == Some("try"))
            && self.is_direct_immutable_result_capture_call(call)
            && self.result_capture_catch_mapper(call).is_some()
    }

    /// The variable an expression initializes, directly or through calls that take it.
    pub fn variable_symbol_for_expression(&mut self, expression: Node) -> Option<Symbol> {
        let mut current = expression;
        let mut parent = current.parent()?;
        while is_parenthesized_expression(parent)
            || is_await_expression(parent)
            || (is_call_expression(parent) && parent.arguments().contains(&current))
        {
            current = parent;
            parent = current.parent()?;
        }
        if !is_variable_declaration(parent) || parent.initializer() != Some(current) {
            return None;
        }
        self.canonical_symbol_at(parent.name()?)
    }

    /// Whether the value comes from a capture that maps every failure it catches.
    pub fn intrinsic_result_capture_owns_unknown(&mut self, expression: Node) -> bool {
        self.derives_from_capture(expression, &mut Set::default(), &Set::default())
    }

    fn derives_from_capture(
        &mut self,
        expression: Node,
        symbols: &mut Set<Symbol>,
        callables: &Set<Node>,
    ) -> bool {
        let value = unwrap_expression(expression);
        if is_call_expression(value) {
            return self.call_derives_from_capture(value, symbols, callables);
        }
        if is_identifier(value) {
            let source = self.unseen_symbol_source(value, symbols);
            return source
                .is_some_and(|source| self.derives_from_capture(source, symbols, callables));
        }
        if is_property_access_expression(value) {
            return self.derives_from_capture(value.inner(), symbols, callables);
        }
        if is_element_access_expression(value) {
            return has_literal_argument(value)
                && self.derives_from_capture(value.inner(), symbols, callables);
        }
        let Some((first, second)) = conditional_branches(value).or_else(|| logical_operands(value))
        else {
            return false;
        };
        self.derives_from_capture(first, &mut symbols.clone(), callables)
            && self.derives_from_capture(second, &mut symbols.clone(), callables)
    }

    fn call_derives_from_capture(
        &mut self,
        call: Node,
        symbols: &Set<Symbol>,
        callables: &Set<Node>,
    ) -> bool {
        if self.capture_mapper(call).is_some() {
            return true;
        }
        let signature = self.resolved_signature(call);
        let matched = self.result_match_input_expression(call, signature);
        if matched
            .is_some_and(|input| self.derives_from_capture(input, &mut symbols.clone(), callables))
        {
            return true;
        }
        let called = self.callable_expression_declaration(call.inner(), &mut Set::default());
        if called.is_some_and(|called| self.callable_returns_capture(called, symbols, callables)) {
            return true;
        }
        if call_receiver(call).is_some_and(|receiver| {
            self.derives_from_capture(receiver, &mut symbols.clone(), callables)
        }) {
            return true;
        }
        let callee = unwrap_expression(call.inner());
        is_call_expression(callee)
            && self.derives_from_capture(callee, &mut symbols.clone(), callables)
    }

    /// Whether every value a function returns comes from a capture. A function that returns a
    /// `Result` keeps the failure inside it.
    fn callable_returns_capture(
        &mut self,
        called: Node,
        symbols: &Set<Symbol>,
        callables: &Set<Node>,
    ) -> bool {
        if called.body().is_none() || callables.contains(&called) {
            return false;
        }
        let signature = self.declared_signature(called);
        let contract = self.return_type(signature);
        if self.is_fallible_result_contract(contract) {
            return false;
        }
        let mut callables = callables.clone();
        callables.insert(called);
        let returned = function_return_expressions(called);
        !returned.is_empty()
            && returned
                .into_iter()
                .all(|result| self.derives_from_capture(result, &mut symbols.clone(), &callables))
    }

    /// Whether the value comes only from captured failures that an enclosing function receives.
    pub fn intrinsic_result_boundary_owns_unknown(&mut self, expression: Node) -> bool {
        let owners = std::iter::once(expression).chain(expression.ancestors());
        for owner in owners.filter(|owner| is_implemented_callable(*owner)) {
            let sources = self.captured_failure_symbols(owner);
            if sources.is_empty() {
                continue;
            }
            if self.expression_derives_exclusively_from_symbols(
                expression,
                &sources,
                &mut Set::default(),
            ) || self
                .visible_immutable_projection_call_derives_from_symbols(expression, &sources)
            {
                return true;
            }
        }
        false
    }

    fn captured_failure_symbols(&mut self, callable: Node) -> Set<Symbol> {
        let mut symbols = Set::default();
        for &parameter in callable.parameters() {
            if !self.parameter_receives_captured_failure(parameter) {
                continue;
            }
            let name = parameter.name();
            symbols.extend(name.and_then(|name| self.canonical_symbol_at(name)));
        }
        symbols
    }

    /// Variables in the adapter that hold the `cause` of a captured result.
    pub fn captured_cause_symbols(&mut self, adapter: Node, captured: &Set<Symbol>) -> Set<Symbol> {
        let mut causes = Set::default();
        each_node(adapter, &mut |node| {
            if !is_variable_declaration(node) {
                return;
            }
            let name = node.name().filter(|name| is_identifier(*name));
            let (Some(name), Some(initializer)) = (name, node.initializer()) else {
                return;
            };
            let Some(owner) = cause_owner(unwrap_expression(initializer)) else {
                return;
            };
            if self.expression_derives_from_symbols(owner, captured, &mut Set::default()) {
                causes.extend(self.canonical_symbol_at(name));
            }
        });
        causes
    }

    /// Whether the expression reads the `cause` of a captured result, or a member of that cause.
    pub fn expression_derives_from_captured_cause(
        &mut self,
        expression: Node,
        captured: &Set<Symbol>,
        seen: &mut Set<Symbol>,
    ) -> bool {
        let value = unwrap_expression(expression);
        if let Some(owner) = cause_owner(value)
            && self.expression_derives_from_symbols(owner, captured, &mut Set::default())
        {
            return true;
        }
        if is_identifier(value) {
            let source = self.unseen_symbol_source(value, seen);
            return source.is_some_and(|source| {
                self.expression_derives_from_captured_cause(source, captured, seen)
            });
        }
        if is_property_access_expression(value) {
            return self.expression_derives_from_captured_cause(value.inner(), captured, seen);
        }
        if is_element_access_expression(value) {
            return has_literal_argument(value)
                && self.expression_derives_from_captured_cause(value.inner(), captured, seen);
        }
        let Some((first, second)) = conditional_branches(value) else {
            return false;
        };
        self.expression_derives_from_captured_cause(first, captured, &mut seen.clone())
            && self.expression_derives_from_captured_cause(second, captured, &mut seen.clone())
    }

    pub fn symbols_assigned_within(&mut self, node: Node) -> Set<Symbol> {
        let mut symbols = Set::default();
        each_node(node, &mut |current| {
            if !is_assignment(current) {
                return;
            }
            let target = unwrap_expression(left(current));
            if is_identifier(target) {
                symbols.extend(self.canonical_symbol_at(target));
            }
        });
        symbols
    }

    /// The sources and every variable that only ever holds a value taken from them.
    pub fn symbols_derived_within(&mut self, node: Node, sources: Set<Symbol>) -> Set<Symbol> {
        let mut derived = sources;
        loop {
            let known = derived.len();
            each_node(node, &mut |current| {
                if let Some(symbol) = self.derived_variable(current, &derived) {
                    derived.insert(symbol);
                }
            });
            if derived.len() == known {
                return derived;
            }
        }
    }

    fn derived_variable(&mut self, node: Node, sources: &Set<Symbol>) -> Option<Symbol> {
        if !is_variable_declaration(node) {
            return None;
        }
        let name = node.name().filter(|name| is_identifier(*name))?;
        let initializer = node.initializer()?;
        if !self.expression_derives_exclusively_from_symbols(
            initializer,
            sources,
            &mut Set::default(),
        ) {
            return None;
        }
        let symbol = self.canonical_symbol_at(name)?;
        (!self.symbol_is_mutated(symbol, node.source_file())).then_some(symbol)
    }
}
