//! One parsed file, and what several rules ask of it.

use std::cell::OnceCell;

use tsrs_ast::{ModifierFlags, SourceFileParseOptions};
use tsrs_core::ScriptKind;

use super::SyntaxFinding;
use crate::ts::*;

pub struct Tree {
    pub file: SourceFile,
    /// In source order, without the identifiers and property accesses. No rule starts from those, and
    /// they are most of a file.
    pub nodes: Vec<Node>,
    path: String,
    binding_counts: OnceCell<Map<&'static str, usize>>,
    mutated_bindings: OnceCell<Set<&'static str>>,
    numbered_callbacks: OnceCell<Map<Node, String>>,
}

impl Tree {
    pub fn parse(path: &str, text: String) -> Self {
        let options = SourceFileParseOptions {
            file_name: format!("/{path}"),
            path: format!("/{path}").into(),
            external_module_indicator_options: Default::default(),
        };
        let file = tsrs_parser::parse_source_file_owned(options, text, script_kind(path));
        let mut nodes = Vec::new();
        each_written_node(file.node(), &mut |node| {
            if !is_identifier(node) && !is_property_access_expression(node) {
                nodes.push(node);
            }
        });
        Self {
            file,
            nodes,
            path: path.to_owned(),
            binding_counts: OnceCell::new(),
            mutated_bindings: OnceCell::new(),
            numbered_callbacks: OnceCell::new(),
        }
    }

    pub fn text(&self) -> &'static str {
        self.file.get().text()
    }

    pub fn statements(&self) -> &'static [Node] {
        self.file.node().get().statements()
    }

    pub fn imports(&self) -> impl Iterator<Item = Import> {
        self.statements()
            .iter()
            .filter_map(|&node| Import::of(node))
    }

    pub fn calls(&self) -> impl Iterator<Item = Node> {
        self.nodes
            .iter()
            .copied()
            .filter(|node| is_call_expression(*node))
    }

    /// `NodeExt::start` without the walk to the file.
    pub fn start(&self, node: Node) -> u32 {
        tsrs_scanner::get_token_pos_of_node(node, self.file, false)
    }

    pub fn source(&self, node: Node) -> &'static str {
        &self.text()[self.start(node) as usize..node.stop() as usize]
    }

    pub fn finding(
        &self,
        rule: &'static str,
        kind: &'static str,
        node: Node,
        message: impl Into<String>,
    ) -> SyntaxFinding {
        self.finding_of(rule, kind, node, message, node)
    }

    /// Reports a node as part of the callable that holds `owner`.
    pub fn finding_of(
        &self,
        rule: &'static str,
        kind: &'static str,
        node: Node,
        message: impl Into<String>,
        owner: Node,
    ) -> SyntaxFinding {
        let (line, column) = tsrs_scanner::get_ecma_line_and_utf16_character_of_position(
            self.file.get(),
            self.start(node),
        );
        SyntaxFinding {
            rule,
            kind,
            symbol: self.containing_symbol(owner),
            message: message.into(),
            file: self.path.clone(),
            line: line + 1,
            column: column as usize + 1,
        }
    }

    /// The path of the callables and classes around a node.
    pub fn containing_symbol(&self, node: Node) -> String {
        let numbered = self
            .numbered_callbacks
            .get_or_init(|| number_equal_callbacks(&self.nodes));
        symbol_path(node, |callable| {
            numbered
                .get(&callable)
                .cloned()
                .or_else(|| symbol_part(callable))
        })
    }

    /// How many bindings of the file have each name.
    pub fn binding_counts(&self) -> &Map<&'static str, usize> {
        self.binding_counts.get_or_init(|| {
            let mut counts = Map::default();
            for &node in &self.nodes {
                if matches!(
                    node.kind(),
                    Kind::VariableDeclaration
                        | Kind::Parameter
                        | Kind::FunctionDeclaration
                        | Kind::ImportClause
                        | Kind::ImportSpecifier
                        | Kind::NamespaceImport
                        | Kind::ImportEqualsDeclaration
                ) && let Some(name) = node.name()
                {
                    each_bound_name(name, &mut |name| *counts.entry(name).or_default() += 1);
                }
            }
            counts
        })
    }

    pub fn is_bound_once(&self, name: &str) -> bool {
        self.binding_counts().get(name) == Some(&1)
    }

    /// Names whose value the file writes to, directly or through another name for it.
    pub fn is_mutated(&self, name: &str) -> bool {
        self.mutated_bindings
            .get_or_init(|| mutated_bindings(&self.nodes))
            .contains(name)
    }
}

