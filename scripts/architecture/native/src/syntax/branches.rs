//! Keeps `if` statements flat and free of repetition.

use tsrs_scanner::Scanner;

use super::SyntaxFinding;
use super::record_guards::flatten;
use super::tree::*;
use crate::ts::*;

pub fn check_disjunctive_chains(tree: &Tree) -> Vec<SyntaxFinding> {
    let mut findings = Vec::new();
    for &root in tree.nodes.iter().filter(|node| is_chain_root(**node)) {
        let conditions: Vec<Node> = chain(root)
            .map(|branch| branch.as_if_statement().expression)
            .collect();
        let disjunctive = conditions.iter().filter(|condition| {
            let mut terms = Vec::new();
            flatten(**condition, Kind::BarBarToken, &mut terms);
            terms.len() > 1
        });
        if conditions.len() >= 3 && disjunctive.count() >= 2 {
            findings.push(tree.finding(
                "lilac/prefer-switch-true-chain",
                "prefer-switch-true-chain",
                root,
                "Use switch (true) with one ordered predicate group per case instead of this disjunctive if/else-if chain",
            ));
        }
    }
    findings
}

pub fn check_else_after_terminal(tree: &Tree) -> Vec<SyntaxFinding> {
    let mut findings = Vec::new();
    for &node in tree.nodes.iter().filter(|node| is_if_statement(**node)) {
        let branch = node.as_if_statement();
        let (Some(otherwise), Some(keyword)) = (
            branch.else_statement,
            terminal_keyword(branch.then_statement),
        ) else {
            continue;
        };
        findings.push(tree.finding(
            "lilac/no-else-after-terminal",
            "else-after-terminal",
            otherwise,
            format!("Remove this else and continue the workflow after the terminal {keyword}"),
        ));
    }
    findings
}

pub fn check_redundancy(tree: &Tree) -> Vec<SyntaxFinding> {
    const RULE: &str = "lilac/no-redundant-branch";
    let mut findings = Vec::new();
    for &node in &tree.nodes {
        if is_chain_root(node)
            && let Some(repeated) = repeated_branch(node)
        {
            findings.push(tree.finding(
                RULE,
                "identical-branch",
                repeated,
                "This branch repeats an earlier branch of the same if/else chain; merge their conditions",
            ));
        }
        if !matches!(
            node.kind(),
            Kind::Block
                | Kind::SourceFile
                | Kind::ModuleBlock
                | Kind::CaseClause
                | Kind::DefaultClause
        ) {
            continue;
        }
        for pair in node.get().statements().windows(2) {
            if repeats_unchanged_condition(pair[0], pair[1]) {
                findings.push(tree.finding(
                    RULE,
                    "repeated-condition",
                    pair[1],
                    "This if repeats the condition of the if directly before it; merge the two bodies",
                ));
            }
        }
    }
    findings
}

fn is_chain_root(node: Node) -> bool {
    is_if_statement(node)
        && !node.parent().is_some_and(|parent| {
            is_if_statement(parent) && parent.as_if_statement().else_statement == Some(node)
        })
}

/// The `if` statements of an `if`/`else if` chain.
fn chain(root: Node) -> impl Iterator<Item = Node> {
    std::iter::successors(Some(root), |branch| {
        branch
            .as_if_statement()
            .else_statement
            .filter(|next| is_if_statement(*next))
    })
}

fn terminal_keyword(statement: Node) -> Option<&'static str> {
    match statement.kind() {
        Kind::ReturnStatement => Some("return"),
        Kind::ThrowStatement => Some("throw"),
        Kind::ContinueStatement => Some("continue"),
        Kind::BreakStatement => Some("break"),
        Kind::Block => terminal_keyword(*statement.get().statements().last()?),
        _ => None,
    }
}

fn repeated_branch(root: Node) -> Option<Node> {
    let mut earlier = Vec::new();
    for branch in chain(root) {
        let branch = branch.as_if_statement();
        let last = branch
            .else_statement
            .filter(|otherwise| !is_if_statement(*otherwise));
        for statement in std::iter::once(branch.then_statement).chain(last) {
            let tokens = tokens(statement);
            if earlier.contains(&tokens) {
                return Some(statement);
            }
            earlier.push(tokens);
        }
    }
    None
}

/// The tokens of a node, so that formatting and comments do not matter but the contents of literals do.
fn tokens(node: Node) -> Vec<&'static str> {
    let mut tokens = Vec::new();
    collect_tokens(node, node.source_file().get().text(), &mut tokens);
    tokens
}

fn collect_tokens(node: Node, text: &'static str, tokens: &mut Vec<&'static str>) {
    let is_whole_token = matches!(
        node.kind(),
        Kind::StringLiteral
            | Kind::NoSubstitutionTemplateLiteral
            | Kind::TemplateHead
            | Kind::TemplateMiddle
            | Kind::TemplateTail
            | Kind::RegularExpressionLiteral
            | Kind::JsxText
    );
    if is_whole_token {
        tokens.push(node.source_text());
        return;
    }
    let mut scanned = position(node.pos());
    each_child(node, |child| {
        if child.is_from_jsdoc() {
            return;
        }
        scan_tokens(&text[scanned..position(child.pos())], tokens);
        collect_tokens(child, text, tokens);
        scanned = position(child.end());
    });
    scan_tokens(&text[scanned..position(node.end())], tokens);
}

