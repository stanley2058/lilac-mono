//! Finds copies of the shared `isRecord` guard by what they check.

use super::tree::*;
use super::{SourceModule, SyntaxFinding};
use crate::model::CanonicalRecordGuard;
use crate::ts::*;

pub fn check(
    tree: &Tree,
    source: &SourceModule,
    canonical: &[CanonicalRecordGuard],
) -> Vec<SyntaxFinding> {
    let mut findings = Vec::new();
    for &node in &tree.nodes {
        let Some((name, function)) = declared_function(node) else {
            continue;
        };
        if !is_record_guard(function) {
            continue;
        }
        let is_canonical = canonical.iter().any(|guard| {
            source.workspace.as_ref() == Some(&guard.workspace)
                && guard.module == source.module
                && guard.symbol == name
        });
        if !is_canonical {
            findings.push(tree.finding(
                "lilac/no-local-is-record",
                "local-record-guard",
                node,
                "Import the canonical isRecord utility instead of declaring a local duplicate",
            ));
        }
    }
    findings
}

fn declared_function(node: Node) -> Option<(&'static str, Node)> {
    match node.kind() {
        Kind::FunctionDeclaration | Kind::MethodDeclaration => {
            Some((identifier_name(node.name()?)?, node))
        }
        Kind::VariableDeclaration => {
            named_value(node).filter(|(_, value)| is_function_value(*value))
        }
        Kind::PropertyDeclaration | Kind::PropertyAssignment => {
            let name = node.name()?;
            let value = node
                .initializer()
                .filter(|value| is_function_value(*value))?;
            (is_identifier(name) || is_string_literal_like(name)).then(|| (name.txt(), value))
        }
        _ => None,
    }
}

fn is_record_guard(function: Node) -> bool {
    let parameter = written_parameters(function)
        .next()
        .and_then(|parameter| identifier_name(parameter.name()?));
    let (Some(parameter), Some(body)) = (parameter, function.body()) else {
        return false;
    };
    returns_all_checks(body, parameter) || rejects_each_check(body, parameter)
}

/// `typeof value === "object" && value !== null && !Array.isArray(value)` in any order.
fn returns_all_checks(body: Node, parameter: &str) -> bool {
    let returned = if is_block(body) {
        match body.get().statements() {
            [only] if is_return_statement(*only) => only.expression(),
            _ => None,
        }
    } else {
        Some(body)
    };
    let mut checks = Vec::new();
    if let Some(returned) = returned {
        flatten(returned, Kind::AmpersandAmpersandToken, &mut checks);
    }
    let is_not_array = |check: Node| {
        unary_operand(check).is_some_and(|(operator, operand)| {
            operator == Kind::ExclamationToken && is_array_check(operand, parameter)
        })
    };
    checks.len() == 3
        && checks
            .iter()
            .any(|check| is_object_check(*check, true, parameter))
        && checks
            .iter()
            .any(|check| is_null_check(*check, false, parameter))
        && checks.iter().any(|check| is_not_array(*check))
}

/// `if` statements that return early for each other kind of value, before the value itself.
fn rejects_each_check(body: Node, parameter: &str) -> bool {
    if !is_block(body) {
        return false;
    }
    let Some((success, rejections)) = body.get().statements().split_last() else {
        return false;
    };
    let returns_value = is_return_statement(*success)
        && success
            .expression()
            .is_some_and(|value| referenced_name(value) == Some(parameter));
    if !returns_value {
        return false;
    }
    let mut checks = Vec::new();
    for &rejection in rejections {
        if !is_if_statement(rejection) {
            return false;
        }
        let branch = rejection.as_if_statement();
        if branch.else_statement.is_some() || !returns_nothing(branch.then_statement) {
            return false;
        }
        flatten(branch.expression, Kind::BarBarToken, &mut checks);
    }
    checks.len() == 3
        && checks
            .iter()
            .any(|check| is_object_check(*check, false, parameter))
        && checks
            .iter()
            .any(|check| is_null_check(*check, true, parameter))
        && checks.iter().any(|check| is_array_check(*check, parameter))
}

fn returns_nothing(statement: Node) -> bool {
    let returned = if is_block(statement) {
        match statement.get().statements() {
            [only] => *only,
            _ => return false,
        }
    } else {
        statement
    };
    if !is_return_statement(returned) {
        return false;
    }
    let Some(value) = returned.expression().map(unwrap_expression) else {
        return true;
    };
    matches!(
        value.kind(),
        Kind::NullKeyword | Kind::FalseKeyword | Kind::VoidExpression
    ) || identifier_name(value) == Some("undefined")
}

pub fn flatten(expression: Node, joined_by: Kind, terms: &mut Vec<Node>) {
    let term = unwrap_expression(expression);
    if is_binary_expression(term) && operator(term) == joined_by {
        flatten(left(term), joined_by, terms);
        flatten(right(term), joined_by, terms);
        return;
    }
    terms.push(term);
}

/// The operands of a comparison for equality, or for inequality.
fn compared(check: Node, equal: bool) -> Option<[(Node, Node); 2]> {
    if !is_binary_expression(check) {
        return None;
    }
    let expected = if equal {
        [Kind::EqualsEqualsEqualsToken, Kind::EqualsEqualsToken]
    } else {
        [
            Kind::ExclamationEqualsEqualsToken,
            Kind::ExclamationEqualsToken,
        ]
    };
    let (left, right) = (left(check), right(check));
    expected
        .contains(&operator(check))
        .then_some([(left, right), (right, left)])
}

fn is_object_check(check: Node, equal: bool, parameter: &str) -> bool {
    compared(check, equal).is_some_and(|sides| {
        sides.iter().any(|&(kind, name)| {
            let (kind, name) = (unwrap_expression(kind), unwrap_expression(name));
            kind.kind() == Kind::TypeOfExpression
                && referenced_name(kind.inner()) == Some(parameter)
                && is_string_literal(name)
                && name.txt() == "object"
        })
    })
}

fn is_null_check(check: Node, equal: bool, parameter: &str) -> bool {
    compared(check, equal).is_some_and(|sides| {
        sides.iter().any(|&(value, null)| {
            referenced_name(value) == Some(parameter) && null.kind() == Kind::NullKeyword
        })
    })
}

fn is_array_check(check: Node, parameter: &str) -> bool {
    let call = unwrap_expression(check);
    if !is_call_expression(call) {
        return false;
    }
    let [argument] = call.get().arguments() else {
        return false;
    };
    member_access(callee(call)).is_some_and(|(receiver, method)| {
        method == "isArray"
            && referenced_name(receiver) == Some("Array")
            && referenced_name(*argument) == Some(parameter)
    })
}