fn script_kind(path: &str) -> ScriptKind {
    match path.rsplit('.').next() {
        Some("tsx") => ScriptKind::TSX,
        Some("jsx") => ScriptKind::JSX,
        Some("js" | "mjs" | "cjs") => ScriptKind::JS,
        _ => ScriptKind::TS,
    }
}

/// An import declaration with a literal module name.
pub struct Import {
    pub statement: Node,
    pub module: &'static str,
    pub clause: Option<Node>,
}

impl Import {
    fn of(statement: Node) -> Option<Self> {
        if !is_import_declaration(statement) {
            return None;
        }
        let module = statement.module_specifier()?;
        is_string_literal(module).then(|| Self {
            statement,
            module: module.txt(),
            clause: statement.import_clause(),
        })
    }

    pub fn is_type_only(&self) -> bool {
        self.clause.is_some_and(|clause| clause.is_type_only())
    }

    fn bindings(&self) -> Option<Node> {
        self.clause?.as_import_clause().named_bindings()
    }

    pub fn default_name(&self) -> Option<&'static str> {
        self.clause?.name().map(NodeExt::txt)
    }

    pub fn namespace(&self) -> Option<&'static str> {
        self.bindings()
            .filter(|bindings| is_namespace_import(*bindings))
            .and_then(NodeExt::name_node)
            .map(NodeExt::txt)
    }

    pub fn names(&self) -> impl Iterator<Item = ImportedName> {
        self.bindings()
            .filter(|bindings| tsrs_ast::is_named_imports(*bindings))
            .map_or(&[][..], |bindings| bindings.get().elements())
            .iter()
            .filter_map(|&node| {
                let local = node.name()?;
                Some(ImportedName {
                    node,
                    imported: node.property_name().unwrap_or(local).txt(),
                    local: local.txt(),
                })
            })
    }

    pub fn value_names(&self) -> impl Iterator<Item = ImportedName> {
        self.names()
            .filter(|name| !self.is_type_only() && !name.node.is_type_only())
    }
}

pub struct ImportedName {
    pub node: Node,
    pub imported: &'static str,
    pub local: &'static str,
}

/// From where on a name that is bound once holds what a rule looks for.
#[derive(Default)]
pub struct Provenance(Map<&'static str, u32>);

impl Provenance {
    /// Whether this moved the start forward.
    pub fn set(&mut self, tree: &Tree, name: &'static str, position: u32) -> bool {
        if !tree.is_bound_once(name) || self.0.get(name).is_some_and(|&known| known <= position) {
            return false;
        }
        self.0.insert(name, position);
        true
    }

    pub fn holds(&self, name: &str, at: u32) -> bool {
        self.0.get(name).is_some_and(|&from| from <= at)
    }

    pub fn holds_unbound(&mut self, name: &'static str) {
        self.0.insert(name, 0);
    }
}

pub fn identifier_name(node: Node) -> Option<&'static str> {
    is_identifier(node).then(|| node.txt())
}

/// The name an expression refers to by itself.
pub fn referenced_name(expression: Node) -> Option<&'static str> {
    identifier_name(unwrap_expression(expression))
}

/// The receiver and member name of `receiver.member` or `receiver["member"]`.
pub fn member_access(expression: Node) -> Option<(Node, &'static str)> {
    let access = unwrap_expression(expression);
    if is_property_access_expression(access) {
        return Some((access.inner(), access.name()?.txt()));
    }
    if is_element_access_expression(access) && is_string_literal(element_argument(access)) {
        return Some((access.inner(), element_argument(access).txt()));
    }
    None
}

pub fn callee(call: Node) -> Node {
    call.inner()
}

pub fn is_async(function: Node) -> bool {
    function.modifier_flags().intersects(ModifierFlags::Async)
}

