//! Questions about what a type is or reaches.
//!
//! Walks of one location share what they prove, because most locations cannot change the type of a
//! symbol. The shared facts never change an answer: a walk whose limits could have mattered repeats
//! without them.

use crate::cx::{Cx, SourceIndex};
use crate::paths::is_default_library_path;
use crate::ts::*;

const MAX_TYPE_DEPTH: usize = 6;
pub const MAX_VISITED_PROPERTIES: usize = 256;

pub const BETTER_RESULT: &str = "better-result";
pub static RESULT: &[&str] = &["Err", "Ok", "Result"];
pub static ERR: &[&str] = &["Err"];
pub static ERR_OR_OK: &[&str] = &["Err", "Ok"];
pub static PANIC: &[&str] = &["Panic"];
pub static TAGGED_ERROR: &[&str] = &["AnyTaggedError", "TaggedErrorInstance"];
pub static UNHANDLED_EXCEPTION: &[&str] = &["UnhandledException"];
static ANY_BETTER_RESULT: &[&str] = &[
    "AnyTaggedError",
    "Err",
    "Ok",
    "Result",
    "TaggedErrorInstance",
];

/// `absent` holds every type whose reachable types lack the flags, with an upper bound on the
/// properties a full walk of it would visit.
#[derive(Default)]
pub struct FlagFacts {
    results: Map<Type, bool>,
    absent: Map<Type, usize>,
}

/// `absent` holds every type whose reachable types were all visited without a match.
#[derive(Default)]
pub struct PackageFacts {
    results: Map<Type, bool>,
    absent: Set<Type>,
}

struct Walk {
    seen: Set<Type>,
    remaining: usize,
    shares_facts: bool,
    inspects_methods: bool,
    skipped: bool,
    skipped_properties: usize,
    truncated: bool,
}

impl Walk {
    fn new(shares_facts: bool) -> Self {
        Self {
            seen: Set::default(),
            remaining: MAX_VISITED_PROPERTIES,
            shares_facts,
            inspects_methods: true,
            skipped: false,
            skipped_properties: 0,
            truncated: false,
        }
    }
}

#[derive(Clone, Copy)]
struct FlagSearch {
    flags: TypeFlags,
    location: Node,
    key: (Option<Node>, u32),
}

#[derive(Clone, Copy)]
struct PackageSearch {
    names: &'static [&'static str],
    location: Node,
    key: (Option<Node>, &'static [&'static str]),
}

fn walk_scope(location: Node) -> Option<Node> {
    may_narrow_symbols(location).then_some(location)
}

pub fn is_unknown(node_type: Type) -> bool {
    node_type.has(TypeFlags::Unknown)
}

pub fn is_structured(node_type: Type) -> bool {
    node_type.has(TypeFlags::Object) || node_type.parts().iter().any(|part| is_structured(*part))
}

fn declared_only_in(symbol: Symbol, matches: impl Fn(&str) -> bool) -> bool {
    let declarations = symbol.declarations();
    !declarations.is_empty() && declarations.iter().all(|node| matches(file_path(*node)))
}

fn ends_with_path(file_name: &str, suffix: &str) -> bool {
    file_name
        .strip_suffix(suffix)
        .is_some_and(|rest| rest.is_empty() || rest.ends_with('/'))
}

fn is_closed_platform_type(node_type: Type) -> bool {
    let Some(symbol) = node_type.alias_symbol().or(node_type.symbol()) else {
        return false;
    };
    match symbol.get().name() {
        "ArrayBuffer" | "SharedArrayBuffer" | "Uint8Array" => {
            declared_only_in(symbol, is_default_library_path)
        }
        "URL" => declared_only_in(symbol, |file| {
            is_default_library_path(file) || ends_with_path(file, "@types/node/url.d.ts")
        }),
        "Buffer" => declared_only_in(symbol, |file| {
            ends_with_path(file, "@types/node/buffer.d.ts")
                || ends_with_path(file, "@types/node/buffer.buffer.d.ts")
        }),
        _ => false,
    }
}

pub fn is_default_library_declaration(node: Option<Node>) -> bool {
    node.is_some_and(|node| is_default_library_path(file_path(node)))
}

pub fn signature_is_default_library(signature: Signature) -> bool {
    is_default_library_declaration(signature.declaration())
}

