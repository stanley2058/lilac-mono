//! The compiler vocabulary the rules are written in: shared handles plus the syntax questions that
//! need more than one `tsrs_ast` call.

use tsrs_ast as ast;
pub use tsrs_ast::{
    Kind, NodeFlags, SourceFile as SourceFileData, SymbolFlags, is_array_binding_pattern,
    is_array_literal_expression, is_arrow_function, is_await_expression, is_binary_expression,
    is_block, is_call_expression, is_call_signature_declaration, is_class_declaration,
    is_computed_property_name, is_conditional_expression, is_constructor_declaration,
    is_default_clause, is_element_access_expression, is_external_module_reference,
    is_function_declaration, is_function_expression, is_function_type_node, is_heritage_clause,
    is_identifier, is_if_statement, is_import_declaration, is_import_specifier,
    is_interface_declaration, is_literal_type_node, is_mapped_type_node, is_method_declaration,
    is_method_signature_declaration, is_module_declaration, is_namespace_import, is_new_expression,
    is_no_substitution_template_literal, is_numeric_literal, is_object_binding_pattern,
    is_object_literal_expression, is_parenthesized_expression, is_parenthesized_type_node,
    is_prefix_unary_expression, is_private_identifier, is_property_access_expression,
    is_property_assignment, is_property_declaration, is_property_signature_declaration,
    is_return_statement, is_set_accessor_declaration, is_shorthand_property_assignment,
    is_source_file, is_spread_assignment, is_spread_element, is_string_literal,
    is_switch_statement, is_throw_statement, is_type_alias_declaration, is_type_literal_node,
    is_type_node, is_type_operator_node, is_type_parameter_declaration, is_type_predicate_node,
    is_variable_declaration, is_variable_declaration_list, is_variable_statement,
};
pub use tsrs_checker::{Checker, ObjectFlags, SignatureKind, TypeFlags};
use tsrs_core::P;

pub type Node = P<tsrs_ast::Node>;
pub type SourceFile = P<tsrs_ast::SourceFile>;
pub type Symbol = P<tsrs_ast::Symbol>;
pub type Type = P<tsrs_checker::Type>;
pub type Signature = P<tsrs_checker::Signature>;
pub type Set<T> = rustc_hash::FxHashSet<T>;
pub type Map<K, V> = rustc_hash::FxHashMap<K, V>;

pub trait NodeExt: Copy {
    fn node(self) -> Node;

    fn source_file(self) -> SourceFile {
        ast::get_source_file_of_node(self.node()).expect("a parsed node belongs to a source file")
    }

    /// `node.parent`, for nodes that cannot be a source file.
    fn up(self) -> Node {
        self.node().parent().unwrap_or(self.node())
    }

    /// Whether the compiler made this node from a JSDoc comment in JavaScript. Rules judge only what
    /// the code itself declares.
    fn is_from_jsdoc(self) -> bool {
        self.node().flags().intersects(NodeFlags::Reparsed)
    }

    /// `node.type`, which does not include a type from JSDoc.
    fn written_type(self) -> Option<Node> {
        self.node().type_node().filter(|node| !node.is_from_jsdoc())
    }

    fn start(self) -> u32 {
        tsrs_scanner::get_token_pos_of_node(self.node(), self.source_file(), false)
    }

    fn stop(self) -> u32 {
        self.node()
            .end()
            .expect_source("parsed nodes have source positions")
    }

    /// `node.getText()`.
    fn source_text(self) -> &'static str {
        &self.source_file().text()[self.start() as usize..self.stop() as usize]
    }

    /// `node.text` of an identifier or literal.
    fn txt(self) -> &'static str {
        self.node().get().text()
    }

    fn name_node(self) -> Option<Node> {
        self.node().name()
    }

    /// `node.expression` of a node that always has one.
    fn inner(self) -> Node {
        self.node().expression().expect("node has an expression")
    }

    fn ancestors(self) -> impl Iterator<Item = Node> {
        std::iter::successors(self.node().parent(), |node| node.parent())
    }

    fn is_const_declared(self) -> bool {
        self.node()
            .parent()
            .is_some_and(|list| list.flags().intersects(NodeFlags::Const))
    }
}

