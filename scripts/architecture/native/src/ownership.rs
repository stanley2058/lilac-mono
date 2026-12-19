//! Which closed literal unions a package of this repository owns.

use crate::cx::Cx;
use crate::registry::function_return_expressions;
use crate::ts::*;

/// The members of a closed literal union, as unique `(key, display)` pairs in type order.
pub struct LiteralDomain {
    pub keys: Vec<(String, String)>,
}

impl LiteralDomain {
    /// How the members without a key in `handled` are displayed.
    pub fn missing(&self, handled: &Set<String>) -> Vec<&str> {
        self.keys
            .iter()
            .filter(|(key, _)| !handled.contains(key))
            .map(|(_, display)| display.as_str())
            .collect()
    }
}

/// The member nodes of a union or intersection type node.
pub fn combined_type_nodes(node: Node) -> Option<&'static [Node]> {
    match node.kind() {
        Kind::UnionType => Some(node.as_union_type_node().types().nodes()),
        Kind::IntersectionType => Some(node.as_intersection_type_node().types().nodes()),
        _ => None,
    }
}

/// The type a parameter, variable, or property is annotated with.
pub fn declared_type_node(node: Node) -> Option<Node> {
    let annotates = matches!(
        node.kind(),
        Kind::Parameter
            | Kind::VariableDeclaration
            | Kind::PropertyDeclaration
            | Kind::PropertySignature
    );
    if annotates { node.written_type() } else { None }
}

fn property_source(object: Node, property_name: &str) -> Option<Node> {
    let property = object.properties().iter().copied().find(|property| {
        (is_property_assignment(*property) || is_shorthand_property_assignment(*property))
            && property.name().is_some_and(|name| {
                (is_identifier(name) || is_string_literal_like(name)) && name.txt() == property_name
            })
    })?;
    if is_property_assignment(property) {
        property.initializer()
    } else {
        property.name()
    }
}

/// What led to an expression, so that following values and calls ends.
#[derive(Clone, Default)]
struct Followed {
    symbols: Set<Symbol>,
    callables: Set<Node>,
}