/// The name and value of a declaration such as `const name = value`.
pub fn named_value(node: Node) -> Option<(&'static str, Node)> {
    if !is_variable_declaration(node) {
        return None;
    }
    Some((identifier_name(node.name()?)?, node.initializer()?))
}

/// The name and value of an assignment such as `name = value`.
pub fn assigned_value(node: Node) -> Option<(&'static str, Node)> {
    is_assignment(node)
        .then(|| Some((identifier_name(left(node))?, right(node))))
        .flatten()
}

pub fn is_any_assignment(node: Node) -> bool {
    is_binary_expression(node) && tsrs_ast::is_assignment_operator(operator(node))
}

pub fn unary_operand(node: Node) -> Option<(Kind, Node)> {
    match node.kind() {
        Kind::PrefixUnaryExpression => {
            let unary = node.as_prefix_unary_expression();
            Some((unary.operator, unary.operand))
        }
        Kind::PostfixUnaryExpression => {
            let unary = node.as_postfix_unary_expression();
            Some((unary.operator, unary.operand))
        }
        _ => None,
    }
}

/// Text that names a member without evaluating it.
pub fn static_name(name: Node) -> Option<&'static str> {
    (is_identifier(name) || is_string_literal_like(name) || is_numeric_literal(name))
        .then(|| name.txt())
}

pub fn each_bound_name(name: Node, visit: &mut dyn FnMut(&'static str)) {
    if is_identifier(name) {
        visit(name.txt());
        return;
    }
    if !is_object_binding_pattern(name) && !is_array_binding_pattern(name) {
        return;
    }
    for element in name.get().elements() {
        if let Some(name) = element.name() {
            each_bound_name(name, visit);
        }
    }
}

/// Whether the node or one below it passes, in source order up to the first that does.
pub fn any_written_node(node: Node, test: &mut dyn FnMut(Node) -> bool) -> bool {
    let from_jsdoc = node.is_from_jsdoc();
    if from_jsdoc && is_type_node(node) {
        return false;
    }
    (!from_jsdoc && test(node)) || any_child(node, |child| any_written_node(child, test))
}

/// Drops the extension of a script file.
pub fn without_extension(module: &str) -> &str {
    let Some((stem, extension)) = module.rsplit_once('.') else {
        return module;
    };
    let dialect = extension.strip_prefix(['c', 'm']).unwrap_or(extension);
    if matches!(dialect, "js" | "jsx" | "ts" | "tsx") {
        stem
    } else {
        module
    }
}

fn mutation_root(expression: Node) -> Option<&'static str> {
    let mut current = unwrap_expression(expression);
    while is_property_access_expression(current) || is_element_access_expression(current) {
        current = unwrap_expression(current.inner());
    }
    identifier_name(current)
}

fn mutated_name(node: Node) -> Option<&'static str> {
    if is_any_assignment(node) {
        return if assigned_value(node).is_some() {
            None
        } else {
            mutation_root(left(node))
        };
    }
    if let Some((_, operand)) = unary_operand(node) {
        return mutation_root(operand);
    }
    if !is_call_expression(node) {
        return None;
    }
    let (receiver, method) = member_access(callee(node))?;
    let writes_first_argument = matches!(
        (referenced_name(receiver)?, method),
        ("Object", "assign" | "defineProperty") | ("Reflect", "set" | "defineProperty")
    );
    let target = node.get().arguments().first()?;
    (writes_first_argument && !is_spread_element(*target))
        .then(|| mutation_root(*target))
        .flatten()
}

fn mutated_bindings(nodes: &[Node]) -> Set<&'static str> {
    let mut mutated: Set<&'static str> = nodes
        .iter()
        .filter_map(|&node| mutated_name(node))
        .collect();
    let aliases: Vec<(&str, &str)> = nodes
        .iter()
        .filter_map(|&node| named_value(node))
        .filter_map(|(name, value)| Some((name, mutation_root(value)?)))
        .collect();
    let mut changed = true;
    while changed {
        changed = false;
        for &(alias, source) in &aliases {
            if mutated.contains(alias) != mutated.contains(source) {
                mutated.extend([alias, source]);
                changed = true;
            }
        }
    }
    mutated
}

