//! Questions about open protocols of other packages and the closed unions that replace them.

use crate::cx::Cx;
use crate::ownership::declared_type_node;
use crate::registry::function_return_expressions;
use crate::ts::*;

/// The object, or the expression inside one pair of parentheses or one assertion.
fn unwrap_once(expression: Node) -> Node {
    match expression.kind() {
        Kind::ParenthesizedExpression
        | Kind::AsExpression
        | Kind::SatisfiesExpression
        | Kind::TypeAssertionExpression => expression.inner(),
        _ => expression,
    }
}

/// The text of a string literal that an object literal gives a property.
fn literal_property(object: Node, name: &str) -> Option<&'static str> {
    let property = object.properties().iter().find(|property| {
        is_property_assignment(**property)
            && property.name().is_some_and(|key| {
                (is_identifier(key) || is_string_literal(key)) && key.txt() == name
            })
    })?;
    let initializer = property.initializer()?;
    is_string_literal_like(initializer).then(|| initializer.txt())
}

impl Cx<'_> {
    fn symbol_is_external_protocol(
        &mut self,
        symbol: Symbol,
        package_name: &str,
        export_name: &str,
    ) -> bool {
        let canonical = self.canonical_symbol(symbol);
        canonical.get().name() == export_name
            && self.symbol_comes_from_package(Some(canonical), package_name)
    }

    /// Whether a type node names the protocol itself or an alias that only renames it.
    pub fn type_node_is_exact_external_protocol(
        &mut self,
        node: Node,
        package_name: &str,
        export_name: &str,
        seen_symbols: &mut Set<Symbol>,
    ) -> bool {
        if is_parenthesized_type_node(node) {
            return node.written_type().is_some_and(|inner| {
                self.type_node_is_exact_external_protocol(
                    inner,
                    package_name,
                    export_name,
                    seen_symbols,
                )
            });
        }
        if !is_type_reference_node(node) {
            return false;
        }
        let Some(symbol) = self.canonical_symbol_at(node.as_type_reference_node().type_name())
        else {
            return false;
        };
        if self.symbol_is_external_protocol(symbol, package_name, export_name) {
            return true;
        }
        if !node.type_arguments().is_empty() || !seen_symbols.insert(symbol) {
            return false;
        }
        let declarations = symbol.declarations().iter().copied();
        let aliases: Vec<Node> = declarations
            .filter(|node| is_type_alias_declaration(*node))
            .collect();
        !aliases.is_empty()
            && aliases.into_iter().all(|alias| {
                self.is_project_declaration(alias)
                    && alias.written_type().is_some_and(|aliased| {
                        self.type_node_is_exact_external_protocol(
                            aliased,
                            package_name,
                            export_name,
                            seen_symbols,
                        )
                    })
            })
    }

    /// Whether an expression is, or is read from, a value of the protocol type.
    pub fn expression_is_exact_external_protocol(
        &mut self,
        expression: Node,
        package_name: &str,
        export_name: &str,
        seen_symbols: &mut Set<Symbol>,
    ) -> bool {
        let value = unwrap_expression(expression);
        let value_type = self.type_at(value);
        if self.type_is_package_type(value_type, package_name, &[export_name]) {
            return true;
        }
        if is_property_access_expression(value) || is_element_access_expression(value) {
            return self.expression_is_exact_external_protocol(
                value.inner(),
                package_name,
                export_name,
                seen_symbols,
            );
        }
        if !is_identifier(value) {
            return false;
        }
        let Some(symbol) = self.canonical_symbol_at(value) else {
            return false;
        };
        if !seen_symbols.insert(symbol) {
            return false;
        }
        symbol.declarations().iter().any(|&declaration| {
            if let Some(type_node) = declared_type_node(declaration)
                && self.type_node_is_exact_external_protocol(
                    type_node,
                    package_name,
                    export_name,
                    &mut Set::default(),
                )
            {
                return true;
            }
            let source = match declaration.kind() {
                Kind::VariableDeclaration => declaration.initializer(),
                Kind::BindingElement if is_binding_element(declaration) => {
                    self.binding_element_source(declaration)
                }
                _ => None,
            };
            source.is_some_and(|source| {
                self.expression_is_exact_external_protocol(
                    source,
                    package_name,
                    export_name,
                    seen_symbols,
                )
            })
        })
    }

    /// The string literal a type declares for its discriminant.
    pub fn discriminant_value(
        &mut self,
        node_type: Type,
        discriminant: &str,
        location: Node,
    ) -> Option<String> {
        let property = self.property(node_type, discriminant)?;
        let property_type = self.type_of_symbol_at(property, location);
        if !property_type.has(TypeFlags::StringLiteral) {
            return None;
        }
        property_type.literal_text()
    }

    pub fn is_closed_local_discriminated_union(
        &mut self,
        node_type: Type,
        discriminant: &str,
        location: Node,
    ) -> bool {
        let members = node_type.parts();
        if !node_type.has(TypeFlags::Union) || members.len() < 2 {
            return false;
        }
        if !self.type_is_project_owned(node_type, &mut Set::default())
            && !self.names_local_discriminants(node_type, discriminant)
        {
            return false;
        }
        let mut values: Set<String> = Set::default();
        members.iter().all(|member| {
            self.discriminant_value(*member, discriminant, location)
                .is_some_and(|value| values.insert(value))
        })
    }

    /// Whether this repository declares both the alias of a union and the discriminant of every
    /// member.
    fn names_local_discriminants(&mut self, union: Type, discriminant: &str) -> bool {
        let has_local_alias = union
            .alias_symbol()
            .is_some_and(|alias| self.are_project_declarations(alias.declarations()));
        has_local_alias
            && union.parts().iter().all(|member| {
                self.property(*member, discriminant)
                    .is_some_and(|property| self.are_project_declarations(property.declarations()))
            })
    }

    fn expression_has_fallback(
        &mut self,
        expression: Node,
        discriminant: &str,
        fallback: &str,
        seen_symbols: &mut Set<Symbol>,
    ) -> bool {
        let value = unwrap_once(expression);
        if is_object_literal_expression(value)
            && let Some(text) = literal_property(value, discriminant)
        {
            return text == fallback;
        }
        let value_type = self.type_at(value);
        if self
            .discriminant_value(value_type, discriminant, value)
            .is_some_and(|text| text == fallback)
        {
            return true;
        }
        if !is_identifier(value) {
            return false;
        }
        let Some(symbol) = self.symbol_at(value) else {
            return false;
        };
        if !seen_symbols.insert(symbol) {
            return false;
        }
        let initializer = symbol
            .declarations()
            .iter()
            .filter(|declaration| is_variable_declaration(**declaration))
            .find_map(|declaration| declaration.initializer());
        initializer.is_some_and(|initializer| {
            self.expression_has_fallback(initializer, discriminant, fallback, seen_symbols)
        })
    }

    /// Whether a function returns the fallback variant of its closed union somewhere.
    pub fn function_returns_fallback(
        &mut self,
        node: Node,
        discriminant: &str,
        fallback: &str,
    ) -> bool {
        function_return_expressions(node)
            .into_iter()
            .any(|returned| {
                self.expression_has_fallback(returned, discriminant, fallback, &mut Set::default())
            })
    }
}