impl Cx<'_> {
    pub fn is_project_declaration(&mut self, declaration: Node) -> bool {
        let file = declaration.source_file();
        if file.get().is_declaration_file() {
            return false;
        }
        let path = self.canonical_path(file.get().file_name());
        self.package_roots.iter().any(|package| {
            path.strip_prefix(self.canonical_path(&package.root))
                .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
        })
    }

    /// Whether there are declarations and every one belongs to a package of this repository.
    pub fn are_project_declarations(&mut self, declarations: &[Node]) -> bool {
        !declarations.is_empty()
            && declarations
                .iter()
                .all(|declaration| self.is_project_declaration(*declaration))
    }

    pub fn type_node_is_project_owned(
        &mut self,
        node: Node,
        seen_symbols: &mut Set<Symbol>,
    ) -> bool {
        if is_literal_type_node(node) || is_type_literal_node(node) {
            return true;
        }
        if is_parenthesized_type_node(node) {
            return node
                .written_type()
                .is_some_and(|inner| self.type_node_is_project_owned(inner, seen_symbols));
        }
        if let Some(members) = combined_type_nodes(node) {
            return members
                .iter()
                .all(|member| self.type_node_is_project_owned(*member, seen_symbols));
        }
        if !is_type_reference_node(node) {
            return false;
        }
        let Some(symbol) = self.canonical_symbol_at(node.as_type_reference_node().type_name())
        else {
            return false;
        };
        if !seen_symbols.insert(symbol) {
            return true;
        }
        let declarations = symbol.declarations();
        self.are_project_declarations(declarations)
            && declarations.iter().all(|declaration| {
                let source = match declaration.kind() {
                    Kind::TypeAliasDeclaration => declaration.written_type(),
                    Kind::TypeParameter => declaration.as_type_parameter_declaration().constraint(),
                    _ => return true,
                };
                source.is_some_and(|source| self.type_node_is_project_owned(source, seen_symbols))
            })
    }

    pub fn type_is_project_owned(&mut self, node_type: Type, seen_types: &mut Set<Type>) -> bool {
        if !seen_types.insert(node_type) {
            return true;
        }
        let declarations = node_type
            .symbol()
            .map_or(&[][..], |symbol| symbol.declarations());
        if node_type.has(TypeFlags::TypeParameter) {
            return declarations
                .iter()
                .any(|declaration| self.has_owned_constraint(*declaration))
                || self
                    .base_constraint(node_type)
                    .is_some_and(|constraint| self.type_is_project_owned(constraint, seen_types));
        }
        if let Some(alias) = node_type.alias_symbol() {
            return self.alias_is_project_owned(alias);
        }
        if node_type.is_union_or_intersection() {
            return node_type
                .parts()
                .iter()
                .all(|member| self.type_is_project_owned(*member, seen_types));
        }
        self.are_project_declarations(declarations)
    }

    fn has_owned_constraint(&mut self, declaration: Node) -> bool {
        if !is_type_parameter_declaration(declaration) {
            return false;
        }
        let Some(constraint) = declaration.as_type_parameter_declaration().constraint() else {
            return false;
        };
        self.is_project_declaration(declaration)
            && self.type_node_is_project_owned(constraint, &mut Set::default())
    }

    fn alias_is_project_owned(&mut self, alias: Symbol) -> bool {
        let declarations = alias.declarations();
        self.are_project_declarations(declarations)
            && declarations.iter().all(|declaration| {
                if !is_type_alias_declaration(*declaration) {
                    return true;
                }
                let mut seen_symbols = Set::from_iter([alias]);
                declaration
                    .written_type()
                    .is_some_and(|node| self.type_node_is_project_owned(node, &mut seen_symbols))
            })
    }

    /// The key and display of a literal type.
    pub fn literal_key(&mut self, node_type: Type) -> Option<(String, String)> {
        if node_type.has(TypeFlags::StringLiteral) {
            let value = node_type.literal_text()?;
            let display = serde_json::Value::from(value.as_str()).to_string();
            return Some((format!("string:{value}"), display));
        }
        if node_type.has(TypeFlags::NumberLiteral) {
            let value = node_type.literal_text()?;
            return Some((format!("number:{value}"), value));
        }
        if node_type.has(TypeFlags::EnumLiteral) {
            let value = self.type_text(node_type);
            return Some((format!("enum:{value}"), value));
        }
        None
    }

    /// The closed union a type stands for, when a package of this repository owns it.
    pub fn literal_domain(
        &mut self,
        node_type: Type,
        ownership_type: Type,
        ownership_confirmed: bool,
    ) -> Option<LiteralDomain> {
        let mut resolved = node_type;
        if resolved.has(TypeFlags::TypeParameter) {
            resolved = self.base_constraint(resolved)?;
        }
        if !resolved.has(TypeFlags::Union)
            || resolved.parts().len() < 2
            || (!ownership_confirmed
                && !self.type_is_project_owned(ownership_type, &mut Set::default()))
        {
            return None;
        }
        let mut known: Set<String> = Set::default();
        let mut keys: Vec<(String, String)> = Vec::new();
        for &member in resolved.parts() {
            let (key, display) = self.literal_key(member)?;
            if known.insert(key.clone()) {
                keys.push((key, display));
            }
        }
        (keys.len() >= 2).then_some(LiteralDomain { keys })
    }

    /// The closed union an expression evaluates to.
    pub fn expression_domain(&mut self, expression: Node) -> Option<LiteralDomain> {
        let node_type = self.type_at(expression);
        let owned = self.expression_type_is_project_owned(expression);
        self.literal_domain(node_type, node_type, owned)
    }

    pub fn expression_type_is_project_owned(&mut self, expression: Node) -> bool {
        let node_type = self.type_at(expression);
        if self.type_is_project_owned(node_type, &mut Set::default()) {
            return true;
        }
        if is_call_expression(expression) {
            return self.expression_infers_literal_union(expression, &Followed::default());
        }
        if is_property_access_expression(expression) {
            let Some(name) = expression.name() else {
                return false;
            };
            let property = self.symbol_at(name);
            return self.property_is_project_owned(property, expression.inner(), name.txt());
        }
        if is_element_access_expression(expression) {
            let argument = element_argument(expression);
            if !is_string_literal_like(argument) {
                return false;
            }
            let receiver = self.type_at(expression.inner());
            let property = self.property(receiver, argument.txt());
            return self.property_is_project_owned(property, expression.inner(), argument.txt());
        }
        if !is_identifier(expression) {
            return false;
        }
        let Some(symbol) = self.symbol_at(expression) else {
            return false;
        };
        symbol.declarations().iter().any(|declaration| {
            self.is_owned_annotation(*declaration) || self.infers_owned_variable(*declaration)
        })
    }

    fn is_owned_annotation(&mut self, declaration: Node) -> bool {
        declared_type_node(declaration).is_some_and(|type_node| {
            self.is_project_declaration(declaration)
                && self.type_node_is_project_owned(type_node, &mut Set::default())
        })
    }

    fn infers_owned_variable(&mut self, declaration: Node) -> bool {
        if !is_variable_declaration(declaration) {
            return false;
        }
        declaration.initializer().is_some_and(|initializer| {
            self.is_project_declaration(declaration)
                && self.expression_infers_literal_union(initializer, &Followed::default())
        })
    }

    fn property_is_project_owned(
        &mut self,
        property: Option<Symbol>,
        receiver: Node,
        name: &str,
    ) -> bool {
        let declarations = property.map_or(&[][..], |property| property.declarations());
        let declared_owned = !declarations.is_empty()
            && declarations
                .iter()
                .all(|declaration| self.is_owned_annotation(*declaration));
        declared_owned
            || self.expression_infers_object_discriminant(receiver, name, &Followed::default())
    }

    fn expression_infers_literal_union(&mut self, expression: Node, followed: &Followed) -> bool {
        let value = unwrap_expression(expression);
        if is_string_literal_like(value) || is_numeric_literal(value) {
            return true;
        }
        if is_conditional_expression(value) {
            let conditional = value.as_conditional_expression();
            return self.expression_infers_literal_union(conditional.when_true(), followed)
                && self.expression_infers_literal_union(conditional.when_false(), followed);
        }
        if is_call_expression(value) {
            return self.every_return(value, followed, |cx, source, followed| {
                cx.expression_infers_literal_union(source, followed)
            });
        }
        if !is_identifier(value) {
            return false;
        }
        let symbol = self.value_symbol(value);
        self.any_initializer(symbol, followed, |cx, source, followed| {
            cx.expression_infers_literal_union(source, followed)
        })
    }

    fn expression_infers_object_discriminant(
        &mut self,
        expression: Node,
        property_name: &str,
        followed: &Followed,
    ) -> bool {
        let value = unwrap_expression(expression);
        if is_object_literal_expression(value) {
            return property_source(value, property_name)
                .is_some_and(|source| self.expression_infers_literal_union(source, followed));
        }
        if is_conditional_expression(value) {
            let conditional = value.as_conditional_expression();
            return [conditional.when_true(), conditional.when_false()]
                .into_iter()
                .all(|branch| {
                    self.expression_infers_object_discriminant(branch, property_name, followed)
                });
        }
        if is_call_expression(value) {
            return self.every_return(value, followed, |cx, source, followed| {
                cx.expression_infers_object_discriminant(source, property_name, followed)
            });
        }
        if !is_identifier(value) {
            return false;
        }
        let symbol = self.symbol_at(value);
        self.any_initializer(symbol, followed, |cx, source, followed| {
            cx.expression_infers_object_discriminant(source, property_name, followed)
        })
    }

    /// Whether the called function returns only accepted expressions, when a package of this
    /// repository declares it. A recursive call proves nothing.
    fn every_return(
        &mut self,
        call: Node,
        followed: &Followed,
        mut accepts: impl FnMut(&mut Self, Node, &Followed) -> bool,
    ) -> bool {
        let Some(declaration) = self.resolved_signature(call).declaration() else {
            return false;
        };
        if followed.callables.contains(&declaration) || !self.is_project_declaration(declaration) {
            return false;
        }
        let mut followed = followed.clone();
        followed.callables.insert(declaration);
        let returned = function_return_expressions(declaration);
        !returned.is_empty()
            && returned
                .into_iter()
                .all(|source| accepts(self, source, &followed))
    }

    fn any_initializer(
        &mut self,
        symbol: Option<Symbol>,
        followed: &Followed,
        mut accepts: impl FnMut(&mut Self, Node, &Followed) -> bool,
    ) -> bool {
        let Some(symbol) = symbol.filter(|symbol| !followed.symbols.contains(symbol)) else {
            return false;
        };
        let mut followed = followed.clone();
        followed.symbols.insert(symbol);
        symbol
            .declarations()
            .iter()
            .filter(|declaration| is_variable_declaration(**declaration))
            .filter_map(|declaration| declaration.initializer())
            .any(|initializer| accepts(self, initializer, &followed))
    }
}
