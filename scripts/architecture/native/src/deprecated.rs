//! `architecture/no-deprecated`, judged by the compiler's own deprecation suggestions.

use std::sync::LazyLock;

use regex::Regex;
use tsrs_ast::Diagnostic;
use tsrs_core::P;

use crate::cx::Cx;
use crate::ts::*;

const RULE: &str = "architecture/no-deprecated";

impl Cx<'_> {
    pub fn analyze_deprecated_references(&mut self, file: SourceFile) {
        let found = self
            .c
            .get_suggestion_diagnostics(&tsrs_compiler::Context::default(), file);
        for diagnostic in tsrs_compiler::sort_and_deduplicate_diagnostics(&found) {
            if !diagnostic.reports_deprecated() {
                continue;
            }
            let (Some(start), Some(end)) = (diagnostic.pos(), diagnostic.end()) else {
                continue;
            };
            let node = narrowest_node(file.node(), start, end);
            let Some(tags) = self.deprecated_tags(diagnostic, node) else {
                continue;
            };
            let guidance: Vec<String> = tags
                .iter()
                .filter_map(|tag| tag.strip_prefix("@deprecated"))
                .map(tag_guidance)
                .filter(|text| !text.is_empty())
                .collect();
            let guidance = if guidance.is_empty() {
                "Replace this deprecated API.".to_owned()
            } else {
                guidance.join(" ")
            };
            let mut message = String::new();
            flatten_message(diagnostic, 0, &mut message);
            self.report(RULE, node, message, guidance);
        }
    }

    /// TypeScript 7.1 also reports a deprecated property where an object literal supplies it. The
    /// rule covers references to deprecated declarations, so a literal member counts only when it
    /// is a shorthand whose value is itself deprecated.
    fn deprecated_tags(
        &mut self,
        diagnostic: P<Diagnostic>,
        node: Node,
    ) -> Option<Vec<&'static str>> {
        let Some(member) = provided_object_member(node) else {
            let related = diagnostic.related_information();
            if !related.is_empty() {
                return Some(
                    related
                        .iter()
                        .filter_map(|related| diagnostic_text(*related))
                        .collect(),
                );
            }
            // The compiler leaves the tag out for some variables, so read it from the declaration.
            let referenced = self.canonical_symbol_at(node);
            let declarations = referenced.map_or(&[][..], |symbol| symbol.get().declarations());
            return Some(
                declarations
                    .iter()
                    .filter_map(|node| deprecated_tag(*node))
                    .collect(),
            );
        };
        if !is_shorthand_property_assignment(member) {
            return None;
        }
        let value = self.shorthand_value_symbol(member)?;
        let declarations = self.canonical_symbol(value).get().declarations();
        if declarations.is_empty() {
            return None;
        }
        declarations
            .iter()
            .map(|node| deprecated_tag(*node))
            .collect()
    }
}

fn diagnostic_text(diagnostic: P<Diagnostic>) -> Option<&'static str> {
    let file: &'static SourceFileData = diagnostic.file()?.get();
    Some(&file.text()[diagnostic.pos()? as usize..diagnostic.end()? as usize])
}

/// The text after the tag, without the comment's own line prefixes.
fn tag_guidance(text: &str) -> String {
    static LINE_PREFIX: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\n\s*\*\s?").expect("the pattern is valid"));
    LINE_PREFIX
        .replace_all(text.trim_start(), "\n")
        .trim()
        .to_owned()
}

fn flatten_message(diagnostic: P<Diagnostic>, depth: usize, message: &mut String) {
    if depth > 0 {
        message.push(' ');
        message.push_str(&"  ".repeat(depth));
    }
    message.push_str(&diagnostic.localize());
    for &child in diagnostic.message_chain() {
        flatten_message(child, depth + 1, message);
    }
}

fn narrowest_node(root: Node, start: u32, end: u32) -> Node {
    let mut current = root;
    loop {
        let mut inner = None;
        any_child(current, |child| {
            if child.start() > start || child.stop() < end {
                return false;
            }
            inner = Some(child);
            true
        });
        match inner {
            Some(child) => current = child,
            None => return current,
        }
    }
}

fn is_destructuring_target(pattern: Node) -> bool {
    let mut current = pattern;
    while let Some(parent) = current.parent() {
        match parent.kind() {
            Kind::BinaryExpression => return is_assignment(parent) && left(parent) == current,
            Kind::ForOfStatement | Kind::ForInStatement => {
                return parent.initializer() == Some(current);
            }
            Kind::ParenthesizedExpression
            | Kind::PropertyAssignment
            | Kind::ObjectLiteralExpression
            | Kind::ArrayLiteralExpression
            | Kind::SpreadAssignment
            | Kind::SpreadElement => current = parent,
            _ => return false,
        }
    }
    false
}

/// The member whose name is `node`, when an object literal supplies it.
fn provided_object_member(node: Node) -> Option<Node> {
    let member = node.parent()?;
    let object = member
        .parent()
        .filter(|object| is_object_literal_expression(*object))?;
    (member.name() == Some(node) && !is_destructuring_target(object)).then_some(member)
}

/// The `@deprecated` tag that documents a declaration, from its own comments or those of the
/// statement around it.
fn deprecated_tag(declaration: Node) -> Option<&'static str> {
    let initializer = match declaration.kind() {
        Kind::BindingElement
        | Kind::EnumMember
        | Kind::Parameter
        | Kind::PropertyAssignment
        | Kind::PropertyDeclaration
        | Kind::PropertySignature
        | Kind::VariableDeclaration => declaration.initializer(),
        _ => None,
    };
    if let Some(tag) = initializer.and_then(own_deprecated_tag) {
        return Some(tag);
    }
    let mut current = Some(declaration);
    while let Some(node) = current {
        if let Some(tag) = own_deprecated_tag(node) {
            return Some(tag);
        }
        if matches!(node.kind(), Kind::Parameter | Kind::TypeParameter) {
            return None;
        }
        current = node
            .parent()
            .filter(|parent| shares_comments(*parent, node));
    }
    None
}

fn shares_comments(parent: Node, node: Node) -> bool {
    match parent.kind() {
        Kind::PropertyAssignment
        | Kind::ExportAssignment
        | Kind::PropertyDeclaration
        | Kind::VariableDeclaration
        | Kind::SatisfiesExpression
        | Kind::ReturnStatement
        | Kind::VariableStatement
        | Kind::ExpressionStatement => true,
        Kind::VariableDeclarationList => {
            let declarations = parent.as_variable_declaration_list().declarations();
            declarations.nodes().first() == Some(&node)
        }
        _ => false,
    }
}

/// Only the comment nearest to a node documents it.
fn own_deprecated_tag(node: Node) -> Option<&'static str> {
    let comment = node.get().jsdoc(None).last()?;
    let tags = comment.as_jsdoc().tags?;
    let tag = tags
        .nodes()
        .iter()
        .find(|tag| tag.kind() == Kind::JSDocDeprecatedTag)?;
    Some(tag.source_text())
}
