//! Where the value of a symbol comes from and whether anything changes it.

use crate::cx::Cx;
use crate::identity::identity_matches;
use crate::model::CompatibilitySink;
use crate::model::SymbolIdentity;
use crate::ts::*;
use crate::types::declaration_name;

#[derive(Clone, Copy)]
pub struct SymbolSource {
    pub position: u32,
    pub expression: Node,
}

enum Selector {
    Index(usize),
    Name(&'static str),
}

pub struct SelectedProperty {
    pub receiver: Node,
    pub name: &'static str,
}

/// The receiver and name of `receiver.name` or `receiver["name"]`.
pub fn selected_property(expression: Node) -> Option<SelectedProperty> {
    let value = unwrap_expression(expression);
    if is_property_access_expression(value) {
        return Some(SelectedProperty {
            receiver: value.inner(),
            name: value.name()?.txt(),
        });
    }
    if !is_element_access_expression(value) {
        return None;
    }
    let argument = element_argument(value);
    is_string_literal_like(argument).then(|| SelectedProperty {
        receiver: value.inner(),
        name: argument.txt(),
    })
}

pub fn root_identifier(expression: Node) -> Option<Node> {
    let mut current = unwrap_expression(expression);
    while is_property_access_expression(current) || is_element_access_expression(current) {
        current = unwrap_expression(current.inner());
    }
    is_identifier(current).then_some(current)
}

/// The text of a property name that is written out rather than computed.
pub fn property_name_text(name: Node) -> Option<&'static str> {
    (is_identifier(name) || is_string_literal_like(name) || is_numeric_literal(name))
        .then(|| name.txt())
}

fn literal_name(name: Node) -> Option<&'static str> {
    (is_identifier(name) || is_string_literal(name) || is_numeric_literal(name)).then(|| name.txt())
}

/// Whether the declaration belongs to a `const` statement.
pub fn is_const_variable(declaration: Node) -> bool {
    is_variable_declaration(declaration) && declaration.is_const_declared()
}

fn select_property(object: Node, name: &str) -> Option<Node> {
    let property = object.properties().iter().copied().find(|property| {
        (is_property_assignment(*property) || is_shorthand_property_assignment(*property))
            && property.name().and_then(literal_name) == Some(name)
    })?;
    if is_property_assignment(property) {
        property.initializer()
    } else {
        property.name()
    }
}

fn select_element(array: Node, index: usize) -> Option<Node> {
    let element = array.elements().get(index).copied()?;
    (!is_omitted_expression(element) && !is_spread_element(element)).then_some(element)
}

