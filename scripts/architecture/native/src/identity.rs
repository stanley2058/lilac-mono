use crate::cx::{Cx, SourceIndex};
use crate::model::{Finding, Location, SymbolIdentity};
use crate::paths::module_path;
use crate::ts::*;

pub struct NodeIdentity {
    pub module: String,
    /// The outermost callable or contract that holds the node.
    pub export_name: String,
    pub symbol_path: String,
}

pub fn identity_owns(owner: &SymbolIdentity, candidate: &NodeIdentity) -> bool {
    owner.module == candidate.module
        && candidate
            .symbol_path
            .strip_prefix(owner.export_name.as_str())
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('.'))
}

pub fn identity_matches(owner: &SymbolIdentity, candidate: &NodeIdentity) -> bool {
    owner.module == candidate.module && owner.export_name == candidate.symbol_path
}

pub fn expression_name(expression: Node) -> Option<&'static str> {
    if is_identifier(expression) {
        return Some(expression.txt());
    }
    if is_property_access_expression(expression) {
        return expression.name().map(NodeExt::txt);
    }
    if is_element_access_expression(expression) {
        let argument = element_argument(expression);
        return is_string_literal_like(argument).then(|| argument.txt());
    }
    if is_parenthesized_expression(expression) {
        return expression_name(expression.inner());
    }
    None
}

fn name_text(node: Node) -> String {
    node.name()
        .map(|name| name.source_text().to_owned())
        .unwrap_or_default()
}

fn variable_name(node: Node) -> Option<&'static str> {
    if !is_variable_declaration(node) {
        return None;
    }
    node.name()
        .filter(|name| is_identifier(*name))
        .map(NodeExt::txt)
}

fn object_literal_path(object: Node) -> Option<String> {
    let parent = object.parent()?;
    if let Some(name) = variable_name(parent) {
        return Some(name.to_owned());
    }
    if is_property_assignment(parent) {
        return Some(property_path(parent));
    }
    is_property_declaration(parent).then(|| name_text(parent))
}

fn property_path(property: Node) -> String {
    let name = name_text(property);
    let owner = property
        .parent()
        .filter(|parent| is_object_literal_expression(*parent))
        .and_then(object_literal_path);
    match owner {
        Some(owner) => format!("{owner}.{name}"),
        None => name,
    }
}

fn raw_callable_part(node: Node) -> Option<String> {
    match node.kind() {
        Kind::ClassDeclaration | Kind::ClassExpression => {
            let name = node.name().map(NodeExt::txt);
            let name = name.or_else(|| node.parent().and_then(variable_name));
            Some(name.unwrap_or("<class>").to_owned())
        }
        Kind::FunctionDeclaration => node.name().map(|name| name.txt().to_owned()),
        Kind::MethodDeclaration | Kind::GetAccessor | Kind::SetAccessor => Some(name_text(node)),
        Kind::Constructor => Some("constructor".to_owned()),
        Kind::ArrowFunction | Kind::FunctionExpression => Some(function_value_part(node)),
        _ => None,
    }
}

fn function_value_part(node: Node) -> String {
    if is_function_expression(node)
        && let Some(name) = node.name()
    {
        return name.txt().to_owned();
    }
    let parent = node.up();
    if let Some(name) = variable_name(parent) {
        return name.to_owned();
    }
    if is_property_declaration(parent) {
        return name_text(parent);
    }
    if is_property_assignment(parent) {
        return property_path(parent);
    }
    if is_call_expression(parent)
        && let Some(index) = parent
            .arguments()
            .iter()
            .position(|argument| *argument == node)
        && let Some(called) = expression_name(parent.inner())
    {
        return format!("{called}.<callback@{}>", index + 1);
    }
    let owner = node.ancestors().find(|owner| {
        !matches!(
            owner.kind(),
            Kind::CallExpression
                | Kind::PropertyAccessExpression
                | Kind::ElementAccessExpression
                | Kind::ParenthesizedExpression
        )
    });
    match owner.and_then(variable_name) {
        Some(name) => format!("{name}.<callback>"),
        None => "<callback>".to_owned(),
    }
}

fn joined_path(node: Node, part: impl Fn(Node) -> Option<String>) -> Vec<String> {
    let mut parts: Vec<String> = std::iter::once(node)
        .chain(node.ancestors())
        .take_while(|current| !is_source_file(*current))
        .filter_map(part)
        .filter(|part| !part.is_empty())
        .collect();
    parts.reverse();
    parts
}

pub fn path_or_module(parts: &[String]) -> String {
    if parts.is_empty() {
        "<module>".to_owned()
    } else {
        parts.join(".")
    }
}

/// Numbers the callables whose symbol paths would be equal.
pub fn number_equal_callables(nodes: impl IntoIterator<Item = Node>) -> Map<Node, String> {
    let mut groups: Map<String, Vec<Node>> = Map::default();
    for node in nodes {
        if is_function_value(node) && node.body().is_some() {
            let path = path_or_module(&joined_path(node, raw_callable_part));
            groups.entry(path).or_default().push(node);
        }
    }
    let mut numbered = Map::default();
    for group in groups.values().filter(|group| group.len() > 1) {
        for (index, &node) in group.iter().enumerate() {
            let part = raw_callable_part(node).unwrap_or_else(|| "<callback>".to_owned());
            numbered.insert(node, format!("{part}@{}", index + 1));
        }
    }
    numbered
}

