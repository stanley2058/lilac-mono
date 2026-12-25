use crate::cx::{Cx, Fallible};
use crate::identity::{NodeIdentity, identity_owns};
use crate::model::{PackageSymbolIdentity, SymbolIdentity, Workspace};
use crate::paths::{ProductionFiles, module_path};
use crate::ts::*;

pub fn function_has_implementation(node: Node) -> bool {
    if is_function_value(node) {
        return true;
    }
    matches!(
        node.kind(),
        Kind::FunctionDeclaration
            | Kind::MethodDeclaration
            | Kind::GetAccessor
            | Kind::SetAccessor
            | Kind::Constructor
    ) && node.body().is_some()
}

pub fn is_callable_implementation(node: Node) -> bool {
    (is_function_declaration(node) || is_method_declaration(node))
        && function_has_implementation(node)
}

pub fn is_implemented_callable(node: Node) -> bool {
    is_function_like(node) && function_has_implementation(node)
}

pub fn is_named_callable_declaration(node: Node) -> bool {
    is_function_declaration(node)
        || is_method_declaration(node)
        || (is_method_signature_declaration(node) && is_interface_declaration(node.up()))
}

fn is_registered_declaration_candidate(node: Node) -> bool {
    is_variable_declaration(node)
        || is_class_declaration(node)
        || is_implemented_callable(node)
        || is_method_signature_declaration(node)
}

pub fn production_modules(
    program: &'static tsrs_compiler::Program,
    production: &ProductionFiles,
    root: &str,
) -> Vec<(String, SourceFile)> {
    let files = program.get_source_files().iter().copied();
    files
        .filter(|file| {
            let name = file.get().file_name();
            !is_declaration_file_name(name) && production.contains(name, root)
        })
        .map(|file| (module_path(root, file.get().file_name()), file))
        .collect()
}

pub fn fixture_modules(
    program: &'static tsrs_compiler::Program,
    workspace: &Workspace,
    root: &str,
) -> Map<String, SourceFile> {
    let catalogs: Set<&str> = workspace
        .persisted_codecs
        .iter()
        .map(|codec| codec.fixture_catalog.module.as_str())
        .collect();
    let files = program.get_source_files().iter().copied();
    files
        .map(|file| (module_path(root, file.get().file_name()), file))
        .filter(|(module, _)| catalogs.contains(module.as_str()))
        .collect()
}

impl Cx<'_> {
    fn modules_in(&mut self, root: &'static str) -> &'static Map<String, SourceFile> {
        if root == self.root {
            return &self.shared.modules;
        }
        if let Some(&known) = self.facts.modules.get(root) {
            return known;
        }
        let modules = production_modules(self.shared.program, &self.shared.production, root);
        let modules: &'static _ = Box::leak(Box::new(modules.into_iter().collect()));
        self.facts.modules.insert(root.to_owned(), modules);
        modules
    }

    pub fn production_module(&self, module: &str) -> Option<SourceFile> {
        self.shared.modules.get(module).copied()
    }

    /// By symbol path, in source order.
    pub fn registered_declarations(
        &mut self,
        root: &'static str,
        module: &str,
    ) -> &'static Map<String, Vec<Node>> {
        let key = (root.to_owned(), module.to_owned());
        if let Some(&known) = self.facts.declarations.get(&key) {
            return known;
        }
        let mut declarations: Map<String, Vec<Node>> = Map::default();
        if let Some(&file) = self.modules_in(root).get(module) {
            each_node(file.node(), &mut |node| {
                if !is_registered_declaration_candidate(node) {
                    return;
                }
                let variable = if is_variable_declaration(node) {
                    node.name()
                } else {
                    None
                };
                let name = match variable.filter(|name| is_identifier(*name)) {
                    Some(name) => name.txt(),
                    None => self.identity_in(node, root).symbol_path.as_str(),
                };
                if name != "<module>" {
                    declarations.entry(name.to_owned()).or_default().push(node);
                }
            });
        }
        let declarations: &'static _ = Box::leak(Box::new(declarations));
        self.facts.declarations.insert(key, declarations);
        declarations
    }

    fn callable_identities(&mut self, module: &str) -> &'static [&'static NodeIdentity] {
        let Some(file) = self.production_module(module) else {
            return &[];
        };
        if let Some(&known) = self.facts.callable_identities.get(&file) {
            return known;
        }
        let mut identities = Vec::new();
        each_node(file.node(), &mut |node| {
            if is_function_like(node) {
                identities.push(self.identity(node));
            }
        });
        let identities: &'static [_] = identities.leak();
        self.facts.callable_identities.insert(file, identities);
        identities
    }

    pub fn assert_unknown_owner_resolves(
        &mut self,
        description: &str,
        identity: &SymbolIdentity,
    ) -> Fallible {
        let callables = self.callable_identities(&identity.module);
        if callables
            .iter()
            .any(|callable| identity_owns(identity, callable))
        {
            return Ok(());
        }
        Err(format!(
            "{description} {}/{} must resolve to a callable.",
            self.ws.name,
            identity.key(),
        ))
    }

    pub fn registered_nodes(
        &mut self,
        package: Option<&str>,
        identity: &SymbolIdentity,
        accepts: impl Fn(Node) -> bool,
    ) -> Vec<Node> {
        let Some(root) = self.identity_root(package) else {
            return Vec::new();
        };
        let candidates = self.registered_declarations(root, &identity.module);
        let candidates = candidates
            .get(&identity.export_name)
            .map_or(&[][..], Vec::as_slice);
        candidates
            .iter()
            .copied()
            .filter(|node| accepts(*node))
            .collect()
    }

    /// `package` is `None` for this workspace.
    pub fn require_registered_node(
        &mut self,
        description: &str,
        package: Option<&str>,
        identity: &SymbolIdentity,
        accepts: impl Fn(Node) -> bool,
    ) -> Fallible<Node> {
        let matches = self.registered_nodes(package, identity, accepts);
        if let [only] = matches.as_slice() {
            return Ok(*only);
        }
        Err(format!(
            "{description} {}/{} must resolve to exactly one declaration; found {}.",
            package.unwrap_or(&self.ws.name),
            identity.key(),
            matches.len(),
        ))
    }

    pub fn resolved_call_matches_identity(
        &mut self,
        call: Node,
        target: &PackageSymbolIdentity,
    ) -> bool {
        let Some(declaration) = self.resolved_signature(call).declaration() else {
            return false;
        };
        let Some(root) = self.identity_root(target.package.as_deref()) else {
            return false;
        };
        crate::identity::identity_matches(&target.identity, self.identity_in(declaration, root))
    }

    pub fn exported_symbols(&mut self, file: SourceFile) -> Set<Symbol> {
        let Some(module) = self.symbol_at(file) else {
            return Set::default();
        };
        let exports = self.c.get_exports_of_module_exported(module);
        exports
            .into_iter()
            .map(|symbol| self.canonical_symbol(symbol))
            .collect()
    }
}

pub fn function_return_expressions(function: Node) -> Vec<Node> {
    let body = function_has_implementation(function)
        .then(|| function.body())
        .flatten();
    let Some(body) = body else { return Vec::new() };
    if !is_block(body) {
        return vec![body];
    }
    let mut returned = Vec::new();
    collect_returns(body, body, &mut returned);
    returned
}

fn collect_returns(node: Node, body: Node, returned: &mut Vec<Node>) {
    if node != body && is_function_like(node) {
        return;
    }
    if is_return_statement(node)
        && let Some(expression) = node.expression()
    {
        returned.push(expression);
        return;
    }
    each_child(node, |child| collect_returns(child, body, returned));
}