impl Cx<'_> {
    pub fn expression_symbol(&mut self, expression: Node) -> Option<Symbol> {
        let value = unwrap_expression(expression);
        if !is_identifier(value) {
            return None;
        }
        self.canonical_symbol_at(value)
    }

    /// The symbol an identifier reads, looking through shorthand properties.
    pub fn value_symbol(&mut self, identifier: Node) -> Option<Symbol> {
        let parent = identifier.up();
        if is_shorthand_property_assignment(parent) {
            return self.shorthand_value_symbol(parent);
        }
        self.symbol_at(identifier)
    }

    /// The expression a destructured name reads, followed as far as its literals allow.
    pub fn binding_element_source(&mut self, element: Node) -> Option<Node> {
        let mut selectors: Vec<Selector> = Vec::new();
        let mut current = element;
        loop {
            let pattern = current.parent()?;
            if is_object_binding_pattern(pattern) {
                let name = current.property_name().or_else(|| current.name())?;
                selectors.push(Selector::Name(literal_name(name)?));
            } else if is_array_binding_pattern(pattern) {
                let index = pattern
                    .elements()
                    .iter()
                    .position(|item| *item == current)?;
                selectors.push(Selector::Index(index));
            } else {
                return None;
            }
            let owner = pattern.parent()?;
            if is_binding_element(owner) {
                current = owner;
                continue;
            }
            if !is_variable_declaration(owner) {
                return None;
            }
            selectors.reverse();
            return Some(self.follow_selectors(owner.initializer()?, &selectors));
        }
    }

    fn follow_selectors(&mut self, initializer: Node, selectors: &[Selector]) -> Node {
        let mut source = initializer;
        let mut expanded: Set<Symbol> = Set::default();
        for selector in selectors {
            source = self.expand_identifier(source, &mut expanded);
            let selected = match *selector {
                Selector::Name(name) if is_object_literal_expression(source) => {
                    select_property(source, name)
                }
                Selector::Index(index) if is_array_literal_expression(source) => {
                    select_element(source, index)
                }
                _ => None,
            };
            match selected {
                Some(next) => source = next,
                None => return source,
            }
        }
        source
    }

    fn expand_identifier(&mut self, expression: Node, expanded: &mut Set<Symbol>) -> Node {
        let mut source = expression;
        while is_identifier(source) {
            let Some(symbol) = self.symbol_at(source) else {
                return source;
            };
            if !expanded.insert(symbol) {
                return source;
            }
            let initializer = symbol
                .declarations()
                .iter()
                .filter(|declaration| is_variable_declaration(**declaration))
                .find_map(|declaration| declaration.initializer());
            match initializer {
                Some(next) => source = next,
                None => return source,
            }
        }
        source
    }

    fn assignments(&mut self, file: SourceFile) -> &'static Map<Symbol, Vec<SymbolSource>> {
        if let Some(&known) = self.facts.assignments.get(&file) {
            return known;
        }
        let mut assignments: Map<Symbol, Vec<SymbolSource>> = Map::default();
        each_node(file.node(), &mut |node| {
            if !is_assignment(node) || !is_identifier(left(node)) {
                return;
            }
            if let Some(symbol) = self.symbol_at(left(node)) {
                let source = SymbolSource {
                    position: node.start(),
                    expression: right(node),
                };
                assignments.entry(symbol).or_default().push(source);
            }
        });
        for sources in assignments.values_mut() {
            sources.sort_by_key(|source| source.position);
        }
        let assignments: &'static _ = Box::leak(Box::new(assignments));
        self.facts.assignments.insert(file, assignments);
        assignments
    }

    fn declaration_source(&mut self, declaration: Node) -> Option<Node> {
        if is_variable_declaration(declaration) {
            return declaration.initializer();
        }
        if is_binding_element(declaration) {
            return self.binding_element_source(declaration);
        }
        None
    }

    /// The expression assigned to the symbol last before `identifier`, in source order.
    pub fn latest_symbol_source(&mut self, symbol: Symbol, identifier: Node) -> Option<Node> {
        let used_at = identifier.start();
        let mut latest: Option<SymbolSource> = None;
        for &declaration in symbol.declarations() {
            let Some(expression) = self.declaration_source(declaration) else {
                continue;
            };
            let position = declaration.start();
            if position < used_at {
                latest = Some(SymbolSource {
                    position,
                    expression,
                });
            }
        }
        let assignments = self.assignments(identifier.source_file()).get(&symbol);
        let assigned = assignments.and_then(|sources| {
            let before = sources.partition_point(|source| source.position < used_at);
            before.checked_sub(1).map(|index| sources[index])
        });
        match (latest, assigned) {
            (Some(declared), Some(assigned)) if assigned.position > declared.position => {
                Some(assigned.expression)
            }
            (Some(declared), _) => Some(declared.expression),
            (None, assigned) => assigned.map(|source| source.expression),
        }
    }

    /// The only expression the symbol can hold at `identifier`, when nothing reassigns it.
    pub fn stable_symbol_source(&mut self, symbol: Symbol, identifier: Node) -> Option<Node> {
        let file = identifier.source_file();
        if self.symbol_is_mutated(symbol, file) {
            return None;
        }
        let used_at = identifier.start();
        let assigned = self.assignments(file).get(&symbol);
        if assigned.is_some_and(|sources| sources.iter().any(|source| source.position < used_at)) {
            return None;
        }
        let mut sources: Vec<Node> = Vec::new();
        for &declaration in symbol.declarations() {
            if let Some(source) = self.declaration_source(declaration)
                && declaration.start() < used_at
            {
                sources.push(source);
            }
        }
        (sources.len() == 1).then(|| sources[0])
    }

    pub fn symbol_is_mutated(&mut self, symbol: Symbol, file: SourceFile) -> bool {
        let canonical = self.canonical_symbol(symbol);
        self.mutated_symbols(file).contains(&canonical)
    }

    fn mutated_symbols(&mut self, file: SourceFile) -> &'static Set<Symbol> {
        if let Some(&known) = self.facts.mutated.get(&file) {
            return known;
        }
        let mut mutations = Mutations::default();
        each_node(file.node(), &mut |node| mutations.visit(self, node));
        let mutated: &'static Set<Symbol> = Box::leak(Box::new(mutations.finish()));
        self.facts.mutated.insert(file, mutated);
        mutated
    }

    /// Whether a call resolves to the declaration that a compatibility output or logger names.
    pub fn output_identity_matches(
        &mut self,
        sink: &CompatibilitySink,
        signature: Signature,
    ) -> bool {
        let Some(declaration) = signature.declaration() else {
            return false;
        };
        match sink {
            CompatibilitySink::External(identity) => {
                self.signature_comes_from(signature, &identity.package)
                    && declaration_name(Some(declaration)) == Some(identity.export_name.as_str())
            }
            CompatibilitySink::Local(identity) => self.is_local_declaration(identity, declaration),
        }
    }

    fn is_local_declaration(&mut self, identity: &SymbolIdentity, declaration: Node) -> bool {
        let file = file_path(declaration).to_lowercase();
        file.ends_with(&identity.module.to_lowercase())
            && identity_matches(identity, self.identity(declaration))
    }

    pub fn is_registered_formatter_call(&mut self, call: Node) -> bool {
        let signature = self.resolved_signature(call);
        let formatters = &self.ws.tagged_error_formatters;
        formatters
            .iter()
            .any(|formatter| self.output_identity_matches(formatter, signature))
    }

    pub fn contains_unformatted_tagged_error(&mut self, expression: Node) -> bool {
        self.walk_unformatted_error(expression, &mut Set::default())
    }

    fn walk_unformatted_error(&mut self, node: Node, seen: &mut Set<Symbol>) -> bool {
        if is_call_expression(node) && self.is_registered_formatter_call(node) {
            return false;
        }
        if is_expression(node) {
            let node_type = self.type_at(node);
            if self.type_is_tagged_error(node_type)
                || (!self.type_contains_result(node_type, node)
                    && self.type_contains_tagged_error(node_type, node))
            {
                return true;
            }
        }
        if is_identifier(node)
            && let Some(symbol) = self.value_symbol(node)
            && seen.insert(symbol)
            && let Some(source) = self.latest_symbol_source(symbol, node)
            && self.walk_unformatted_error(source, seen)
        {
            return true;
        }
        any_child(node, |child| self.walk_unformatted_error(child, seen))
    }
}

