//! Keeps decoding and transaction control out of the stores that registered an owner for them.

use std::sync::LazyLock;

use regex::Regex;

use super::tree::*;
use super::{SourceModule, SyntaxFinding};
use crate::model::{SymbolIdentity, Workspace};
use crate::ts::*;

const SCHEMA_DECODERS: [&str; 4] = ["parse", "parseAsync", "safeParse", "safeParseAsync"];

static TRANSACTION_CONTROL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:^\s*|[;\n]\s*)(?:BEGIN|COMMIT|ROLLBACK)(?-u:\b)")
        .expect("the pattern is valid")
});

/// Findings of one rule within the callables registered for it.
struct Owned<'a> {
    tree: &'a Tree,
    /// Export names in this module.
    owners: Vec<&'a str>,
    rule: &'static str,
    findings: Vec<SyntaxFinding>,
}

impl<'a> Owned<'a> {
    fn new(
        tree: &'a Tree,
        source: &SourceModule,
        rule: &'static str,
        registrations: impl Iterator<Item = &'a SymbolIdentity>,
    ) -> Option<Self> {
        let owners: Vec<&str> = registrations
            .filter(|identity| without_extension(&identity.module) == source.module)
            .map(|identity| identity.export_name.as_str())
            .collect();
        (!owners.is_empty()).then(|| Self {
            tree,
            owners,
            rule,
            findings: Vec::new(),
        })
    }

    fn add(&mut self, node: Node, kind: &'static str, message: &str) {
        let symbol = self.tree.containing_symbol(node);
        let is_owned = self.owners.iter().any(|owner| {
            symbol
                .strip_prefix(owner)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with('.'))
        });
        if is_owned {
            self.findings
                .push(self.tree.finding(self.rule, kind, node, message));
        }
    }
}

pub fn check_decoding(
    tree: &Tree,
    source: &SourceModule,
    workspace: &Workspace,
) -> Vec<SyntaxFinding> {
    let registrations = workspace.persisted_store_consumers.iter();
    let Some(mut owned) = Owned::new(
        tree,
        source,
        "lilac/no-store-inline-decoding",
        registrations.map(|registration| &registration.identity),
    ) else {
        return Vec::new();
    };
    let aliases = member_aliases(tree, &SCHEMA_DECODERS);
    for call in tree.calls() {
        let Some((receiver, method)) = member_access(callee(call)) else {
            match referenced_name(callee(call)).and_then(|name| aliases.get(name)) {
                Some(Alias { of_json: true }) => owned.add(
                    call,
                    "store-inline-json-decoding",
                    "Call the registered persisted codec instead of an aliased JSON parser inside this registered store scope",
                ),
                Some(_) => owned.add(
                    call,
                    "store-inline-schema-decoding",
                    "Call the registered persisted codec instead of an aliased schema decoder inside this registered store scope",
                ),
                None => {}
            }
            continue;
        };
        if is_json_parse(Some(receiver), method) {
            owned.add(
                call,
                "store-inline-json-decoding",
                "Call the registered persisted codec instead of JSON.parse inside this registered store scope",
            );
            continue;
        }
        if SCHEMA_DECODERS.contains(&method) {
            owned.add(
                call,
                "store-inline-schema-decoding",
                "Call the registered persisted codec instead of invoking a schema decoder inside this registered store scope",
            );
        }
    }
    owned.findings
}

pub fn check_transactions(
    tree: &Tree,
    source: &SourceModule,
    workspace: &Workspace,
) -> Vec<SyntaxFinding> {
    let registrations = workspace.sqlite_transaction_consumers.iter();
    let Some(mut owned) = Owned::new(
        tree,
        source,
        "lilac/no-direct-sqlite-transaction",
        registrations.map(|registration| &registration.identity),
    ) else {
        return Vec::new();
    };
    let aliases = member_aliases(tree, &["transaction"]);
    let strings = static_strings(tree);
    for call in tree.calls() {
        match member_access(callee(call)) {
            Some((_, "transaction")) => owned.add(
                call,
                "direct-sqlite-transaction",
                "Call the registered SQLite Result adapter instead of Database.transaction in this registered consumer",
            ),
            None if referenced_name(callee(call))
                .is_some_and(|name| aliases.contains_key(name)) =>
            {
                owned.add(
                    call,
                    "direct-sqlite-transaction",
                    "Call the registered SQLite Result adapter instead of an aliased Database.transaction",
                );
            }
            _ => {}
        }
        for &argument in call.get().arguments() {
            let controls_transaction = !is_spread_element(argument)
                && static_text(argument, &strings)
                    .is_some_and(|sql| TRANSACTION_CONTROL.is_match(sql));
            if controls_transaction {
                owned.add(
                    argument,
                    "manual-sqlite-transaction-control",
                    "Use the registered SQLite Result adapter instead of manual BEGIN, COMMIT, or ROLLBACK",
                );
            }
        }
    }
    owned.findings
}

/// A name for a member function.
#[derive(Clone, Copy)]
struct Alias {
    of_json: bool,
}

fn is_json_parse(receiver: Option<Node>, member: &str) -> bool {
    member == "parse" && receiver.and_then(referenced_name) == Some("JSON")
}

fn member_aliases(tree: &Tree, members: &[&str]) -> Map<&'static str, Alias> {
    let mut aliases = Map::default();
    for &node in &tree.nodes {
        if let Some((name, value)) = named_value(node)
            && tree.is_bound_once(name)
        {
            let alias = match member_access(value) {
                Some((receiver, member)) if members.contains(&member) => Some(Alias {
                    of_json: is_json_parse(Some(receiver), member),
                }),
                Some(_) => None,
                None => referenced_name(value).and_then(|source| aliases.get(source).copied()),
            };
            aliases.extend(alias.map(|alias| (name, alias)));
        }
        if !is_binding_element(node) {
            continue;
        }
        let Some(local) = node.name() else { continue };
        let property = node.property_name().unwrap_or(local);
        if let Some(name) = identifier_name(local)
            && tree.is_bound_once(name)
            && (is_identifier(property) || is_string_literal_like(property))
            && members.contains(&property.txt())
        {
            let of_json = is_json_parse(destructured_value(node), property.txt());
            aliases.insert(name, Alias { of_json });
        }
    }
    aliases
}

fn destructured_value(element: Node) -> Option<Node> {
    let pattern = element
        .parent()
        .filter(|pattern| is_object_binding_pattern(*pattern))?;
    let declaration = pattern
        .parent()
        .filter(|parent| is_variable_declaration(*parent))?;
    declaration.initializer()
}

fn static_strings(tree: &Tree) -> Map<&'static str, &'static str> {
    let declared: Vec<(&str, Node)> = tree
        .nodes
        .iter()
        .filter_map(|&node| named_value(node))
        .filter(|(name, _)| tree.is_bound_once(name))
        .collect();
    let mut strings = Map::default();
    let mut changed = true;
    while changed {
        changed = false;
        for &(name, value) in &declared {
            if !strings.contains_key(name)
                && let Some(text) = static_text(value, &strings)
            {
                strings.insert(name, text);
                changed = true;
            }
        }
    }
    strings
}

fn static_text(
    expression: Node,
    strings: &Map<&'static str, &'static str>,
) -> Option<&'static str> {
    let value = unwrap_expression(expression);
    if is_string_literal_like(value) {
        return Some(value.txt());
    }
    strings.get(identifier_name(value)?).copied()
}