/// The names of the callables and classes from the outermost one down to the node.
pub fn callable_path(node: Node, numbered: &Map<Node, String>) -> Vec<String> {
    joined_path(node, |current| {
        numbered
            .get(&current)
            .cloned()
            .or_else(|| raw_callable_part(current))
    })
}

impl Cx<'_> {
    pub fn canonical_path(&mut self, path: &str) -> &'static str {
        if let Some(&known) = self.facts.canonical_paths.get(path) {
            return known;
        }
        let canonical: &'static str = self.shared.program.host().fs().realpath(path).leak();
        self.facts
            .canonical_paths
            .insert(path.to_owned(), canonical);
        canonical
    }

    pub fn source_index(&mut self, file: SourceFile) -> &'static SourceIndex {
        if let Some(&known) = self.facts.source_indexes.get(&file) {
            return known;
        }
        let index: &'static SourceIndex = Box::leak(Box::new(index_source(file)));
        self.facts.source_indexes.insert(file, index);
        index
    }

    fn disambiguated_parts(&mut self, file: SourceFile) -> &'static Map<Node, String> {
        if let Some(&known) = self.facts.callable_parts.get(&file) {
            return known;
        }
        let mut nodes = Vec::new();
        each_node(file.node(), &mut |node| nodes.push(node));
        let parts: &'static Map<Node, String> = Box::leak(Box::new(number_equal_callables(nodes)));
        self.facts.callable_parts.insert(file, parts);
        parts
    }

    pub fn identity(&mut self, node: impl NodeExt) -> &'static NodeIdentity {
        self.identity_in(node, self.root)
    }

    pub fn identity_in(&mut self, node: impl NodeExt, root: &'static str) -> &'static NodeIdentity {
        let node = node.node();
        if let Some(&known) = self.facts.identities.get(&(root, node)) {
            return known;
        }
        let disambiguated = self.disambiguated_parts(node.source_file());
        let parts = callable_path(node, disambiguated);
        let contract = signature_contract_path(node);
        let declared = (is_interface_declaration(node) || is_type_alias_declaration(node))
            .then(|| node.name().map(|name| name.txt().to_owned()))
            .flatten();
        let module = "<module>".to_owned();
        let export_name = parts
            .first()
            .cloned()
            .or_else(|| {
                contract
                    .as_ref()
                    .and_then(|path| path.split('.').next().map(str::to_owned))
            })
            .or_else(|| declared.clone())
            .unwrap_or_else(|| module.clone());
        let symbol_path = (!parts.is_empty())
            .then(|| parts.join("."))
            .or(contract)
            .or(declared)
            .unwrap_or(module);
        let identity: &'static NodeIdentity = Box::leak(Box::new(NodeIdentity {
            module: module_path(root, file_path(node)),
            export_name,
            symbol_path,
        }));
        self.facts.identities.insert((root, node), identity);
        identity
    }

    pub fn parameter_contract_identity(
        &mut self,
        parameter: Node,
    ) -> Option<&'static NodeIdentity> {
        let signature = parameter.up();
        is_contract_signature(signature).then(|| self.identity(signature))
    }
}

fn is_contract_signature(node: Node) -> bool {
    matches!(
        node.kind(),
        Kind::MethodSignature | Kind::CallSignature | Kind::FunctionType
    )
}

fn signature_contract_path(node: Node) -> Option<String> {
    if !is_contract_signature(node) {
        return None;
    }
    let container = node
        .ancestors()
        .find(|owner| is_interface_declaration(*owner) || is_type_alias_declaration(*owner))?;
    let member = if is_method_signature_declaration(node) {
        name_text(node)
    } else if is_function_type_node(node) && is_property_signature_declaration(node.up()) {
        name_text(node.up())
    } else {
        "<call>".to_owned()
    };
    Some(format!("{}.{member}", container.name()?.txt()))
}

fn index_source(file: SourceFile) -> SourceIndex {
    let mut index = SourceIndex {
        aliases: Vec::new(),
        calls: Vec::new(),
    };
    each_node(file.node(), &mut |node| {
        if is_call_expression(node) {
            index.calls.push(node);
            return;
        }
        let source = match node.kind() {
            Kind::ImportSpecifier => {
                let imported = node.property_name().or_else(|| node.name());
                imported.map(NodeExt::txt)
            }
            Kind::VariableDeclaration | Kind::PropertyAssignment => {
                node.initializer().and_then(expression_name)
            }
            Kind::BindingElement => node
                .property_name()
                .filter(|name| is_identifier(*name) || is_string_literal(*name))
                .map(NodeExt::txt),
            Kind::BinaryExpression if is_assignment(node) => expression_name(right(node)),
            _ => None,
        };
        let target = if is_binary_expression(node) {
            Some(left(node))
        } else {
            node.name()
        };
        if let (Some(source), Some(target)) = (source, target)
            && is_identifier(target)
            && !source.is_empty()
        {
            index.aliases.push((source, target.txt()));
        }
    });
    index
}

pub fn finding(
    cx: &mut Cx,
    rule: &'static str,
    node: Node,
    message: String,
    suggestion: String,
) -> Finding {
    let owner = cx.identity(node);
    let file = node.source_file();
    let (line, column) =
        tsrs_scanner::get_ecma_line_and_utf16_character_of_position(file.get(), node.start());
    Finding {
        rule: rule.to_owned(),
        workspace: cx.ws.name.clone(),
        message,
        suggestion,
        identity: format!("{}#{}", owner.module, owner.symbol_path),
        location: Location {
            file: cx.module_of(node),
            line: line + 1,
            column: column as usize + 1,
        },
        span: (node.start(), node.stop()),
    }
}