/// Symbols whose binding or object something in the file writes to.
#[derive(Default)]
struct Mutations {
    bindings: Set<Symbol>,
    objects: Set<Symbol>,
    aliases: Vec<(Symbol, Symbol)>,
}

impl Mutations {
    fn visit(&mut self, cx: &mut Cx, node: Node) {
        match node.kind() {
            Kind::VariableDeclaration => self.add_alias(cx, node),
            Kind::ForOfStatement | Kind::ForInStatement => {
                let target = node
                    .initializer()
                    .filter(|list| !is_variable_declaration_list(*list));
                if let Some(target) = target {
                    self.add_target(cx, target);
                }
            }
            Kind::BinaryExpression if tsrs_ast::is_assignment_operator(operator(node)) => {
                self.add_target(cx, left(node));
            }
            Kind::PrefixUnaryExpression | Kind::PostfixUnaryExpression => {
                self.add_unary(cx, node);
            }
            Kind::CallExpression => self.add_call(cx, node),
            _ => {}
        }
    }

    fn add_alias(&mut self, cx: &mut Cx, node: Node) {
        let Some(name) = node.name().filter(|name| is_identifier(*name)) else {
            return;
        };
        let Some(initializer) = node.initializer() else {
            return;
        };
        let source = root_identifier(initializer);
        let alias = cx.canonical_symbol_at(name);
        let source = source.and_then(|source| cx.canonical_symbol_at(source));
        if let (Some(alias), Some(source)) = (alias, source) {
            self.aliases.push((alias, source));
        }
    }

