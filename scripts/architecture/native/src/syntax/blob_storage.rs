//! Keeps managed opaque bytes behind the blob-storage package.

use std::sync::LazyLock;

use regex::Regex;

use super::tree::*;
use super::{SourceModule, SyntaxFinding, imported_module};
use crate::model::{BlobStoragePolicy, Workspace, WorkspaceModule};
use crate::ts::*;

const RULE: &str = "lilac/blob-storage-seam";
const MANAGED_FIELDS: [&str; 4] = ["bytes", "content", "data", "payload"];
const CONSTRUCTION_MESSAGE: &str =
    "Construct blob adapters only in registered composition or benchmark modules";

macro_rules! pattern {
    ($name:ident, $pattern:literal) => {
        static $name: LazyLock<Regex> =
            LazyLock::new(|| Regex::new($pattern).expect("the pattern is valid"));
    };
}

pattern!(LEGACY, r"(?i)legacy");
pattern!(MANAGED_DOMAIN, r"(?i)blob|attachment|artifact|binary|media");
pattern!(
    INLINE_BYTES,
    r"(?-u:\b)(?:ArrayBuffer|Buffer|Uint8Array)(?-u:\b)"
);
pattern!(DATA_URL, r"(?i)^data:[^,]*,");
pattern!(
    TABLE_CHANGE,
    r"(?i)(?-u:\b)(?:ADD\s+COLUMN|ALTER\s+TABLE|CREATE\s+TABLE)(?-u:\b)"
);
pattern!(
    BLOB_COLUMN,
    r"(?i)(?-u:\b)([A-Za-z_][A-Za-z0-9_]*)\s+BLOB(?-u:\b)"
);
pattern!(
    PERSISTENCE_MODULE,
    r"(?:^|/)(?:[^/]*persistence-codec|[^/]*store|migrations?)(?:$|/)"
);

pub fn check(
    tree: &Tree,
    source: &SourceModule,
    workspaces: &[Workspace],
    policy: &BlobStoragePolicy,
) -> Vec<SyntaxFinding> {
    if !workspaces
        .iter()
        .any(|workspace| workspace.name == policy.storage_workspace)
    {
        return Vec::new();
    }
    let mut seam = Seam {
        tree,
        source,
        workspaces,
        policy,
        findings: Vec::new(),
        store_types: Vec::new(),
        store_values: Set::default(),
        s3_values: Vec::new(),
        namespaces: Vec::new(),
    };
    for import in tree.imports() {
        seam.check_import(&import);
    }
    seam.collect_store_values();
    for &node in &tree.nodes {
        seam.check_node(node);
    }
    seam.findings
}

struct Seam<'a> {
    tree: &'a Tree,
    source: &'a SourceModule,
    workspaces: &'a [Workspace],
    policy: &'a BlobStoragePolicy,
    findings: Vec<SyntaxFinding>,
    /// Local names of the `BlobStore` type.
    store_types: Vec<&'static str>,
    /// Names declared with that type.
    store_values: Set<&'static str>,
    s3_values: Vec<&'static str>,
    /// Namespace imports of the storage package.
    namespaces: Vec<&'static str>,
}

