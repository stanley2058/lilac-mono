//! Switches over closed literal unions must handle every member.

use crate::cx::Cx;
use crate::ownership::LiteralDomain;
use crate::symbols::selected_property;
use crate::ts::*;

/// The expression a switch reads, and the object it belongs to when it is a property.
fn switch_source_expressions(expression: Node) -> Vec<Node> {
    let value = unwrap_expression(expression);
    if is_property_access_expression(value) || is_element_access_expression(value) {
        return vec![value, unwrap_expression(value.inner())];
    }
    vec![value]
}

impl Cx<'_> {
    pub fn switch_domain(&mut self, node: Node) -> Option<LiteralDomain> {
        self.expression_domain(node.inner())
    }

    fn expressions_share_symbol(&mut self, left: Node, right: Node) -> bool {
        let left = self.expression_symbol(left);
        left.is_some() && left == self.expression_symbol(right)
    }

    fn expression_reads_source(&mut self, expression: Node, source: Node) -> bool {
        if expression == source || self.expressions_share_symbol(expression, source) {
            return true;
        }
        let (Some(read), Some(switched)) =
            (selected_property(expression), selected_property(source))
        else {
            return false;
        };
        read.name == switched.name
            && self.expressions_share_symbol(read.receiver, switched.receiver)
    }

    pub fn expression_derives_from_switch(
        &mut self,
        expression: Node,
        switched: Node,
        seen_symbols: &mut Set<Symbol>,
    ) -> bool {
        let value = unwrap_expression(expression);
        if switch_source_expressions(switched)
            .into_iter()
            .any(|source| self.expression_reads_source(value, source))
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
        symbol.declarations().iter().any(|&declaration| {
            let source = match declaration.kind() {
                Kind::VariableDeclaration => declaration.initializer(),
                Kind::BindingElement if is_binding_element(declaration) => {
                    self.binding_element_source(declaration)
                }
                _ => None,
            };
            source.is_some_and(|source| {
                self.expression_derives_from_switch(source, switched, seen_symbols)
            })
        })
    }

    /// Whether a clause passes the narrowed value to something that accepts only `never`.
    pub fn default_contains_never_sink(&mut self, clause: Node, switched: Node) -> bool {
        self.is_never_argument(clause, switched)
            || self.is_never_variable(clause, switched)
            || any_child(clause, |child| {
                self.default_contains_never_sink(child, switched)
            })
    }

    fn is_never_argument(&mut self, node: Node, switched: Node) -> bool {
        if !is_call_expression(node) {
            return false;
        }
        let parameters = self.resolved_signature(node).get().parameters();
        node.arguments()
            .iter()
            .enumerate()
            .any(|(index, &argument)| {
                let Some(&parameter) = parameters.get(index).or(parameters.last()) else {
                    return false;
                };
                self.type_of_symbol_at(parameter, argument)
                    .has(TypeFlags::Never)
                    && self.is_narrowed_to_never(argument, switched)
            })
    }

    fn is_never_variable(&mut self, node: Node, switched: Node) -> bool {
        if !is_variable_declaration(node) {
            return false;
        }
        let (Some(declared), Some(initializer)) = (node.written_type(), node.initializer()) else {
            return false;
        };
        self.type_from_type_node(declared).has(TypeFlags::Never)
            && self.is_narrowed_to_never(initializer, switched)
    }

    fn is_narrowed_to_never(&mut self, expression: Node, switched: Node) -> bool {
        self.type_at(expression).has(TypeFlags::Never)
            && self.expression_derives_from_switch(expression, switched, &mut Set::default())
    }

    fn handled_members(&mut self, clauses: &[Node]) -> Set<String> {
        let mut handled: Set<String> = Set::default();
        for clause in clauses.iter().filter(|clause| !is_default_clause(**clause)) {
            let case_type = self.type_at(clause.inner());
            if let Some(domain) = self.literal_domain(case_type, case_type, false) {
                handled.extend(domain.keys.into_iter().map(|(key, _)| key));
                continue;
            }
            handled.extend(self.literal_key(case_type).map(|(key, _)| key));
        }
        handled
    }

    pub fn analyze_closed_union_switch(&mut self, node: Node) {
        let Some(domain) = self.switch_domain(node) else {
            return;
        };
        let switch = node.as_switch_statement();
        let clauses = switch.case_block().as_case_block().clauses().nodes();
        let handled = self.handled_members(clauses);
        let default_clause = clauses
            .iter()
            .copied()
            .rfind(|clause| is_default_clause(*clause));
        let missing = domain.missing(&handled);
        let detail = if !missing.is_empty() {
            format!("missing {}", missing.join(", "))
        } else if default_clause
            .is_some_and(|clause| !self.default_contains_never_sink(clause, node.inner()))
        {
            "uses a silent default after handling every known member".to_owned()
        } else {
            return;
        };
        self.report(
            "architecture/closed-union-exhaustiveness",
            default_clause.unwrap_or(node),
            format!("Switch over a project-owned closed union is not exhaustive: {detail}."),
            "Handle every union member directly; omit default, or use a default that passes the narrowed value to a never sink.",
        );
    }
}
