//! What a rule sees: one checker, the workspace under judgement, and the facts proved so far.

use std::sync::OnceLock;

use tsrs_compiler::Program;

use crate::identity::{NodeIdentity, finding};
use crate::model::{Analysis, Finding, PackageRoot, Policy, SymbolIdentity, Workspace};
use crate::paths::{ProductionFiles, matches_pattern};
use crate::symbols::SymbolSource;
use crate::ts::*;
use crate::types::{FlagFacts, PackageFacts};

pub type Fallible<T = ()> = Result<T, String>;

/// Functions whose unknown input a `better-result` capture produced. Calls anywhere in a workspace
/// decide this, so it is complete before any rule judges a file.
#[derive(Default)]
pub struct ResultBoundaries {
    pub catch_mappers: Set<Node>,
    pub match_handlers: Set<Node>,
}

/// One workspace program, shared by every checker that judges it.
pub struct Shared {
    pub policy: &'static Policy,
    pub analysis: &'static Analysis,
    pub root: &'static str,
    pub program: &'static Program,
    pub production: ProductionFiles,
    /// Production files in program order.
    pub files: Vec<SourceFile>,
    /// The module path of each of `files`.
    pub file_modules: Vec<String>,
    pub modules: Map<String, SourceFile>,
    /// Functions whose `catch` and `match` roles the first pass proved.
    pub callbacks: OnceLock<ResultBoundaries>,
    pub classifiers: OnceLock<Set<Node>>,
}

/// Facts that stay true for the life of one checker.
#[derive(Default)]
pub struct Facts {
    pub canonical_paths: Map<String, &'static str>,
    pub packages: Map<SourceFile, Option<&'static str>>,
    pub modules: Map<String, &'static Map<String, SourceFile>>,
    pub declarations: Map<(String, String), &'static Map<String, Vec<Node>>>,
    pub identities: Map<(&'static str, Node), &'static NodeIdentity>,
    pub callable_parts: Map<SourceFile, &'static Map<Node, String>>,
    pub source_indexes: Map<SourceFile, &'static SourceIndex>,
    pub assignments: Map<SourceFile, &'static Map<Symbol, Vec<SymbolSource>>>,
    pub mutated: Map<SourceFile, &'static Set<Symbol>>,
    pub flags: Map<(Option<Node>, u32), FlagFacts>,
    pub package_types: Map<(Option<Node>, &'static [&'static str]), PackageFacts>,
    pub reported_predicates: Set<String>,
    pub reported_contracts: Set<String>,
    pub reported_decoders: Set<String>,
    pub reported_maps: Set<String>,
}

pub struct SourceIndex {
    /// Names that stand for other names, as `(source, target)`.
    pub aliases: Vec<(&'static str, &'static str)>,
    pub calls: Vec<Node>,
}

pub struct Cx<'c> {
    pub c: &'c mut Checker,
    pub shared: &'static Shared,
    pub ws: &'static Workspace,
    /// The workspace directory, as `workspaceRoot`.
    pub root: &'static str,
    pub package_roots: &'static [PackageRoot],
    pub facts: Facts,
    pub findings: Vec<Finding>,
}

