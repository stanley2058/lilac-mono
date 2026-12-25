use crate::captures::implemented_declarations;
use crate::cx::Cx;
use crate::result_matches::ALIAS_DECLARATIONS;
use crate::symbols::{is_const_variable, selected_property};
use crate::ts::*;
use crate::types::{BETTER_RESULT, signature_name};

const MANUAL_RESULT_BRANCH_MEMBERS: [&str; 3] = ["isError", "isErr", "isOk"];

fn outside_parentheses(node: Node) -> Node {
    let mut current = node;
    while is_parenthesized_expression(current.up()) {
        current = current.up();
    }
    current
}

fn outside_wrappers(node: Node) -> Node {
    let mut current = node;
    while matches!(
        current.up().kind(),
        Kind::ParenthesizedExpression
            | Kind::AsExpression
            | Kind::SatisfiesExpression
            | Kind::TypeAssertionExpression
            | Kind::NonNullExpression
    ) {
        current = current.up();
    }
    current
}

fn conditional_branch(condition: Node) -> Option<Node> {
    let branch = condition.up();
    (is_if_statement(branch) && branch.inner() == condition).then_some(branch)
}

/// The value a destructuring assignment such as `({ status } = value)` reads.
fn assignment_pattern_source(property: Node) -> Option<Node> {
    let pattern = outside_parentheses(property.up());
    let assignment = pattern.up();
    (is_assignment(assignment) && left(assignment) == pattern).then(|| right(assignment))
}

fn is_status_name(name: Node) -> bool {
    (is_identifier(name) || is_string_literal(name)) && name.txt() == "status"
}

impl Cx<'_> {
    fn branch_member(
        &mut self,
        expression: Node,
        seen_symbols: &mut Set<Symbol>,
    ) -> Option<&'static str> {
        let value = unwrap_expression(expression);
        if is_call_expression(value)
            && let Some(selected) = selected_property(value.inner())
            && selected.name == "bind"
        {
            return self.branch_member(selected.receiver, seen_symbols);
        }
        if let Some(symbol) = self.canonical_symbol_at(value) {
            if !seen_symbols.insert(symbol) {
                return None;
            }
            let declarations = self.local_declarations(symbol);
            if !declarations.is_empty() {
                return implemented_declarations(&declarations, &ALIAS_DECLARATIONS)
                    .find_map(|declaration| self.aliased_branch_member(declaration, seen_symbols));
            }
        }
        let value_type = self.type_at(value);
        self.call_signatures(value_type)
            .iter()
            .filter(|signature| self.signature_comes_from(**signature, BETTER_RESULT))
            .filter_map(|signature| signature_name(*signature))
            .find(|member| MANUAL_RESULT_BRANCH_MEMBERS.contains(member))
    }

    fn aliased_branch_member(
        &mut self,
        declaration: Node,
        seen_symbols: &mut Set<Symbol>,
    ) -> Option<&'static str> {
        if !is_binding_element(declaration) {
            return self.branch_member(declaration.initializer()?, seen_symbols);
        }
        let member = declaration
            .property_name_or_name()
            .filter(|name| is_identifier(*name) || is_string_literal(*name))
            .map(NodeExt::txt)
            .filter(|member| MANUAL_RESULT_BRANCH_MEMBERS.contains(member))?;
        let source = self.binding_element_source(declaration)?;
        let symbol = self.canonical_symbol_at(source)?;
        self.symbol_comes_from_package(Some(symbol), BETTER_RESULT)
            .then_some(member)
    }

    pub fn invoked_better_result_branch_member(&mut self, call: Node) -> Option<&'static str> {
        let called = call.inner();
        let tested = selected_property(called)
            .filter(|selected| matches!(selected.name, "call" | "apply"))
            .map_or(called, |selected| selected.receiver);
        self.branch_member(tested, &mut Set::default())
    }

    pub fn is_immutable_local_result_err_guard(&mut self, call: Node) -> bool {
        if !call.arguments().is_empty() {
            return false;
        }
        let Some(selected) = selected_property(call.inner()).filter(|item| item.name == "isErr")
        else {
            return false;
        };
        let Some(branch) = conditional_branch(outside_wrappers(call)) else {
            return false;
        };
        let receiver = unwrap_expression(selected.receiver);
        if !is_identifier(receiver) {
            return false;
        }
        let Some(symbol) = self.symbol_at(receiver) else {
            return false;
        };
        if self.symbol_is_mutated(symbol, receiver.source_file()) {
            return false;
        }
        let declarations = self.canonical_symbol(symbol).declarations();
        if let Some(parameter) = declarations.iter().find(|node| is_parameter(**node)) {
            let function = parameter.up();
            return parameter.name().is_some_and(is_identifier)
                && is_function_like(function)
                && function.body() == Some(branch.up());
        }
        self.only_variable_declaration(symbol)
            .is_some_and(|declaration| is_constant_declared_before(declaration, branch))
    }

    fn status_read(&mut self, node: Node) -> Option<(Type, Option<Symbol>)> {
        let source = match node.kind() {
            Kind::PropertyAccessExpression => {
                node.name().filter(|name| name.txt() == "status")?;
                node.inner()
            }
            Kind::ElementAccessExpression => {
                let name = self.literal_property_name(Some(element_argument(node)));
                name.filter(|name| name == "status")?;
                node.inner()
            }
            Kind::BindingElement => {
                node.property_name_or_name()
                    .filter(|name| is_status_name(*name))?;
                node.parent()
                    .filter(|pattern| is_object_binding_pattern(*pattern))?
            }
            _ => {
                node.name().filter(|name| is_status_name(*name))?;
                assignment_pattern_source(node)?
            }
        };
        let source_type = self.type_at(source);
        let selected = if is_property_access_expression(node) {
            node.name().and_then(|name| self.symbol_at(name))
        } else {
            None
        };
        let symbol = selected.or_else(|| self.property(source_type, "status"));
        Some((source_type, symbol))
    }

    pub fn analyze_manual_result_status_read(&mut self, node: Node) {
        let Some((source_type, status)) = self.status_read(node) else {
            return;
        };
        if !self.is_direct_result_type(source_type)
            || !self.symbol_comes_from_package(status, BETTER_RESULT)
        {
            return;
        }
        self.report(
            "architecture/no-manual-result-branching",
            node,
            "better-result Result status is read directly to discriminate a branch.",
            "Compose with Result.match, Result.gen, map, mapError, andThen, or tryRecover instead.",
        );
    }
}

fn is_constant_declared_before(declaration: Node, branch: Node) -> bool {
    if !is_const_variable(declaration)
        || !declaration.name().is_some_and(is_identifier)
        || declaration.initializer().is_none()
    {
        return false;
    }
    let statement = declaration.up().up();
    let block = branch.up();
    if !is_variable_statement(statement)
        || statement.up() != block
        || !(is_block(block) || is_source_file(block))
    {
        return false;
    }
    let position = |node: Node| block.statements().iter().position(|item| *item == node);
    position(statement) < position(branch)
}
