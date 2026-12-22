//! The syntax tree as the author wrote it. TypeScript 7 adds the types from JSDoc comments to the tree
//! of a JavaScript file, some as casts around written code. Nothing outside this module sees them.

use std::ops::Range;
pub use tsrs_ast::{
    Kind, is_arrow_function, is_call_expression, is_function_declaration, is_function_expression,
    is_function_like, is_identifier, is_method_declaration, is_numeric_literal,
    is_object_binding_pattern, is_object_literal_expression, is_property_assignment,
    is_string_literal, is_variable_statement,
};

use tsrs_ast::{NodeFlags, SourceFileParseOptions, has_decorators, is_type_node};
use tsrs_core::{P, ScriptKind};
use tsrs_diagnostics::DECORATORS_ARE_NOT_VALID_HERE;

pub type Node = P<tsrs_ast::Node>;

const FILE_NAME: &str = "/workflow.js";

#[derive(Clone, Copy)]
pub struct Source {
    file: P<tsrs_ast::SourceFile>,
}

impl Source {
    pub fn parse(text: String) -> Self {
        let options = SourceFileParseOptions {
            file_name: FILE_NAME.to_owned(),
            path: FILE_NAME.to_owned().into(),
            external_module_indicator_options: Default::default(),
        };
        Self {
            file: tsrs_parser::parse_source_file_owned(options, text, ScriptKind::JS),
        }
    }

    pub fn root(self) -> Node {
        self.file.as_node()
    }

    pub fn statements(self) -> Vec<Node> {
        let statements = self.root().get().statements().iter().copied();
        statements.filter(|node| !is_added(*node)).collect()
    }

    /// The first error in the file. TypeScript-only syntax is an error in JavaScript.
    pub fn syntax_error(self) -> Option<String> {
        let errors = self.file.diagnostics().iter();
        let mut errors: Vec<_> = errors
            .chain(self.file.js_diagnostics())
            .map(|error| (error.pos(), error.end(), error.localize()))
            .chain(self.parameter_decorator_error())
            .collect();
        if errors.is_empty() {
            return None;
        }
        // TypeScript 7 reports a malformed type in a JSDoc comment, which is still a valid comment.
        let comments = self.jsdoc_comments();
        errors.retain(|(position, ..)| {
            !position.is_some_and(|position| comments.iter().any(|range| range.contains(&position)))
        });
        errors.into_iter().min().map(|(.., message)| message)
    }

    fn jsdoc_comments(self) -> Vec<Range<u32>> {
        let mut comments = Vec::new();
        let _ = each_node(self.root(), &mut |node| {
            let attached = node.jsdoc(Some(self.file.get())).iter();
            comments.extend(attached.map(|comment| self.start(*comment)..end(*comment)));
            Ok(())
        });
        comments
    }

    /// The compiler leaves this check to its program, which a single parse does not have.
    fn parameter_decorator_error(self) -> Option<(Option<u32>, Option<u32>, String)> {
        let mut error = None;
        let _ = each_node(self.root(), &mut |node| {
            if node.kind() == Kind::Parameter && has_decorators(node) {
                let message = DECORATORS_ARE_NOT_VALID_HERE.text().to_owned();
                error = Some((Some(self.start(node)), Some(end(node)), message));
                return Err(String::new());
            }
            Ok(())
        });
        error
    }

    pub fn text(self, node: Node) -> &'static str {
        &self.file.get().text()[self.start(node) as usize..end(node) as usize]
    }

    /// In UTF-16 code units, like every offset that leaves this crate.
    pub fn start_offset(self, node: Node) -> u32 {
        self.offset(self.start(node))
    }

    pub fn end_offset(self, node: Node) -> u32 {
        self.offset(end(node))
    }

    /// Directly after the parenthesis that opens the arguments.
    pub fn arguments_offset(self, call: Node) -> u32 {
        let arguments = call.as_call_expression().arguments;
        let start = arguments.loc.get().pos();
        self.offset(start.expect_source("parsed nodes have source positions"))
    }

    fn start(self, node: Node) -> u32 {
        tsrs_scanner::get_token_pos_of_node(node, self.file, false)
    }

    fn offset(self, byte: u32) -> u32 {
        self.file.get_position_map().utf8_to_utf16(byte)
    }
}

fn end(node: Node) -> u32 {
    node.end()
        .expect_source("parsed nodes have source positions")
}

fn is_added(node: Node) -> bool {
    node.flags().intersects(NodeFlags::Reparsed)
}

/// A cast that the author writes is a syntax error in JavaScript, so this one comes from a comment.
fn is_cast(node: Node) -> bool {
    matches!(node.kind(), Kind::AsExpression | Kind::SatisfiesExpression)
}

fn written(node: Node) -> Node {
    std::iter::successors(Some(node), |node| {
        is_cast(*node).then(|| node.expression()).flatten()
    })
    .last()
    .unwrap_or(node)
}

pub fn text(node: Node) -> &'static str {
    node.get().text()
}

pub fn parent(node: Node) -> Option<Node> {
    std::iter::successors(node.parent(), |node| node.parent()).find(|node| !is_cast(*node))
}

pub fn expression(node: Node) -> Node {
    written(node.expression().expect("the node has an expression"))
}

pub fn initializer(node: Node) -> Option<Node> {
    node.initializer().map(written)
}

/// The value of `name: value`, but not of the other kinds of members.
pub fn assigned_value(member: Node) -> Option<Node> {
    is_property_assignment(member)
        .then(|| initializer(member))
        .flatten()
}

pub fn parameters(function: Node) -> Vec<Node> {
    let parameters = function.parameters().iter().copied();
    parameters.filter(|node| !is_added(*node)).collect()
}

/// An arrow function can have an expression as its body.
pub fn body(function: Node) -> Option<Node> {
    function.body().map(written)
}

pub fn arguments(call: Node) -> &'static [Node] {
    call.as_call_expression().arguments.nodes()
}

pub fn declarations(statement: Node) -> &'static [Node] {
    declaration_list(statement)
        .as_variable_declaration_list()
        .declarations
        .nodes()
}

pub fn is_constant(statement: Node) -> bool {
    declaration_list(statement)
        .flags()
        .intersects(NodeFlags::Const)
}

fn declaration_list(statement: Node) -> Node {
    statement.as_variable_statement().declaration_list
}

/// The name of a called identifier.
pub fn callee(node: Node) -> Option<&'static str> {
    if !is_call_expression(node) {
        return None;
    }
    let callee = expression(node);
    is_identifier(callee).then(|| text(callee))
}

pub fn each_child(
    node: Node,
    visit: &mut dyn FnMut(Node) -> Result<(), String>,
) -> Result<(), String> {
    let mut result = Ok(());
    node.for_each_child(&mut |child| {
        if !is_added(child) && !is_type_node(child) {
            result = visit(written(child));
        }
        result.is_err()
    });
    result
}

/// Visits the node and what it holds, in source order, until the first error.
pub fn each_node(
    node: Node,
    visit: &mut dyn FnMut(Node) -> Result<(), String>,
) -> Result<(), String> {
    visit(node)?;
    each_child(node, &mut |child| each_node(child, visit))
}