impl NodeExt for Node {
    fn node(self) -> Node {
        self
    }
}

impl NodeExt for SourceFile {
    fn node(self) -> Node {
        self.as_node()
    }
}

/// Visits children until `visit` returns true, and reports whether it did.
pub fn any_child(node: Node, mut visit: impl FnMut(Node) -> bool) -> bool {
    let mut found = false;
    node.for_each_child(&mut |child| {
        found = found || visit(child);
        found
    });
    found
}

pub fn each_child(node: Node, mut visit: impl FnMut(Node)) {
    node.for_each_child(&mut |child| {
        visit(child);
        false
    });
}

/// Visits `node` and everything below it in source order.
pub fn each_node(node: Node, visit: &mut dyn FnMut(Node)) {
    visit(node);
    each_child(node, |child| each_node(child, visit));
}

/// Like `each_node`, without the nodes from JSDoc. A cast from JSDoc still holds written code.
pub fn each_written_node(node: Node, visit: &mut dyn FnMut(Node)) {
    let from_jsdoc = node.is_from_jsdoc();
    if from_jsdoc && is_type_node(node) {
        return;
    }
    if !from_jsdoc {
        visit(node);
    }
    each_child(node, |child| each_written_node(child, visit));
}

/// TypeScript 7 represents an array-pattern hole as a binding element without a name.
pub fn is_binding_element(node: Node) -> bool {
    ast::is_binding_element(node) && node.name().is_some()
}

pub fn is_omitted_expression(node: Node) -> bool {
    ast::is_omitted_expression(node) || (ast::is_binding_element(node) && node.name().is_none())
}

pub fn is_as_expression(node: Node) -> bool {
    node.kind() == Kind::AsExpression
}

pub fn is_type_assertion(node: Node) -> bool {
    node.kind() == Kind::TypeAssertionExpression
}

pub fn is_parameter(node: Node) -> bool {
    node.kind() == Kind::Parameter
}

pub fn is_function_like(node: Node) -> bool {
    ast::is_function_like(node) && node.kind() != Kind::JSDocSignature
}

/// An arrow function or function expression.
pub fn is_function_value(node: Node) -> bool {
    is_arrow_function(node) || is_function_expression(node)
}

/// TypeScript 7 parses the operands of an interface's `extends` clause as type references.
fn is_heritage_type_reference(node: Node) -> bool {
    ast::is_type_reference_node(node) && node.parent().is_some_and(is_heritage_clause)
}

pub fn is_type_reference_node(node: Node) -> bool {
    ast::is_type_reference_node(node) && !is_heritage_type_reference(node)
}

pub fn is_expression(node: Node) -> bool {
    ast::is_expression(node) || is_heritage_type_reference(node)
}

pub fn is_string_literal_like(node: Node) -> bool {
    is_string_literal(node) || is_no_substitution_template_literal(node)
}

/// Syntax names are stored in registered identities and fingerprints, so a heritage operand keeps
/// the name it had when those were recorded.
pub fn syntax_kind_name(node: Node) -> String {
    if is_heritage_type_reference(node) {
        return "ExpressionWithTypeArguments".into();
    }
    // The compiler's JavaScript enum reports the marker it declares last for these kinds.
    match node.kind() {
        Kind::NumericLiteral => "FirstLiteralToken".into(),
        Kind::NoSubstitutionTemplateLiteral => "FirstTemplateToken".into(),
        Kind::QualifiedName => "FirstNode".into(),
        Kind::TypePredicate => "FirstTypeNode".into(),
        Kind::ImportType => "LastTypeNode".into(),
        Kind::VariableStatement => "FirstStatement".into(),
        Kind::DebuggerStatement => "LastStatement".into(),
        kind => format!("{kind:?}"),
    }
}

pub fn operator(node: Node) -> Kind {
    node.as_binary_expression().operator_token.kind()
}

pub fn left(node: Node) -> Node {
    node.as_binary_expression().left
}

pub fn right(node: Node) -> Node {
    node.as_binary_expression().right()
}

/// A plain `target = value` assignment.
pub fn is_assignment(node: Node) -> bool {
    is_binary_expression(node) && operator(node) == Kind::EqualsToken
}

