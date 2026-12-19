//! Code that tells the branches of a `Result` apart by hand, and the two places where it may.

use crate::captures::implemented_declarations;
use crate::cx::Cx;
use crate::identity::{identity_matches, identity_owns};
use crate::model::SqliteTransactionAdapterRegistration;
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

/// The outermost expression that `unwrap_expression` would reduce to this one.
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

/// The `if` statement whose whole condition is this expression.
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

/// The inline callback around a node and the call that receives it.
fn enclosing_inline_callback_call(node: Node) -> Option<(Node, Node)> {
    let callback = std::iter::once(node)
        .chain(node.ancestors())
        .find(|current| is_function_like(*current))
        .filter(|callback| is_function_value(*callback))?;
    let argument = outside_parentheses(callback);
    let call = argument.up();
    (is_call_expression(call) && call.arguments().contains(&argument)).then_some((callback, call))
}

fn is_status_name(name: Node) -> bool {
    (is_identifier(name) || is_string_literal(name)) && name.txt() == "status"
}

impl Cx<'_> {
    fn same_expression_symbol(&mut self, left: Node, right: Node) -> bool {
        let left = unwrap_expression(left);
        let right = unwrap_expression(right);
        if left == right {
            return true;
        }
        let symbol = self.symbol_at(left);
        symbol.is_some() && symbol == self.symbol_at(right)
    }

    fn throws_sentinel_for_result(
        &mut self,
        node: Node,
        statement: Node,
        result: Node,
        adapter: &SqliteTransactionAdapterRegistration,
    ) -> bool {
        if node != statement && is_function_like(node) {
            return false;
        }
        if is_throw_statement(node) && self.is_sentinel_for_result(node.inner(), result, adapter) {
            return true;
        }
        any_child(node, |child| {
            self.throws_sentinel_for_result(child, statement, result, adapter)
        })
    }

    /// Whether a thrown value is the adapter's rollback sentinel, made from `result`.
    fn is_sentinel_for_result(
        &mut self,
        thrown: Node,
        result: Node,
        adapter: &SqliteTransactionAdapterRegistration,
    ) -> bool {
        let mut thrown = unwrap_expression(thrown);
        if is_identifier(thrown)
            && let Some(symbol) = self.symbol_at(thrown)
            && let Some(source) = self.latest_symbol_source(symbol, thrown)
        {
            thrown = unwrap_expression(source);
        }
        if !is_new_expression(thrown) {
            return false;
        }
        let Some(&argument) = thrown.arguments().first() else {
            return false;
        };
        let sentinel = self
            .canonical_symbol_at(unwrap_expression(thrown.inner()))
            .and_then(|symbol| symbol.declarations().first().copied());
        sentinel.is_some_and(|declaration| {
            identity_matches(&adapter.rollback_sentinel, self.identity(declaration))
        }) && self.same_expression_symbol(argument, result)
    }

    /// Whether a registered adapter reads the status only to throw its rollback sentinel.
    fn is_registered_sqlite_rollback_status_read(&mut self, access: Node, result: Node) -> bool {
        let Some((callback, call)) = enclosing_inline_callback_call(access) else {
            return false;
        };
        let signature = self.resolved_signature(call);
        if !self.signature_comes_from(signature, "bun:sqlite")
            || signature_name(signature) != Some("transaction")
        {
            return false;
        }
        let workspace = self.ws;
        let owner = self.identity(callback);
        let Some(adapter) = workspace
            .sqlite_transaction_adapters
            .iter()
            .find(|adapter| identity_owns(&adapter.identity, owner))
        else {
            return false;
        };
        let compared = outside_wrappers(access);
        let comparison = compared.up();
        if !is_binary_expression(comparison)
            || !matches!(
                operator(comparison),
                Kind::EqualsEqualsEqualsToken | Kind::EqualsEqualsToken
            )
        {
            return false;
        }
        let discriminator = if left(comparison) == compared {
            right(comparison)
        } else {
            left(comparison)
        };
        if self.literal_property_name(Some(discriminator)).as_deref() != Some("error") {
            return false;
        }
        let Some(branch) = conditional_branch(outside_parentheses(comparison)) else {
            return false;
        };
        let statement = branch.as_if_statement().then_statement;
        self.throws_sentinel_for_result(statement, statement, result, adapter)
    }

    /// The branch test such as `isErr` that an expression names.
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

    /// Whether the call is the guard `if (result.isErr())` on an immutable local of the same block.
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

    /// The type that a `status` read reads from, and the property symbol it resolves to.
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
        let is_access = is_property_access_expression(node) || is_element_access_expression(node);
        if is_access && self.is_registered_sqlite_rollback_status_read(node, node.inner()) {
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