    fn add_value(&mut self, cx: &mut Cx, value: Node) {
        let Some(root) = root_identifier(value) else {
            return;
        };
        let Some(symbol) = cx.canonical_symbol_at(root) else {
            return;
        };
        let written = if is_identifier(value) {
            &mut self.bindings
        } else {
            &mut self.objects
        };
        written.insert(symbol);
    }

    fn add_target(&mut self, cx: &mut Cx, target: Node) {
        let value = unwrap_expression(target);
        if is_array_literal_expression(value) {
            for &element in value.elements() {
                if is_omitted_expression(element) {
                    continue;
                }
                let spread = is_spread_element(element);
                self.add_target(cx, if spread { element.inner() } else { element });
            }
            return;
        }
        if is_object_literal_expression(value) {
            for &property in value.properties() {
                self.add_property_target(cx, property);
            }
            return;
        }
        if is_assignment(value) {
            self.add_target(cx, left(value));
            return;
        }
        self.add_value(cx, value);
    }

    fn add_property_target(&mut self, cx: &mut Cx, property: Node) {
        if is_shorthand_property_assignment(property) {
            match cx.shorthand_value_symbol(property) {
                Some(symbol) => {
                    let canonical = cx.canonical_symbol(symbol);
                    self.bindings.insert(canonical);
                }
                None => self.add_value(cx, property.name().unwrap_or(property)),
            }
        }
        if is_property_assignment(property)
            && let Some(initializer) = property.initializer()
        {
            self.add_target(cx, initializer);
        }
        if is_spread_assignment(property) {
            self.add_target(cx, property.inner());
        }
    }

    fn add_unary(&mut self, cx: &mut Cx, node: Node) {
        let (operator, operand) = if is_prefix_unary_expression(node) {
            let unary = node.as_prefix_unary_expression();
            (unary.operator, unary.operand)
        } else {
            let unary = node.as_postfix_unary_expression();
            (unary.operator, unary.operand)
        };
        if matches!(operator, Kind::PlusPlusToken | Kind::MinusMinusToken) {
            self.add_value(cx, unwrap_expression(operand));
        }
    }

    fn add_call(&mut self, cx: &mut Cx, node: Node) {
        let Some(selected) = selected_property(node.inner()) else {
            return;
        };
        let receiver = unwrap_expression(selected.receiver);
        if !is_identifier(receiver) {
            return;
        }
        if !matches!(
            (receiver.txt(), selected.name),
            ("Object", "assign" | "defineProperty") | ("Reflect", "set" | "defineProperty")
        ) {
            return;
        }
        let Some(&target) = node.arguments().first() else {
            return;
        };
        if is_spread_element(target) {
            return;
        }
        let Some(root) = root_identifier(target) else {
            return;
        };
        if let Some(symbol) = cx.canonical_symbol_at(root) {
            self.objects.insert(symbol);
        }
    }

    fn finish(mut self) -> Set<Symbol> {
        let mut changed = true;
        while changed {
            changed = false;
            for &(alias, source) in &self.aliases {
                if self.objects.contains(&alias) == self.objects.contains(&source) {
                    continue;
                }
                self.objects.insert(alias);
                self.objects.insert(source);
                changed = true;
            }
        }
        self.bindings.extend(self.objects);
        self.bindings
    }
}
