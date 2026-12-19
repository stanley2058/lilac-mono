//! Maps keyed by closed literal unions must be checked as exhaustive by the compiler.

use crate::cx::Cx;
use crate::ownership::{LiteralDomain, combined_type_nodes};
use crate::symbols::property_name_text;
use crate::ts::*;

/// Type nodes that an object literal has to satisfy, and those it is asserted to have.
#[derive(Default)]
struct Contracts {
    checked: Vec<Node>,
    asserted: Vec<Node>,
}

/// The object literal behind an expression.
struct MapResolution {
    object: Node,
    contracts: Contracts,
}

fn property_name_for_literal_key(key: &str) -> Option<&str> {
    key.split_once(':').map(|(_, name)| name)
}

fn property_signature_type(members: &[Node], property_name: &str) -> Option<Node> {
    members
        .iter()
        .filter(|member| is_property_signature_declaration(**member))
        .find_map(|member| {
            let declared = member.written_type()?;
            (property_name_text(member.name()?) == Some(property_name)).then_some(declared)
        })
}

fn is_initialized_declaration(node: Node) -> bool {
    matches!(
        node.kind(),
        Kind::VariableDeclaration | Kind::PropertyDeclaration | Kind::PropertyAssignment
    ) && !is_declaration_file_name(file_path(node))
        && node.initializer().is_some()
}