fn member_name(name: Node) -> Option<&'static str> {
    (is_identifier(name) || is_string_literal(name) || is_numeric_literal(name)).then(|| name.txt())
}

fn declared_name(node: Node) -> Option<&'static str> {
    node.name().and_then(member_name)
}

fn variable_name(node: Node) -> Option<&'static str> {
    is_variable_declaration(node)
        .then(|| identifier_name(node.name()?))
        .flatten()
}

fn property_path(property: Node) -> Option<String> {
    let name = declared_name(property)?;
    let object = property
        .parent()
        .filter(|parent| is_object_literal_expression(*parent));
    match object.and_then(object_path) {
        Some(owner) => Some(format!("{owner}.{name}")),
        None => Some(name.to_owned()),
    }
}

fn object_path(object: Node) -> Option<String> {
    let parent = object.parent()?;
    if let Some(name) = variable_name(parent) {
        return Some(name.to_owned());
    }
    if is_property_assignment(parent) {
        return property_path(parent);
    }
    is_property_declaration(parent)
        .then(|| declared_name(parent).map(str::to_owned))
        .flatten()
}

fn callback_part(function: Node) -> Option<String> {
    let parent = function.up();
    if let Some(name) = variable_name(parent) {
        return Some(name.to_owned());
    }
    if is_property_declaration(parent) {
        return declared_name(parent).map(str::to_owned);
    }
    if is_property_assignment(parent) {
        return property_path(parent);
    }
    if is_call_expression(parent)
        && let Some(index) = parent
            .get()
            .arguments()
            .iter()
            .position(|argument| *argument == function)
        && let Some(called) = called_name(callee(parent))
    {
        return Some(format!("{called}.<callback@{}>", index + 1));
    }
    let owner = function.ancestors().find(|owner| {
        !matches!(
            owner.kind(),
            Kind::CallExpression
                | Kind::PropertyAccessExpression
                | Kind::ElementAccessExpression
                | Kind::ParenthesizedExpression
        )
    });
    Some(match owner.and_then(variable_name) {
        Some(name) => format!("{name}.<callback>"),
        None => "<callback>".to_owned(),
    })
}

pub fn called_name(callee: Node) -> Option<&'static str> {
    if is_property_access_expression(callee) {
        return callee.name().map(NodeExt::txt);
    }
    identifier_name(callee)
}

fn symbol_part(node: Node) -> Option<String> {
    let name = match node.kind() {
        Kind::MethodDeclaration | Kind::GetAccessor | Kind::SetAccessor => {
            Some(declared_name(node).unwrap_or("<computed-method>"))
        }
        Kind::Constructor => Some("constructor"),
        Kind::FunctionDeclaration | Kind::ClassDeclaration => node.name().map(NodeExt::txt),
        Kind::ClassExpression => match node.name() {
            Some(name) => Some(name.txt()),
            None => node.parent().and_then(variable_name),
        },
        Kind::FunctionExpression | Kind::ArrowFunction => return callback_part(node),
        _ => None,
    };
    name.map(str::to_owned)
}

fn symbol_path(node: Node, part: impl Fn(Node) -> Option<String>) -> String {
    let mut parts: Vec<String> = node.ancestors().filter_map(part).collect();
    if parts.is_empty() {
        return "<module>".to_owned();
    }
    parts.reverse();
    parts.join(".")
}

/// Numbers the callbacks whose symbol paths would be equal.
fn number_equal_callbacks(nodes: &[Node]) -> Map<Node, String> {
    let mut groups: Map<String, Vec<Node>> = Map::default();
    for &node in nodes {
        if is_function_value(node)
            && let Some(body) = node.body()
        {
            groups
                .entry(symbol_path(body, symbol_part))
                .or_default()
                .push(node);
        }
    }
    let mut numbered = Map::default();
    for group in groups.values().filter(|group| group.len() > 1) {
        for (index, &node) in group.iter().enumerate() {
            let part = callback_part(node).unwrap_or_else(|| "<callback>".to_owned());
            numbered.insert(node, format!("{part}@{}", index + 1));
        }
    }
    numbered
}
