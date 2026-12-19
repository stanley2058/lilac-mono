//! `Result.match` calls, their handlers, and the object literals the handlers come from.

use crate::calls::{call_receiver, handler_return_expressions};
use crate::captures::implemented_declarations;
use crate::cx::Cx;
use crate::symbols::selected_property;
use crate::ts::*;
use crate::types::{BETTER_RESULT, signature_name};

/// Declarations that can give another name to a value.
pub const ALIAS_DECLARATIONS: [Kind; 3] = [
    Kind::VariableDeclaration,
    Kind::Parameter,
    Kind::BindingElement,
];

impl Cx<'_> {
    /// The text of a string or number that an expression spells out or that its type fixes.
    pub fn literal_property_name(&mut self, expression: Option<Node>) -> Option<String> {
        let value = unwrap_expression(expression?);
        if is_string_literal_like(value) || is_numeric_literal(value) {
            return Some(value.txt().to_owned());
        }
        self.type_at(value).literal_text()
    }

    fn property_is_named(&mut self, property: Node, expected: &str) -> bool {
        let Some(name) = property.name() else {
            return false;
        };
        if is_computed_property_name(name) {
            let text = self.literal_property_name(Some(name.inner()));
            return text.as_deref() == Some(expected);
        }
        !is_private_identifier(name) && name.txt() == expected
    }

    /// Declarations of a symbol that `better-result` itself does not make.
    pub fn local_declarations(&mut self, symbol: Symbol) -> Vec<Node> {
        let declarations = symbol.declarations().iter().copied();
        declarations
            .filter(|node| self.declaration_package_name(Some(*node)) != Some(BETTER_RESULT))
            .collect()
    }

    fn references_static_match(
        &mut self,
        expression: Node,
        seen_symbols: &mut Set<Symbol>,
    ) -> bool {
        let value = unwrap_expression(expression);
        if let Some(symbol) = self.canonical_symbol_at(value) {
            if !seen_symbols.insert(symbol) {
                return false;
            }
            let declarations = self.local_declarations(symbol);
            if !declarations.is_empty() {
                return implemented_declarations(&declarations, &ALIAS_DECLARATIONS).any(
                    |declaration| {
                        let source = if is_binding_element(declaration) {
                            self.binding_element_source(declaration)
                        } else {
                            declaration.initializer()
                        };
                        source.is_some_and(|source| {
                            self.references_static_match(source, &mut seen_symbols.clone())
                        })
                    },
                );
            }
        }
        let value_type = self.type_at(value);
        let signatures = self.call_signatures(value_type);
        signatures.iter().any(|&signature| {
            self.signature_comes_from(signature, BETTER_RESULT)
                && signature_name(signature) == Some("match")
                && is_static_signature(signature)
        })
    }

    pub fn result_match_handlers_argument(
        &mut self,
        call: Node,
        signature: Signature,
    ) -> Option<Node> {
        if !self.signature_comes_from(signature, BETTER_RESULT)
            || signature_name(signature) != Some("match")
        {
            return None;
        }
        let arguments = call.arguments();
        if let Some(selected) = selected_property(call.inner())
            && selected.name == "match"
        {
            let receiver = self.type_at(selected.receiver);
            if self.is_direct_result_type(receiver) {
                return arguments.first().copied();
            }
        }
        if is_static_signature(signature)
            && self.references_static_match(call.inner(), &mut Set::default())
        {
            return arguments.get(1).or(arguments.first()).copied();
        }
        None
    }

    pub fn result_match_input_expression(
        &mut self,
        call: Node,
        signature: Signature,
    ) -> Option<Node> {
        let handlers = self.result_match_handlers_argument(call, signature)?;
        let first = call.arguments().first().copied()?;
        if handlers == first {
            return call_receiver(call);
        }
        (!is_spread_element(first)).then_some(first)
    }

    fn function_like_from_expression(
        &mut self,
        expression: Node,
        seen_symbols: &mut Set<Symbol>,
    ) -> Option<Node> {
        let value = unwrap_expression(expression);
        if is_function_value(value) {
            return Some(value);
        }
        if !is_identifier(value) {
            return None;
        }
        let symbol = self.canonical_symbol_at(value)?;
        if !seen_symbols.insert(symbol) {
            return None;
        }
        for &declaration in symbol.declarations() {
            if (is_function_declaration(declaration) || is_method_declaration(declaration))
                && declaration.body().is_some()
            {
                return Some(declaration);
            }
            if (is_variable_declaration(declaration) || is_property_assignment(declaration))
                && let Some(initializer) = declaration.initializer()
                && let Some(function) =
                    self.function_like_from_expression(initializer, &mut seen_symbols.clone())
            {
                return Some(function);
            }
        }
        None
    }

    /// The function that handles one branch, where `expression` holds the handlers.
    pub fn result_match_handler(
        &mut self,
        expression: Node,
        branch: &'static str,
        seen_symbols: &mut Set<Symbol>,
    ) -> Option<Node> {
        let value = unwrap_expression(expression);
        if is_identifier(value) {
            let symbol = self.symbol_at(value)?;
            if !seen_symbols.insert(self.canonical_symbol(symbol)) {
                return None;
            }
            let source = self.latest_symbol_source(symbol, value)?;
            return self.result_match_handler(source, branch, seen_symbols);
        }
        if !is_object_literal_expression(value) {
            return None;
        }
        for &property in value.properties().iter().rev() {
            if is_spread_assignment(property) {
                let handler =
                    self.result_match_handler(property.inner(), branch, &mut seen_symbols.clone());
                if handler.is_some() {
                    return handler;
                }
                continue;
            }
            if !self.property_is_named(property, branch) {
                continue;
            }
            if is_method_declaration(property) && property.body().is_some() {
                return Some(property);
            }
            if let Some(value) = property_value(property) {
                return self.function_like_from_expression(value, &mut Set::default());
            }
        }
        None
    }

    pub fn object_property_expression(
        &mut self,
        object: Node,
        name: &str,
        seen_symbols: &mut Set<Symbol>,
    ) -> Option<Node> {
        for &property in object.properties().iter().rev() {
            if !is_spread_assignment(property) {
                if self.property_is_named(property, name) {
                    return property_value(property);
                }
                continue;
            }
            let spread = self.returned_object_literal(property.inner(), &mut seen_symbols.clone());
            let expression = spread.and_then(|spread| {
                self.object_property_expression(spread, name, &mut seen_symbols.clone())
            });
            if expression.is_some() {
                return expression;
            }
        }
        None
    }

    pub fn returned_object_literal(
        &mut self,
        expression: Node,
        seen_symbols: &mut Set<Symbol>,
    ) -> Option<Node> {
        let value = unwrap_expression(expression);
        if is_object_literal_expression(value) {
            return Some(value);
        }
        if !is_identifier(value) {
            return None;
        }
        let symbol = self.symbol_at(value)?;
        if !seen_symbols.insert(self.canonical_symbol(symbol)) {
            return None;
        }
        let source = self.latest_symbol_source(symbol, value)?;
        self.returned_object_literal(source, seen_symbols)
    }

    fn branch_handlers(&mut self, handlers: Node) -> Option<(Node, Node)> {
        let ok = self.result_match_handler(handlers, "ok", &mut Set::default())?;
        let err = self.result_match_handler(handlers, "err", &mut Set::default())?;
        Some((ok, err))
    }

    fn handler_reconstructs_branch_envelope(
        &mut self,
        handler: Node,
        status: &str,
        payload: &str,
    ) -> bool {
        handler_return_expressions(handler)
            .into_iter()
            .any(|expression| {
                let Some(object) = self.returned_object_literal(expression, &mut Set::default())
                else {
                    return false;
                };
                let written =
                    self.object_property_expression(object, "status", &mut Set::default());
                self.literal_property_name(written).as_deref() == Some(status)
                    && self
                        .object_property_expression(object, payload, &mut Set::default())
                        .is_some()
            })
    }

    /// Whether both handlers rebuild the object that a `Result` already is.
    pub fn reconstructs_result_branch_envelopes(&mut self, handlers: Node) -> bool {
        self.branch_handlers(handlers).is_some_and(|(ok, err)| {
            self.handler_reconstructs_branch_envelope(ok, "ok", "value")
                && self.handler_reconstructs_branch_envelope(err, "error", "error")
        })
    }

    fn handler_returns_continuation(&mut self, handler: Node) -> bool {
        let returned = handler_return_expressions(handler);
        !returned.is_empty()
            && returned.into_iter().all(|expression| {
                let returned_type = self.type_at(unwrap_expression(expression));
                !self.call_signatures(returned_type).is_empty()
            })
    }

    /// Whether both handlers return functions, so the match only picks what runs next.
    pub fn selects_result_continuation(&mut self, handlers: Node) -> bool {
        self.branch_handlers(handlers).is_some_and(|(ok, err)| {
            self.handler_returns_continuation(ok) && self.handler_returns_continuation(err)
        })
    }

    /// The handlers of a match that selects a continuation.
    fn result_continuation_match(&mut self, call: Node) -> Option<Node> {
        let signature = self.resolved_signature(call);
        let handlers = self.result_match_handlers_argument(call, signature)?;
        self.selects_result_continuation(handlers)
            .then_some(handlers)
    }

    /// The first match that consumes `handlers`, either inline or through a named binding.
    fn handler_object_consumer(&mut self, handlers: Node) -> Option<Node> {
        let parent = handlers.up();
        if is_call_expression(parent) {
            return (self.result_continuation_match(parent) == Some(handlers)).then_some(parent);
        }
        if !is_variable_declaration(parent) {
            return None;
        }
        let name = parent.name().filter(|name| is_identifier(*name))?;
        let target = self.canonical_symbol_at(name)?;
        let calls = &self.source_index(handlers.source_file()).calls;
        calls.iter().copied().find(|call| {
            self.result_continuation_match(*call)
                .map(unwrap_expression)
                .filter(|argument| is_identifier(*argument))
                .and_then(|argument| self.canonical_symbol_at(argument))
                == Some(target)
        })
    }

    pub fn enclosing_result_continuation_match(&mut self, node: Node) -> Option<Node> {
        let mut child = node;
        for current in node.ancestors() {
            if is_call_expression(current) && self.result_continuation_match(current) == Some(child)
            {
                return Some(current);
            }
            if is_object_literal_expression(current) && current.properties().contains(&child) {
                let consumer = self.handler_object_consumer(current);
                if consumer.is_some() {
                    return consumer;
                }
            }
            child = current;
        }
        None
    }

    pub fn analyze_repeated_result_matches(&mut self, source_file: SourceFile) {
        let mut matched: Set<Symbol> = Set::default();
        for &call in &self.source_index(source_file).calls {
            let Some(input) = self.matched_result_name(call) else {
                continue;
            };
            let Some(symbol) = self.canonical_symbol_at(input) else {
                continue;
            };
            if matched.insert(symbol) {
                continue;
            }
            self.report(
                "architecture/no-repeated-result-match",
                call,
                format!("better-result {} is matched more than once.", input.txt()),
                "Settle the Result once with Result.gen, or with an `if (result.isErr())` guard on the immutable local followed by `result.value`.",
            );
        }
    }

    /// The identifier whose `Result` a match settles.
    fn matched_result_name(&mut self, call: Node) -> Option<Node> {
        let signature = self.resolved_signature(call);
        let input = self.result_match_input_expression(call, signature)?;
        let value = unwrap_expression(input);
        if !is_identifier(value) {
            return None;
        }
        let value_type = self.type_at(value);
        self.is_direct_result_type(value_type).then_some(value)
    }
}

fn is_static_signature(signature: Signature) -> bool {
    signature
        .declaration()
        .is_some_and(is_call_signature_declaration)
}

/// What a property holds when its value is an expression.
fn property_value(property: Node) -> Option<Node> {
    if is_property_assignment(property) {
        return property.initializer();
    }
    is_shorthand_property_assignment(property)
        .then(|| property.name())
        .flatten()
}