impl Cx<'_> {
    fn map_resolution_from_expression(
        &mut self,
        expression: Node,
        seen_symbols: &mut Set<Symbol>,
    ) -> Option<MapResolution> {
        match expression.kind() {
            Kind::ParenthesizedExpression => {
                self.map_resolution_from_expression(expression.inner(), seen_symbols)
            }
            Kind::SatisfiesExpression => {
                let mut resolution =
                    self.map_resolution_from_expression(expression.inner(), seen_symbols)?;
                resolution
                    .contracts
                    .checked
                    .extend(expression.written_type());
                Some(resolution)
            }
            Kind::AsExpression | Kind::TypeAssertionExpression => {
                let mut resolution =
                    self.map_resolution_from_expression(expression.inner(), seen_symbols)?;
                resolution
                    .contracts
                    .asserted
                    .extend(expression.written_type());
                Some(resolution)
            }
            Kind::ObjectLiteralExpression => Some(MapResolution {
                object: expression,
                contracts: Contracts::default(),
            }),
            _ => self.map_resolution_from_symbol(expression, seen_symbols),
        }
    }

    fn map_resolution_from_symbol(
        &mut self,
        expression: Node,
        seen_symbols: &mut Set<Symbol>,
    ) -> Option<MapResolution> {
        let name = match expression.kind() {
            Kind::Identifier => expression,
            Kind::PropertyAccessExpression => expression.name()?,
            Kind::ElementAccessExpression => {
                Some(element_argument(expression)).filter(|name| is_string_literal_like(*name))?
            }
            _ => return None,
        };
        let symbol = self.canonical_symbol_at(name)?;
        if !seen_symbols.insert(symbol) {
            return None;
        }
        let declaration = symbol
            .declarations()
            .iter()
            .copied()
            .find(|declaration| is_initialized_declaration(*declaration))?;
        let mut resolution =
            self.map_resolution_from_expression(declaration.initializer()?, seen_symbols)?;
        if !is_property_assignment(declaration) {
            resolution
                .contracts
                .checked
                .extend(declaration.written_type());
        }
        Some(resolution)
    }

    fn domains_in_type_node(&mut self, node: Node) -> Vec<LiteralDomain> {
        let mut domains = Vec::new();
        self.collect_domains(node, &mut Set::default(), &mut domains);
        domains
    }

    fn collect_domains(
        &mut self,
        node: Node,
        seen_aliases: &mut Set<Symbol>,
        domains: &mut Vec<LiteralDomain>,
    ) {
        if is_type_node(node) {
            domains.extend(self.type_node_domain(node));
        }
        if is_type_reference_node(node)
            && let Some(symbol) =
                self.canonical_symbol_at(node.as_type_reference_node().type_name())
            && seen_aliases.insert(symbol)
        {
            for declaration in symbol.declarations() {
                if is_type_alias_declaration(*declaration)
                    && let Some(aliased) = declaration.written_type()
                {
                    self.collect_domains(aliased, seen_aliases, domains);
                }
            }
        }
        each_child(node, |child| {
            self.collect_domains(child, seen_aliases, domains);
        });
    }

    fn type_node_domain(&mut self, node: Node) -> Option<LiteralDomain> {
        let node_type = self.type_from_type_node(node);
        if let Some(domain) = self.literal_domain(node_type, node_type, false) {
            return Some(domain);
        }
        let owned = self.is_project_declaration(node)
            && self.type_node_is_project_owned(node, &mut Set::default());
        if !owned {
            return None;
        }
        self.literal_domain(node_type, node_type, true)
    }

    /// Whether a contract has an accepted property for every member of the domain.
    fn every_domain_property(
        &mut self,
        type_node: Node,
        domain: &LiteralDomain,
        accepts: impl Fn(Symbol) -> bool,
    ) -> bool {
        let contract = self.type_from_type_node(type_node);
        domain.keys.iter().all(|(key, _)| {
            property_name_for_literal_key(key)
                .and_then(|name| self.property(contract, name))
                .is_some_and(&accepts)
        })
    }

    fn type_node_has_domain_properties(&mut self, type_node: Node, domain: &LiteralDomain) -> bool {
        self.every_domain_property(type_node, domain, |_| true)
    }

    fn type_node_requires_domain(&mut self, type_node: Node, domain: &LiteralDomain) -> bool {
        self.every_domain_property(type_node, domain, |property| {
            !property.flags().intersects(SymbolFlags::Optional)
        })
    }

    fn type_node_is_map_contract(&mut self, node: Node, seen_aliases: &mut Set<Symbol>) -> bool {
        if is_mapped_type_node(node) {
            return true;
        }
        if is_parenthesized_type_node(node) || is_type_operator_node(node) {
            return node
                .written_type()
                .is_some_and(|inner| self.type_node_is_map_contract(inner, seen_aliases));
        }
        if let Some(members) = combined_type_nodes(node) {
            return members
                .iter()
                .any(|member| self.type_node_is_map_contract(*member, seen_aliases));
        }
        if !is_type_reference_node(node) {
            return false;
        }
        let name = node.as_type_reference_node().type_name();
        if is_identifier(name) && name.txt() == "Record" {
            return true;
        }
        if node
            .type_arguments()
            .iter()
            .any(|argument| self.type_node_is_map_contract(*argument, seen_aliases))
        {
            return true;
        }
        let Some(symbol) = self.canonical_symbol_at(name) else {
            return false;
        };
        if !seen_aliases.insert(symbol) {
            return false;
        }
        symbol.declarations().iter().any(|declaration| {
            is_type_alias_declaration(*declaration)
                && self.is_project_declaration(*declaration)
                && declaration
                    .written_type()
                    .is_some_and(|aliased| self.type_node_is_map_contract(aliased, seen_aliases))
        })
    }

    fn type_node_matches_domain(&mut self, type_node: Node, domain: &LiteralDomain) -> bool {
        self.domains_in_type_node(type_node)
            .iter()
            .any(|candidate| {
                candidate.keys.len() == domain.keys.len()
                    && candidate.keys.iter().all(|key| domain.keys.contains(key))
            })
    }

    fn map_is_compiler_checked(&mut self, contracts: &Contracts, domain: &LiteralDomain) -> bool {
        if contracts
            .asserted
            .iter()
            .any(|type_node| self.type_node_matches_domain(*type_node, domain))
        {
            return false;
        }
        contracts.checked.iter().any(|type_node| {
            self.type_node_matches_domain(*type_node, domain)
                && self.type_node_requires_domain(*type_node, domain)
        })
    }

    fn analyze_closed_union_map(&mut self, resolution: &MapResolution, domain: &LiteralDomain) {
        let object = resolution.object;
        let file = self.canonical_path(file_path(object));
        let key = format!("{file}:{}", object.start());
        if self.facts.reported_maps.contains(&key)
            || self.map_is_compiler_checked(&resolution.contracts, domain)
        {
            return;
        }
        self.facts.reported_maps.insert(key);
        self.report(
            "architecture/closed-union-map-exhaustiveness",
            object,
            "Map keyed by a project-owned closed union is not compiler-checked as exhaustive.",
            "Declare or satisfy a required mapped type such as Record<Union, Value>; do not use Partial, a broad index signature, or a type assertion.",
        );
    }

    fn property_type_node_in_contract(
        &mut self,
        contract: Node,
        property_name: &str,
        seen_symbols: &mut Set<Symbol>,
    ) -> Option<Node> {
        if is_parenthesized_type_node(contract) || is_type_operator_node(contract) {
            let inner = contract.written_type()?;
            return self.property_type_node_in_contract(inner, property_name, seen_symbols);
        }
        if let Some(members) = combined_type_nodes(contract) {
            return members.iter().find_map(|member| {
                self.property_type_node_in_contract(*member, property_name, seen_symbols)
            });
        }
        if is_type_literal_node(contract) {
            return property_signature_type(contract.members(), property_name);
        }
        if !is_type_reference_node(contract) {
            return None;
        }
        let symbol = self.canonical_symbol_at(contract.as_type_reference_node().type_name())?;
        if !seen_symbols.insert(symbol) {
            return None;
        }
        symbol
            .declarations()
            .iter()
            .find_map(|declaration| match declaration.kind() {
                Kind::TypeAliasDeclaration => self.property_type_node_in_contract(
                    declaration.written_type()?,
                    property_name,
                    seen_symbols,
                ),
                Kind::InterfaceDeclaration => {
                    property_signature_type(declaration.members(), property_name)
                }
                _ => None,
            })
    }

    /// Follows property names through a contract. `path` starts with the innermost name.
    fn select_property_contract_path(&mut self, root: Node, path: &[&str]) -> Option<Node> {
        path.iter().rev().try_fold(root, |contract, name| {
            self.property_type_node_in_contract(contract, name, &mut Set::default())
        })
    }

    /// What the objects around a property say about the property's own value.
    fn nested_property_contracts(&mut self, node: Node) -> Contracts {
        let mut contracts = Contracts::default();
        let mut path: Vec<&'static str> = Vec::new();
        let mut property = node;
        loop {
            let name = property.name().and_then(property_name_text);
            let Some(name) = name.filter(|name| !name.is_empty()) else {
                return contracts;
            };
            path.push(name);
            let expression = self.add_wrapper_contracts(property.up(), &path, &mut contracts);
            let owner = expression.up();
            let initializes = matches!(
                owner.kind(),
                Kind::PropertyAssignment | Kind::VariableDeclaration | Kind::PropertyDeclaration
            ) && owner.initializer() == Some(expression);
            if !initializes {
                return contracts;
            }
            if is_property_assignment(owner) {
                property = owner;
                continue;
            }
            let selected = owner
                .written_type()
                .and_then(|root| self.select_property_contract_path(root, &path));
            contracts.checked.extend(selected);
            return contracts;
        }
    }

    /// Adds the contracts of the parentheses and assertions around an object, and returns the
    /// outermost of them.
    fn add_wrapper_contracts(
        &mut self,
        object: Node,
        path: &[&str],
        contracts: &mut Contracts,
    ) -> Node {
        let mut expression = object;
        loop {
            let wrapper = expression.up();
            let group = match wrapper.kind() {
                Kind::ParenthesizedExpression => None,
                Kind::SatisfiesExpression => Some(&mut contracts.checked),
                Kind::AsExpression | Kind::TypeAssertionExpression => Some(&mut contracts.asserted),
                _ => return expression,
            };
            if let Some(group) = group
                && let Some(root) = wrapper.written_type()
            {
                group.extend(self.select_property_contract_path(root, path));
            }
            expression = wrapper;
        }
    }

    /// Judges the map that `map[key]` reads.
    pub fn analyze_indexed_closed_union_map(&mut self, node: Node) {
        let Some(resolution) =
            self.map_resolution_from_expression(node.inner(), &mut Set::default())
        else {
            return;
        };
        if let Some(domain) = self.expression_domain(element_argument(node)) {
            self.analyze_closed_union_map(&resolution, &domain);
        }
    }

    /// Judges the map that a variable or property is declared with.
    pub fn analyze_declared_closed_union_map(&mut self, node: Node) {
        let Some(initializer) = node.initializer() else {
            return;
        };
        let Some(mut resolution) =
            self.map_resolution_from_expression(initializer, &mut Set::default())
        else {
            return;
        };
        let nested = if is_property_assignment(node) {
            self.nested_property_contracts(node)
        } else {
            Contracts {
                checked: node.written_type().into_iter().collect(),
                asserted: Vec::new(),
            }
        };
        let contracts = &mut resolution.contracts;
        contracts.checked.extend(nested.checked);
        contracts.asserted.extend(nested.asserted);
        let contracts = &resolution.contracts;
        for &contract in contracts.checked.iter().chain(&contracts.asserted) {
            if !self.type_node_is_map_contract(contract, &mut Set::default()) {
                continue;
            }
            for domain in self.domains_in_type_node(contract) {
                if self.type_node_has_domain_properties(contract, &domain) {
                    self.analyze_closed_union_map(&resolution, &domain);
                }
            }
        }
    }
}