pub fn element_argument(node: Node) -> Node {
    node.as_element_access_expression().argument_expression()
}

pub fn is_declaration_file_name(file_name: &str) -> bool {
    tsrs_core::tspath::is_declaration_file_name(file_name)
}

pub fn file_path(node: Node) -> &'static str {
    let file: &'static SourceFileData = node.source_file().get();
    file.file_name()
}

pub fn unwrap_expression(expression: Node) -> Node {
    let mut current = expression;
    while matches!(
        current.kind(),
        Kind::ParenthesizedExpression
            | Kind::AsExpression
            | Kind::SatisfiesExpression
            | Kind::TypeAssertionExpression
            | Kind::NonNullExpression
    ) {
        current = current.inner();
    }
    current
}

pub trait TypeExt: Copy {
    fn ty(self) -> Type;

    fn has(self, flags: TypeFlags) -> bool {
        self.ty().flags().intersects(flags)
    }

    fn has_object(self, flags: ObjectFlags) -> bool {
        self.ty().object_flags().intersects(flags)
    }

    fn alias_symbol(self) -> Option<Symbol> {
        self.ty().alias().and_then(|alias| alias.symbol())
    }

    fn alias_type_arguments(self) -> &'static [Type] {
        self.ty()
            .alias()
            .map_or(&[], |alias| alias.get().type_arguments())
    }

    fn is_union_or_intersection(self) -> bool {
        self.has(TypeFlags::Union | TypeFlags::Intersection)
    }

    /// The members of a union or intersection, and nothing for any other type.
    fn parts(self) -> &'static [Type] {
        if self.is_union_or_intersection() {
            self.ty().get().types()
        } else {
            &[]
        }
    }

    /// `type.aliasSymbol?.name ?? type.symbol?.name`.
    fn display_name(self) -> Option<&'static str> {
        self.alias_symbol()
            .or(self.ty().symbol())
            .map(|symbol| symbol.get().name())
    }

    /// The text of a string or number literal type.
    fn literal_text(self) -> Option<String> {
        if !self.has(TypeFlags::StringLiteral | TypeFlags::NumberLiteral) {
            return None;
        }
        match self.ty().as_literal_type().value()? {
            tsrs_checker::LiteralValue::String(value) => Some(value.to_owned()),
            tsrs_checker::LiteralValue::Number(value) => Some(value.to_string()),
            _ => None,
        }
    }
}

impl TypeExt for Type {
    fn ty(self) -> Type {
        self
    }
}

pub trait SymbolExt: Copy {
    fn sym(self) -> Symbol;

    fn is_method(self) -> bool {
        let declarations = self.sym().declarations();
        !declarations.is_empty()
            && declarations.iter().all(|declaration| {
                matches!(
                    declaration.kind(),
                    Kind::MethodDeclaration | Kind::MethodSignature | Kind::FunctionDeclaration
                )
            })
    }
}

impl SymbolExt for Symbol {
    fn sym(self) -> Symbol {
        self
    }
}

fn may_be_written(access: Node) -> bool {
    let Some(parent) = access.parent() else {
        return false;
    };
    match parent.kind() {
        Kind::ParenthesizedExpression | Kind::PropertyAccessExpression => may_be_written(parent),
        Kind::PostfixUnaryExpression
        | Kind::PrefixUnaryExpression
        | Kind::BinaryExpression
        | Kind::PropertyAssignment
        | Kind::ShorthandPropertyAssignment
        | Kind::ArrayLiteralExpression
        | Kind::ForInStatement
        | Kind::ForOfStatement => true,
        _ => false,
    }
}

/// Whether the compiler can give some symbol another type at this location than it declares.
pub fn may_narrow_symbols(location: Node) -> bool {
    if is_identifier(location) || is_private_identifier(location) {
        return true;
    }
    let Some(parent) = location.parent() else {
        return false;
    };
    if is_set_accessor_declaration(parent) && parent.name() == Some(location) {
        return true;
    }
    ((is_property_access_expression(parent) && parent.name() == Some(location))
        || (is_element_access_expression(parent) && element_argument(parent) == location))
        && may_be_written(parent)
}
