//! The static JSON values that a workflow may declare.

use std::collections::HashSet;

use serde::Serialize;
use serde::ser::{SerializeMap, Serializer};
use tsrs_core::jsnum;

use crate::tree::*;

const FORBIDDEN_KEYS: [&str; 3] = ["__proto__", "prototype", "constructor"];
const MAX_DEPTH: usize = 20;

#[derive(Serialize)]
#[serde(untagged)]
pub enum Value {
    Null,
    Boolean(bool),
    Number(f64),
    String(&'static str),
    Array(Vec<Value>),
    Object(Members),
}

/// In source order, which Core keeps.
#[derive(Default)]
pub struct Members(pub Vec<(&'static str, Value)>);

impl Serialize for Members {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(self.0.len()))?;
        for (name, value) in &self.0 {
            map.serialize_entry(name, value)?;
        }
        map.end()
    }
}

pub fn property_name(name: Node) -> Result<&'static str, String> {
    if is_identifier(name) || is_string_literal(name) || is_numeric_literal(name) {
        return Ok(text(name));
    }
    Err("Workflow metadata cannot use computed property names".into())
}

pub fn finite_number(literal: Node) -> Result<f64, String> {
    let value = jsnum::from_string(text(literal)).0;
    if value.is_finite() {
        return Ok(value);
    }
    Err("Workflow numeric literals must be finite".into())
}

pub fn literal(node: Node) -> Result<Value, String> {
    literal_within(node, 0)
}

fn literal_within(node: Node, depth: usize) -> Result<Value, String> {
    if depth > MAX_DEPTH {
        return Err("Workflow metadata exceeds maximum depth".into());
    }
    match node.kind() {
        Kind::StringLiteral | Kind::NoSubstitutionTemplateLiteral => Ok(Value::String(text(node))),
        Kind::NumericLiteral => finite_number(node).map(Value::Number),
        Kind::TrueKeyword => Ok(Value::Boolean(true)),
        Kind::FalseKeyword => Ok(Value::Boolean(false)),
        Kind::NullKeyword => Ok(Value::Null),
        Kind::PrefixUnaryExpression => signed_number(node),
        Kind::ArrayLiteralExpression => {
            let elements = node.elements().iter();
            let values = elements.map(|element| array_element(*element, depth));
            values.collect::<Result<_, _>>().map(Value::Array)
        }
        Kind::ObjectLiteralExpression => object(node, depth).map(Value::Object),
        _ => Err(not_static()),
    }
}

fn not_static() -> String {
    "Workflow metadata must be composed only of static JSON literals".into()
}

fn signed_number(node: Node) -> Result<Value, String> {
    let unary = node.as_prefix_unary_expression();
    let operand = unary.operand();
    if !is_numeric_literal(operand) {
        return Err(not_static());
    }
    match unary.operator() {
        Kind::MinusToken => finite_number(operand).map(|value| Value::Number(-value)),
        Kind::PlusToken => finite_number(operand).map(Value::Number),
        _ => Err(not_static()),
    }
}

fn array_element(element: Node, depth: usize) -> Result<Value, String> {
    if matches!(
        element.kind(),
        Kind::SpreadElement | Kind::OmittedExpression
    ) {
        return Err("Workflow metadata arrays cannot contain spreads or holes".into());
    }
    literal_within(element, depth + 1)
}

fn object(node: Node, depth: usize) -> Result<Members, String> {
    let mut members = Members::default();
    let mut names = HashSet::new();
    for &property in node.properties() {
        let (Some(name), Some(value)) = (property.name(), assigned_value(property)) else {
            return Err("Workflow metadata objects require explicit literal properties".into());
        };
        let name = property_name(name)?;
        if FORBIDDEN_KEYS.contains(&name) {
            return Err(format!("Forbidden workflow metadata key: {name}"));
        }
        if !names.insert(name) {
            return Err(format!("Duplicate workflow metadata key: {name}"));
        }
        members.0.push((name, literal_within(value, depth + 1)?));
    }
    Ok(members)
}