fn position(position: tsrs_core::TextPos) -> usize {
    position.expect_source("parsed nodes have source positions") as usize
}

fn scan_tokens(text: &'static str, tokens: &mut Vec<&'static str>) {
    if text.trim().is_empty() {
        return;
    }
    let mut scanner = Scanner::new();
    scanner.set_skip_trivia(true);
    scanner.set_text(text);
    while scanner.scan() != Kind::EndOfFile {
        tokens.push(scanner.token_text());
    }
}

/// Whether the second `if` tests the condition of the first with nothing in between able to change it:
/// the condition has no side effects, the first body writes nothing the condition reads, and when the
/// first body makes calls, the condition reads only `const` bindings.
fn repeats_unchanged_condition(previous: Node, next: Node) -> bool {
    if !is_if_statement(previous) || !is_if_statement(next) {
        return false;
    }
    let (first, second) = (previous.as_if_statement(), next.as_if_statement());
    if first.else_statement.is_some() || second.else_statement.is_some() {
        return false;
    }
    if tokens(first.expression) != tokens(second.expression) || has_effect(first.expression) {
        return false;
    }
    let read = root_names(first.expression);
    if written_names(first.then_statement)
        .iter()
        .any(|name| read.contains(name))
    {
        return false;
    }
    if !has_effect(first.then_statement) {
        return true;
    }
    let reads_member = any_written_node(first.expression, &mut |node| {
        is_property_access_expression(node) || is_element_access_expression(node)
    });
    !reads_member
        && read
            .iter()
            .all(|name| *name != "this" && is_const_binding(name, previous))
}

fn updated_operand(node: Node) -> Option<Node> {
    unary_operand(node)
        .filter(|(operator, _)| matches!(operator, Kind::PlusPlusToken | Kind::MinusMinusToken))
        .map(|(_, operand)| operand)
}

fn has_effect(node: Node) -> bool {
    any_written_node(node, &mut |node| {
        matches!(
            node.kind(),
            Kind::CallExpression
                | Kind::NewExpression
                | Kind::TaggedTemplateExpression
                | Kind::AwaitExpression
                | Kind::YieldExpression
                | Kind::DeleteExpression
        ) || updated_operand(node).is_some()
            || is_any_assignment(node)
    })
}

fn root_names(expression: Node) -> Set<&'static str> {
    let mut names = Set::default();
    each_written_node(expression, &mut |node| {
        names.extend(identifier_name(node));
        if node.kind() == Kind::ThisKeyword {
            names.insert("this");
        }
    });
    names
}

fn written_names(statement: Node) -> Set<&'static str> {
    let mut names = Set::default();
    each_written_node(statement, &mut |node| {
        if let Some(target) = written_target(node) {
            if is_array_literal_expression(target) || is_object_literal_expression(target) {
                names.extend(root_names(target));
            } else {
                names.extend(access_root(target));
            }
        }
    });
    names
}

/// What a node writes to. A method may change its receiver.
fn written_target(node: Node) -> Option<Node> {
    if is_any_assignment(node) {
        return Some(left(node));
    }
    match node.kind() {
        Kind::DeleteExpression => Some(node.inner()),
        Kind::ForOfStatement | Kind::ForInStatement => node
            .initializer()
            .filter(|target| !is_variable_declaration_list(*target)),
        Kind::CallExpression => Some(callee(node))
            .filter(|callee| is_property_access_expression(*callee))
            .map(NodeExt::inner),
        _ => updated_operand(node),
    }
}

fn access_root(expression: Node) -> Option<&'static str> {
    let mut current = expression;
    while matches!(
        current.kind(),
        Kind::PropertyAccessExpression
            | Kind::ElementAccessExpression
            | Kind::ParenthesizedExpression
            | Kind::NonNullExpression
    ) {
        current = current.inner();
    }
    if current.kind() == Kind::ThisKeyword {
        return Some("this");
    }
    identifier_name(current)
}

fn is_const_binding(name: &str, node: Node) -> bool {
    for scope in node.ancestors() {
        let is_parameter = is_function_like(scope)
            && scope.get().parameters().iter().any(|parameter| {
                parameter
                    .name()
                    .is_some_and(|declared| declared.source_text() == name)
            });
        if is_parameter {
            return false;
        }
        if !matches!(
            scope.kind(),
            Kind::Block | Kind::SourceFile | Kind::ModuleBlock
        ) {
            continue;
        }
        let declaration = scope
            .get()
            .statements()
            .iter()
            .filter(|statement| is_variable_statement(**statement))
            .map(|statement| statement.as_variable_statement().declaration_list)
            .find(|list| declares(*list, name));
        if let Some(list) = declaration {
            return list.flags().intersects(NodeFlags::Const);
        }
    }
    false
}

fn declares(list: Node, name: &str) -> bool {
    list.as_variable_declaration_list()
        .declarations
        .get()
        .nodes()
        .iter()
        .any(|declaration| declaration.name().and_then(identifier_name) == Some(name))
}