/// The nearest enclosing declaration name that a rule can match against a package export.
pub fn declaration_name(node: Option<Node>) -> Option<&'static str> {
    let node = node?;
    std::iter::once(node)
        .chain(node.ancestors())
        .find_map(|current| {
            let named = matches!(
                current.kind(),
                Kind::MethodDeclaration
                    | Kind::MethodSignature
                    | Kind::PropertyDeclaration
                    | Kind::PropertySignature
                    | Kind::FunctionDeclaration
                    | Kind::VariableDeclaration
            );
            let name = if named { current.name() } else { None };
            name.filter(|name| is_identifier(*name) || is_string_literal(*name))
                .map(NodeExt::txt)
        })
}

pub fn signature_name(signature: Signature) -> Option<&'static str> {
    declaration_name(signature.declaration())
}

impl Cx<'_> {
    /// The package that declares a node: an ambient module, a workspace, or an installed package.
    pub fn declaration_package_name(&mut self, node: Option<Node>) -> Option<&'static str> {
        let node = node?;
        let ambient = std::iter::once(node)
            .chain(node.ancestors())
            .find_map(|current| {
                let name = if is_module_declaration(current) {
                    current.name()
                } else {
                    None
                };
                name.filter(|name| is_string_literal(*name))
                    .map(NodeExt::txt)
            });
        if ambient.is_some() {
            return ambient;
        }
        self.file_package_name(node.source_file())
    }

    fn file_package_name(&mut self, file: SourceFile) -> Option<&'static str> {
        if let Some(&known) = self.facts.packages.get(&file) {
            return known;
        }
        let path = self.canonical_path(file.get().file_name());
        let mut owner: Option<(&'static str, usize)> = None;
        for package in self.package_roots {
            let root = self.canonical_path(&package.root);
            let contains = path
                .strip_prefix(root)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'));
            if contains && owner.is_none_or(|(_, length)| root.len() > length) {
                owner = Some((&package.package_name, root.len()));
            }
        }
        let name = owner
            .map(|(name, _)| name)
            .or_else(|| installed_package_name(path));
        self.facts.packages.insert(file, name);
        name
    }

    pub fn symbol_comes_from_package(&mut self, symbol: Option<Symbol>, package: &str) -> bool {
        let Some(symbol) = symbol else { return false };
        symbol
            .declarations()
            .iter()
            .any(|node| self.declaration_package_name(Some(*node)) == Some(package))
    }

    pub fn signature_comes_from(&mut self, signature: Signature, package: &str) -> bool {
        self.declaration_package_name(signature.declaration()) == Some(package)
    }

    pub fn package_for_signature(&mut self, signature: Signature) -> Option<&'static str> {
        self.declaration_package_name(signature.declaration())
    }

    /// A declaration as the location never narrows its symbol, so `location` matters only without
    /// one.
    pub fn declared_type_of_symbol(&mut self, symbol: Symbol, location: Node) -> Type {
        if symbol.declarations().is_empty() {
            return self.type_of_symbol_at(symbol, location);
        }
        self.type_of_symbol(symbol)
    }

    /// The arguments of the type's alias, then those of the type itself.
    pub fn type_arguments(&mut self, owner: Type) -> Vec<Type> {
        let mut arguments = owner.alias_type_arguments().to_vec();
        if owner.has(TypeFlags::Object) {
            arguments.extend_from_slice(self.reference_type_arguments(owner));
        }
        arguments
    }

    pub fn base_types(&mut self, owner: Type) -> &'static [Type] {
        let declared = ObjectFlags::Class | ObjectFlags::Interface;
        if !owner.has(TypeFlags::Object) || !owner.has_object(declared) {
            return &[];
        }
        self.c.get_base_types_exported(owner)
    }

    pub fn type_contains_unknown(&mut self, node_type: Type, location: Node) -> bool {
        self.type_contains_flags(node_type, TypeFlags::Unknown, location)
    }

    pub fn type_contains_flags(
        &mut self,
        node_type: Type,
        flags: TypeFlags,
        location: Node,
    ) -> bool {
        let key = (walk_scope(location), flags.bits());
        if let Some(&known) = self
            .facts
            .flags
            .get(&key)
            .and_then(|facts| facts.results.get(&node_type))
        {
            return known;
        }
        let search = FlagSearch {
            flags,
            location,
            key,
        };
        let mut walk = Walk::new(true);
        let mut result = self.walk_flags(node_type, search, &mut walk);
        if !result && walk.skipped_properties >= walk.remaining {
            // The skipped types could have used up the property budget, which counts as containing.
            result = self.walk_flags(node_type, search, &mut Walk::new(false));
        }
        let facts = self.facts.flags.entry(key).or_default();
        if !result {
            let visited = MAX_VISITED_PROPERTIES - walk.remaining + walk.skipped_properties;
            facts
                .absent
                .extend(walk.seen.into_iter().map(|seen| (seen, visited)));
        }
        facts.results.insert(node_type, result);
        result
    }

    /// A walk with its own property budget that can leave out members with call signatures.
    pub fn type_contains_flags_within(
        &mut self,
        node_type: Type,
        flags: TypeFlags,
        location: Node,
        inspects_methods: bool,
        property_budget: usize,
    ) -> bool {
        let search = FlagSearch {
            flags,
            location,
            key: (None, flags.bits()),
        };
        let mut walk = Walk {
            inspects_methods,
            remaining: property_budget,
            ..Walk::new(false)
        };
        self.walk_flags(node_type, search, &mut walk)
    }

    fn is_callable_type(&mut self, node_type: Type) -> bool {
        [SignatureKind::Call, SignatureKind::Construct]
            .into_iter()
            .any(|kind| !self.signatures(node_type, kind).is_empty())
    }

    fn walk_flags(&mut self, node_type: Type, search: FlagSearch, walk: &mut Walk) -> bool {
        if node_type.has(search.flags) {
            return true;
        }
        if is_closed_platform_type(node_type) || walk.seen.contains(&node_type) {
            return false;
        }
        if walk.shares_facts
            && let Some(&properties) = self
                .facts
                .flags
                .get(&search.key)
                .and_then(|facts| facts.absent.get(&node_type))
        {
            walk.skipped_properties += properties;
            return false;
        }
        walk.seen.insert(node_type);

        if node_type
            .parts()
            .iter()
            .any(|part| self.walk_flags(*part, search, walk))
        {
            return true;
        }
        for argument in self.type_arguments(node_type) {
            if self.walk_flags(argument, search, walk) {
                return true;
            }
        }
        if let Some(constraint) = self.base_constraint(node_type)
            && constraint != node_type
            && self.walk_flags(constraint, search, walk)
        {
            return true;
        }
        if !node_type.has(TypeFlags::Object) {
            return false;
        }
        for kind in [SignatureKind::Call, SignatureKind::Construct] {
            for &signature in self.signatures(node_type, kind) {
                if self.walk_signature_flags(signature, search, walk) {
                    return true;
                }
            }
        }
        let indexed = [
            self.string_index_type(node_type),
            self.number_index_type(node_type),
        ];
        if indexed
            .into_iter()
            .flatten()
            .any(|index| self.walk_flags(index, search, walk))
        {
            return true;
        }
        for &property in self.properties(node_type) {
            if walk.remaining == 0 {
                return true;
            }
            if property
                .declarations()
                .iter()
                .any(|node| is_default_library_path(file_path(*node)))
                || (!walk.inspects_methods && property.is_method())
            {
                continue;
            }
            let property_type = self.declared_type_of_symbol(property, search.location);
            if !walk.inspects_methods && self.is_callable_type(property_type) {
                continue;
            }
            walk.remaining -= 1;
            if self.walk_flags(property_type, search, walk) {
                return true;
            }
        }
        self.base_types(node_type)
            .iter()
            .any(|base| self.walk_flags(*base, search, walk))
    }

    fn walk_signature_flags(
        &mut self,
        signature: Signature,
        search: FlagSearch,
        walk: &mut Walk,
    ) -> bool {
        let returned = self.return_type(signature);
        if self.walk_flags(returned, search, walk) {
            return true;
        }
        for &parameter in signature.get().type_parameters() {
            if let Some(constraint) = self.base_constraint(parameter)
                && self.walk_flags(constraint, search, walk)
            {
                return true;
            }
        }
        for &parameter in signature.get().parameters() {
            let declared = self.declared_type_of_symbol(parameter, search.location);
            if self.walk_flags(declared, search, walk) {
                return true;
            }
        }
        false
    }

    /// Whether the type reaches a `better-result` type with one of these names.
    pub fn type_contains_better_result_named(
        &mut self,
        node_type: Type,
        names: &'static [&'static str],
        location: Node,
    ) -> bool {
        let key = (walk_scope(location), names);
        if let Some(&known) = self
            .facts
            .package_types
            .get(&key)
            .and_then(|facts| facts.results.get(&node_type))
        {
            return known;
        }
        let search = PackageSearch {
            names,
            location,
            key,
        };
        let mut walk = Walk::new(true);
        let mut result = self.walk_package(node_type, search, &mut walk, 0);
        let complete = !result && !walk.truncated;
        if !complete && walk.skipped {
            // Skipping left more depth and property budget than a full walk has, so repeat it.
            result = self.walk_package(node_type, search, &mut Walk::new(false), 0);
        }
        let facts = self.facts.package_types.entry(key).or_default();
        if complete {
            facts.absent.extend(walk.seen);
        }
        facts.results.insert(node_type, result);
        result
    }

    fn walk_package(
        &mut self,
        node_type: Type,
        search: PackageSearch,
        walk: &mut Walk,
        depth: usize,
    ) -> bool {
        if walk.seen.contains(&node_type) {
            return false;
        }
        if walk.shares_facts
            && let Some(facts) = self.facts.package_types.get(&search.key)
            && facts.absent.contains(&node_type)
        {
            walk.skipped = true;
            return false;
        }
        if depth > MAX_TYPE_DEPTH {
            walk.truncated = true;
            return false;
        }
        walk.seen.insert(node_type);

        if node_type
            .display_name()
            .is_some_and(|name| search.names.contains(&name))
            && (self.symbol_comes_from_package(node_type.alias_symbol(), BETTER_RESULT)
                || self.symbol_comes_from_package(node_type.symbol(), BETTER_RESULT))
        {
            return true;
        }
        let deeper = depth + 1;
        if node_type
            .parts()
            .iter()
            .any(|part| self.walk_package(*part, search, walk, deeper))
        {
            return true;
        }
        for argument in self.type_arguments(node_type) {
            if self.walk_package(argument, search, walk, deeper) {
                return true;
            }
        }
        for &base in self.base_types(node_type) {
            if self.walk_package(base, search, walk, deeper) {
                return true;
            }
        }
        if let Some(constraint) = self.base_constraint(node_type)
            && constraint != node_type
            && self.walk_package(constraint, search, walk, deeper)
        {
            return true;
        }
        for &property in self.properties(node_type) {
            if walk.remaining == 0 {
                walk.truncated = true;
                return false;
            }
            if property.is_method() {
                continue;
            }
            walk.remaining -= 1;
            let property_type = self.type_of_symbol_at(property, search.location);
            if self.walk_package(property_type, search, walk, deeper) {
                return true;
            }
        }
        let apparent = self.apparent_type(node_type);
        apparent != node_type && self.walk_package(apparent, search, walk, deeper)
    }

    /// Whether `_tag` and another member show that `better-result` built the type.
    fn has_tagged_member(&mut self, node_type: Type, member: &str) -> bool {
        if self.property(node_type, "_tag").is_none() {
            return false;
        }
        let member = self.property(node_type, member);
        self.symbol_comes_from_package(member, BETTER_RESULT)
    }

    pub fn type_contains_better_result(&mut self, node_type: Type, location: Node) -> bool {
        self.type_contains_better_result_named(node_type, ANY_BETTER_RESULT, location)
            || self.has_tagged_member(node_type, "match")
    }

    pub fn type_contains_result(&mut self, node_type: Type, location: Node) -> bool {
        self.type_contains_better_result_named(node_type, RESULT, location)
    }

    pub fn type_contains_unhandled_exception(&mut self, node_type: Type, location: Node) -> bool {
        self.type_contains_better_result_named(node_type, UNHANDLED_EXCEPTION, location)
    }

    pub fn type_contains_panic(&mut self, node_type: Type, location: Node) -> bool {
        self.type_contains_better_result_named(node_type, PANIC, location)
    }

    pub fn type_contains_tagged_error(&mut self, node_type: Type, location: Node) -> bool {
        self.type_contains_better_result_named(node_type, TAGGED_ERROR, location)
            || self.has_tagged_member(node_type, "toJSON")
    }

    pub fn type_is_tagged_error(&mut self, node_type: Type) -> bool {
        self.walk_tagged_error(node_type, &mut Set::default())
    }

    fn walk_tagged_error(&mut self, node_type: Type, seen: &mut Set<Type>) -> bool {
        if !seen.insert(node_type) {
            return false;
        }
        self.type_is_package_type(node_type, BETTER_RESULT, TAGGED_ERROR)
            || self.has_tagged_member(node_type, "toJSON")
            || node_type
                .parts()
                .iter()
                .any(|part| self.walk_tagged_error(*part, seen))
            || self
                .base_types(node_type)
                .iter()
                .any(|base| self.walk_tagged_error(*base, seen))
    }

    pub fn type_is_package_type(&mut self, node_type: Type, package: &str, names: &[&str]) -> bool {
        [node_type.alias_symbol(), node_type.symbol()]
            .into_iter()
            .flatten()
            .any(|symbol| {
                names.contains(&symbol.get().name())
                    && self.symbol_comes_from_package(Some(symbol), package)
            })
    }

    pub fn is_direct_result_type(&mut self, node_type: Type) -> bool {
        if self.type_is_package_type(node_type, BETTER_RESULT, RESULT) {
            return true;
        }
        let parts = node_type.parts();
        node_type.has(TypeFlags::Union)
            && !parts.is_empty()
            && parts
                .iter()
                .all(|part| self.type_is_package_type(*part, BETTER_RESULT, ERR_OR_OK))
    }

    pub fn is_fallible_result_contract(&mut self, node_type: Type) -> bool {
        if self.is_direct_result_type(node_type) {
            return true;
        }
        if !matches!(
            node_type.display_name(),
            Some("Promise" | "AsyncIterable" | "AsyncGenerator")
        ) {
            let bases = self.base_types(node_type);
            return bases
                .iter()
                .any(|base| self.is_fallible_result_contract(*base));
        }
        let value = self.type_arguments(node_type).first().copied();
        value.is_some_and(|value| self.is_direct_result_type(value))
    }

    /// The success and error types of a `Result`, or of the members of a union of results.
    pub fn result_type_arguments(&mut self, node_type: Type) -> Option<(Type, Type)> {
        let (success, error) = self.leading_type_arguments(node_type);
        if let (Some(success), Some(error)) = (success, error) {
            return Some((success, error));
        }
        if !node_type.has(TypeFlags::Union) {
            return None;
        }
        let mut union: (Option<Type>, Option<Type>) = (None, None);
        for &part in node_type.parts() {
            let (success, error) = self.leading_type_arguments(part);
            union = (union.0.or(success), union.1.or(error));
        }
        Some((union.0?, union.1?))
    }

    pub fn leading_type_arguments(&mut self, node_type: Type) -> (Option<Type>, Option<Type>) {
        let alias = node_type.alias_type_arguments();
        let arguments = if alias.is_empty() {
            self.type_arguments(node_type)
        } else {
            alias.to_vec()
        };
        (arguments.first().copied(), arguments.get(1).copied())
    }

    pub fn property_type(&mut self, owner: Type, name: &str, location: Node) -> Option<Type> {
        let symbol = self.property(owner, name)?;
        let location = symbol.value_declaration().unwrap_or(location);
        Some(self.type_of_symbol_at(symbol, location))
    }
}

fn installed_package_name(path: &'static str) -> Option<&'static str> {
    let (_, rest) = path.rsplit_once("/node_modules/")?;
    let segments = if rest.starts_with('@') { 2 } else { 1 };
    let end = rest
        .match_indices('/')
        .nth(segments - 1)
        .map_or(rest.len(), |(index, _)| index);
    Some(&rest[..end])
}

/// Every name that can stand for one of `names` in this file.
pub fn alias_expanded_names<'a>(index: &SourceIndex, names: &mut Set<&'a str>)
where
    'static: 'a,
{
    let mut changed = true;
    while changed {
        changed = false;
        for &(source, target) in &index.aliases {
            if names.contains(source) && names.insert(target) {
                changed = true;
            }
        }
    }
}
