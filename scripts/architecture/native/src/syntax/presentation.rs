//! Keeps decoders out of the presentation modules that are registered as free of `unknown`.

use super::tree::*;
use super::{SourceModule, SyntaxFinding, imported_module};
use crate::model::Workspace;
use crate::ts::*;

const RULE: &str = "lilac/no-presentation-decoder-import";
const KIND: &str = "presentation-decoder-import";

/// What a module may not use, by the local names it imported them under.
#[derive(Default)]
struct Forbidden {
    values: Set<&'static str>,
    namespaces: Map<&'static str, Vec<String>>,
}

pub fn check(
    tree: &Tree,
    source: &SourceModule,
    workspace: &Workspace,
    workspaces: &[Workspace],
) -> Vec<SyntaxFinding> {
    let is_registered = workspace
        .unknown_free_modules
        .iter()
        .any(|registration| without_extension(&registration.module) == source.module);
    if !is_registered {
        return Vec::new();
    }
    let mut findings = Vec::new();
    let mut forbidden = Forbidden::default();
    for import in tree.imports() {
        if import.module == "zod" && has_runtime_import(&import) {
            findings.push(tree.finding(
                RULE,
                KIND,
                import.statement,
                "Unknown-free presentation modules cannot import Zod parsers; decode in the registered projection boundary",
            ));
        }
        if import.clause.is_none() || import.is_type_only() {
            continue;
        }
        let Some((target, module)) = imported_module(source, import.module, workspaces) else {
            continue;
        };
        let registered = registered_boundaries(target, module.as_deref());
        if registered.is_empty() {
            continue;
        }
        if let Some(namespace) = import.namespace() {
            findings.push(tree.finding(
                RULE,
                KIND,
                import.statement,
                "Unknown-free presentation modules cannot value-import a registered projection or decoder boundary",
            ));
            forbidden.namespaces.insert(namespace, registered);
            continue;
        }
        for name in import.value_names() {
            if !registered.iter().any(|known| known == name.imported) {
                continue;
            }
            findings.push(tree.finding(
                RULE,
                KIND,
                name.node,
                format!(
                    "Unknown-free presentation modules cannot value-import registered boundary {}",
                    name.imported
                ),
            ));
            forbidden.values.insert(name.local);
        }
    }
    if forbidden.values.is_empty() && forbidden.namespaces.is_empty() {
        return findings;
    }
    forbidden.follow_names(tree);
    for call in tree.calls() {
        if forbidden.holds(callee(call)) {
            findings.push(tree.finding(
                RULE,
                KIND,
                call,
                "Unknown-free presentation modules cannot invoke a registered projection, decoder, or tool codec registry value",
            ));
        }
    }
    findings
}

fn has_runtime_import(import: &Import) -> bool {
    if import.clause.is_none() {
        return true;
    }
    if import.is_type_only() {
        return false;
    }
    import.default_name().is_some()
        || import.namespace().is_some()
        || import.value_names().next().is_some()
}

/// The outermost names of the decoders and registries that a module exports, or all of a workspace.
fn registered_boundaries(workspace: &Workspace, module: Option<&str>) -> Vec<String> {
    let registries = workspace.tool_codec_registries.iter();
    let identities = (workspace
        .boundary_decoders
        .iter()
        .map(|entry| &entry.identity))
    .chain(
        workspace
            .result_decoders
            .iter()
            .map(|entry| &entry.identity),
    )
    .chain(
        workspace
            .open_protocol_adapters
            .iter()
            .map(|entry| &entry.identity),
    )
    .chain(
        registries
            .flat_map(|registry| std::iter::once(&registry.identity).chain(&registry.aliases)),
    );
    identities
        .filter(|identity| {
            module.is_none_or(|module| without_extension(&identity.module) == module)
        })
        .map(|identity| {
            let export = &identity.export_name;
            export.split('.').next().unwrap_or(export).to_owned()
        })
        .collect()
}

impl Forbidden {
    fn holds(&self, expression: Node) -> bool {
        let value = unwrap_expression(expression);
        if let Some(name) = identifier_name(value) {
            return self.values.contains(name);
        }
        if let Some((receiver, member)) = member_access(value) {
            let is_member = referenced_name(receiver)
                .and_then(|name| self.namespaces.get(name))
                .is_some_and(|members| members.iter().any(|known| known == member));
            return is_member || self.holds(receiver);
        }
        is_element_access_expression(value) && self.holds(value.inner())
    }

    fn follow_names(&mut self, tree: &Tree) {
        let aliases: Vec<(&str, Node)> = tree
            .nodes
            .iter()
            .filter_map(|&node| named_value(node).or_else(|| assigned_value(node)))
            .filter(|(name, _)| tree.is_bound_once(name))
            .collect();
        let mut changed = true;
        while changed {
            changed = false;
            for &(name, value) in &aliases {
                if !self.values.contains(name) && self.holds(value) {
                    self.values.insert(name);
                    changed = true;
                }
            }
        }
    }
}