impl Seam<'_> {
    fn add(&mut self, node: Node, kind: &'static str, message: impl Into<String>) {
        self.findings
            .push(self.tree.finding(RULE, kind, node, message));
    }

    fn is_in(&self, workspace: &str) -> bool {
        self.source.workspace.as_deref() == Some(workspace)
    }

    fn is_registered(&self, modules: &[WorkspaceModule]) -> bool {
        modules.iter().any(|registered| self.is_module(registered))
    }

    fn is_module(&self, registered: &WorkspaceModule) -> bool {
        self.is_in(&registered.workspace)
            && without_extension(&registered.module) == self.source.module
    }

    /// Whether the module is in a workspace that must not persist managed bytes.
    fn keeps_blobs_managed(&self) -> bool {
        let exempt = &self.policy.inline_blob_exempt_workspaces;
        self.source
            .workspace
            .as_ref()
            .is_some_and(|workspace| !exempt.contains(workspace))
    }

    fn check_import(&mut self, import: &Import) {
        let statement = import.statement;
        if import.module == "bun" {
            self.check_s3_import(import);
        }
        if self.is_in(&self.policy.storage_workspace) && self.leaves_storage(import.module) {
            self.add(
                statement,
                "blob-domain-import",
                "The blob-storage package cannot import another Lilac workspace domain",
            );
        }
        if import.module == self.policy.storage_package {
            self.check_storage_import(import);
        }
        let imports_legacy_decoder = import
            .value_names()
            .any(|name| name.imported.starts_with("decodeLegacy"));
        if imports_legacy_decoder
            || (LEGACY.is_match(import.module) && MANAGED_DOMAIN.is_match(import.module))
        {
            self.add(
                statement,
                "legacy-blob-decoder-import",
                "Legacy blob decoders are no longer supported",
            );
        }
    }

    fn check_s3_import(&mut self, import: &Import) {
        let known = self.s3_values.len();
        let values = import
            .value_names()
            .filter(|name| matches!(name.imported, "S3Client" | "S3File"))
            .map(|name| name.local);
        self.s3_values.extend(values);
        if self.s3_values.len() > known && !self.is_in(&self.policy.storage_workspace) {
            self.add(
                import.statement,
                "s3-storage-import",
                "Only the blob-storage package may import Bun S3 storage operations",
            );
        }
    }

    fn leaves_storage(&self, specifier: &str) -> bool {
        if specifier.starts_with('.') {
            return self.source.resolve(specifier).starts_with("../");
        }
        imported_module(self.source, specifier, self.workspaces)
            .is_some_and(|(workspace, _)| workspace.name != self.policy.storage_workspace)
    }

    fn check_storage_import(&mut self, import: &Import) {
        if !import.is_type_only() {
            self.namespaces.extend(import.namespace());
        }
        let store_types = import
            .names()
            .filter(|name| name.imported == "BlobStore")
            .map(|name| name.local);
        self.store_types.extend(store_types);
        let constructs = import
            .value_names()
            .any(|name| self.is_adapter_factory(name.imported));
        if constructs && !self.is_registered(&self.policy.adapter_factory_owners) {
            self.add(
                import.statement,
                "adapter-construction-import",
                CONSTRUCTION_MESSAGE,
            );
        }
    }

    fn is_adapter_factory(&self, name: &str) -> bool {
        self.policy
            .adapter_factory_exports
            .iter()
            .any(|export| export == name)
    }

    fn collect_store_values(&mut self) {
        if self.store_types.is_empty() {
            return;
        }
        let names: Vec<String> = self
            .store_types
            .iter()
            .map(|name| regex::escape(name))
            .collect();
        let mentions_store = Regex::new(&format!(r"(?-u:\b)(?:{})(?-u:\b)", names.join("|")))
            .expect("escaped names form a valid pattern");
        for &node in &self.tree.nodes {
            let declares_value = matches!(
                node.kind(),
                Kind::Parameter
                    | Kind::VariableDeclaration
                    | Kind::PropertyDeclaration
                    | Kind::PropertySignature
            );
            if !declares_value
                || !node
                    .written_type()
                    .is_some_and(|written| mentions_store.is_match(self.tree.source(written)))
            {
                continue;
            }
            let Some(name) = node.name() else { continue };
            match static_name(name) {
                Some(name) => {
                    self.store_values.insert(name);
                }
                None => each_bound_name(name, &mut |name| {
                    self.store_values.insert(name);
                }),
            }
        }
    }

    fn check_node(&mut self, node: Node) {
        match node.kind() {
            Kind::NewExpression => self.check_construction(node),
            Kind::PropertyAssignment => self.check_property(node),
            Kind::StringLiteral | Kind::NoSubstitutionTemplateLiteral => self.check_text(node),
            Kind::CallExpression => self.check_call(node),
            _ => {}
        }
    }

    fn check_construction(&mut self, node: Node) {
        let constructed = unwrap_expression(callee(node));
        let is_bun_member = is_property_access_expression(constructed)
            && identifier_name(constructed.inner()) == Some("Bun")
            && matches!(called_name(constructed), Some("S3Client" | "S3File"));
        let is_s3 = is_bun_member
            || identifier_name(constructed).is_some_and(|name| self.s3_values.contains(&name));
        if is_s3 && !self.is_in(&self.policy.storage_workspace) {
            self.add(
                node,
                "s3-storage-import",
                "Only the blob-storage package may construct Bun S3 clients",
            );
        }
    }

    fn check_property(&mut self, node: Node) {
        let is_event_schema = self.is_registered(&self.policy.event_schema_modules);
        let is_persistence =
            self.keeps_blobs_managed() && PERSISTENCE_MODULE.is_match(&self.source.module);
        if !is_event_schema && !is_persistence {
            return;
        }
        let (Some(name), Some(value)) = (node.name(), node.initializer()) else {
            return;
        };
        let name = static_name(name);
        let text = self.tree.source(value);
        let holds_bytes = name == Some("dataBase64")
            || (name.is_some_and(|name| MANAGED_FIELDS.contains(&name))
                && INLINE_BYTES.is_match(text));
        if is_event_schema && holds_bytes {
            self.add(
                node,
                "current-inline-blob-value",
                "Current event schemas must carry BlobHandleV1 or BlobRefV1 instead of managed inline bytes",
            );
        }
        if is_persistence && (holds_bytes || DATA_URL.is_match(&text.replace(['"', '\'', '`'], "")))
        {
            self.add(
                node,
                "current-inline-blob-value",
                "Current persistence must store BlobRefV1 metadata instead of managed inline bytes",
            );
        }
    }

    fn check_text(&mut self, node: Node) {
        let text = node.txt();
        if DATA_URL.is_match(text) && self.is_registered(&self.policy.event_schema_modules) {
            self.add(
                node,
                "current-inline-blob-value",
                "Current event schemas cannot persist managed data URLs",
            );
        }
        if !self.keeps_blobs_managed() || !TABLE_CHANGE.is_match(text) {
            return;
        }
        for column in BLOB_COLUMN.captures_iter(text) {
            let column = &column[1];
            let is_allowed = self
                .policy
                .allowed_blob_columns
                .iter()
                .any(|allowed| allowed.column == column && self.is_module(&allowed.owner));
            if !is_allowed {
                self.add(
                    node,
                    "inline-blob-column",
                    format!("SQLite column '{column}' cannot store managed opaque bytes; persist a BlobRefV1 instead"),
                );
            }
        }
    }

    fn check_call(&mut self, node: Node) {
        let Some((receiver, method)) = member_access(callee(node)) else {
            return;
        };
        let constructs = self.is_adapter_factory(method)
            && identifier_name(receiver).is_some_and(|name| self.namespaces.contains(&name));
        if constructs && !self.is_registered(&self.policy.adapter_factory_owners) {
            self.add(node, "adapter-construction-import", CONSTRUCTION_MESSAGE);
        }
        let (owners, kind, message) = match method {
            "close" => (
                &self.policy.close_owner_modules,
                "blob-store-close-ownership",
                "Only the registered Core runtime owner may close the composed BlobStore",
            ),
            "open" => (
                &self.policy.materialization_modules,
                "blob-materialization-locality",
                "Open BlobRefV1 content only in a registered hydration or materialization module",
            ),
            _ => return,
        };
        let uses_store = !self.store_values.is_empty()
            && any_written_node(receiver, &mut |node| {
                identifier_name(node).is_some_and(|name| self.store_values.contains(name))
            });
        if uses_store && !self.is_registered(owners) {
            self.add(node, kind, message);
        }
    }
}