impl Cx<'_> {
    pub fn report(
        &mut self,
        rule: &'static str,
        node: Node,
        message: impl Into<String>,
        suggestion: impl Into<String>,
    ) {
        let finding = finding(self, rule, node, message.into(), suggestion.into());
        self.findings.push(finding);
    }

    pub fn rule_applies(&self, rule: &str, module: &str) -> bool {
        self.ws.rule_zones.get(rule).is_some_and(|zones| {
            zones
                .iter()
                .any(|zone| matches_pattern(module, &zone.include))
        })
    }

    pub fn symbol_at(&mut self, node: impl NodeExt) -> Option<Symbol> {
        self.c.get_symbol_at_location_exported(node.node())
    }

    pub fn type_at(&mut self, node: Node) -> Type {
        self.c.get_type_at_location(node)
    }

    pub fn type_from_type_node(&mut self, node: Node) -> Type {
        self.c.get_type_from_type_node_exported(node)
    }

    /// `checker.getSignatureFromDeclaration`.
    pub fn declared_signature(&mut self, node: Node) -> Signature {
        self.c.get_signature_from_declaration_exported(node)
    }

    pub fn resolved_signature(&mut self, call: Node) -> Signature {
        self.c.get_resolved_signature_exported(call)
    }

    pub fn return_type(&mut self, signature: Signature) -> Type {
        self.c.get_return_type_of_signature_exported(signature)
    }

    pub fn type_of_symbol(&mut self, symbol: Symbol) -> Type {
        self.c.get_non_missing_type_of_symbol_exported(symbol)
    }

    pub fn type_of_symbol_at(&mut self, symbol: Symbol, location: Node) -> Type {
        self.c
            .get_type_of_symbol_at_location(symbol, Some(location))
            .unwrap_or_else(|| self.c.get_non_missing_type_of_symbol_exported(symbol))
    }

    pub fn signatures(&mut self, owner: Type, kind: SignatureKind) -> &'static [Signature] {
        self.c.get_signatures_of_type_exported(owner, kind)
    }

    pub fn call_signatures(&mut self, owner: Type) -> &'static [Signature] {
        self.signatures(owner, SignatureKind::Call)
    }

    pub fn properties(&mut self, owner: Type) -> &'static [Symbol] {
        self.c.get_properties_of_type_exported(owner)
    }

    pub fn property(&mut self, owner: Type, name: &str) -> Option<Symbol> {
        self.c.get_property_of_type_exported(owner, name)
    }

    pub fn string_index_type(&mut self, owner: Type) -> Option<Type> {
        let key = self.c.get_string_type();
        self.c.get_index_type_of_type(owner, key)
    }

    pub fn number_index_type(&mut self, owner: Type) -> Option<Type> {
        let key = self.c.get_number_type();
        self.c.get_index_type_of_type(owner, key)
    }

    pub fn base_constraint(&mut self, owner: Type) -> Option<Type> {
        let constrained =
            TypeFlags::Instantiable | TypeFlags::Union | TypeFlags::Intersection | TypeFlags::Index;
        if !owner.has(constrained) && !self.is_tuple(owner) {
            return None;
        }
        self.c.get_base_constraint_of_type_exported(owner)
    }

    pub fn apparent_type(&mut self, owner: Type) -> Type {
        if owner.has(TypeFlags::Object) && !owner.has_object(ObjectFlags::Mapped) {
            return owner;
        }
        self.c.get_apparent_type_exported(owner)
    }

    /// `checker.getTypeArguments`, which leaves out the arguments of an alias.
    pub fn reference_type_arguments(&mut self, owner: Type) -> &'static [Type] {
        if !owner.has_object(ObjectFlags::Reference) {
            return &[];
        }
        self.c.get_type_arguments_exported(owner)
    }

    pub fn is_tuple(&mut self, owner: Type) -> bool {
        tsrs_checker::is_tuple_type_exported(owner)
    }

    pub fn shorthand_value_symbol(&mut self, node: Node) -> Option<Symbol> {
        self.c.get_shorthand_assignment_value_symbol(Some(node))
    }

    pub fn type_text(&mut self, owner: Type) -> String {
        self.c.type_to_string_exported(owner)
    }

    /// The symbol an import or export alias stands for, or the symbol itself.
    pub fn canonical_symbol(&mut self, symbol: Symbol) -> Symbol {
        if !symbol.flags().intersects(SymbolFlags::Alias) {
            return symbol;
        }
        self.c.get_aliased_symbol(symbol)
    }

    pub fn canonical_symbol_at(&mut self, node: Node) -> Option<Symbol> {
        let symbol = self.symbol_at(node)?;
        Some(self.canonical_symbol(symbol))
    }

    pub fn module_of(&self, node: impl NodeExt) -> String {
        crate::paths::module_path(self.root, file_path(node.node()))
    }

    /// The directory of the package an identity names, or this workspace when it names none.
    pub fn identity_root(&self, package: Option<&str>) -> Option<&'static str> {
        let Some(package) = package else {
            return Some(self.root);
        };
        let roots = self.package_roots;
        roots
            .iter()
            .find(|root| root.package_name == package)
            .map(|root| root.root.as_str())
    }
}

impl SymbolIdentity {
    pub fn key(&self) -> String {
        format!("{}#{}", self.module, self.export_name)
    }
}
