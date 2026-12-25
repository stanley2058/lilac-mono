use crate::cx::{Cx, Fallible};
use crate::identity::{NodeIdentity, expression_name, identity_matches, identity_owns};
use crate::infrastructure::has_export_modifier;
use crate::model::{PackageIdentity, SymbolIdentity, Workspace};
use crate::ts::*;

impl Cx<'_> {
    pub fn assert_persistence_calls_registered(&mut self, file: SourceFile) -> Fallible {
        let module = self.module_of(file);
        if self.rule_applies("architecture/persisted-codec-fixture-catalog", &module) {
            self.assert_fixture_catalogs_registered(file, &module)?;
        }
        let active = &self.shared.analysis.persistence;
        let scans_codecs = !active.persisted_codecs.is_empty();
        let scans_transactions = !active.sqlite_transaction_adapters.is_empty();
        if !scans_codecs && !scans_transactions {
            return Ok(());
        }
        for &call in &self.source_index(file).calls {
            let Some(declaration) = self.resolved_signature(call).declaration() else {
                continue;
            };
            if scans_codecs {
                for codec in &active.persisted_codecs {
                    if self.declares(declaration, codec) {
                        self.assert_codec_call_registered(call, &module, codec)?;
                    }
                }
            }
            if scans_transactions {
                for adapter in &active.sqlite_transaction_adapters {
                    if self.declares(declaration, adapter) {
                        self.assert_transaction_call_registered(call, &module, adapter)?;
                    }
                }
            }
        }
        Ok(())
    }

    fn assert_fixture_catalogs_registered(&self, file: SourceFile, module: &str) -> Fallible {
        let workspace = self.ws;
        for name in exported_variables(file).filter_map(NodeExt::name_node) {
            let name = name.txt();
            let registered = workspace.persisted_codecs.iter().any(|codec| {
                codec.fixture_catalog.module == module && codec.fixture_catalog.export_name == name
            });
            if name.ends_with("CodecCases") && !registered {
                return Err(format!(
                    "Unregistered persisted codec fixture catalog in {}: {module}#{name}.",
                    workspace.name,
                ));
            }
        }
        Ok(())
    }

    pub fn require_fixture_catalog(&self, identity: &SymbolIdentity) -> Fallible<Node> {
        let test_module = self.shared.fixture_modules.get(&identity.module).copied();
        let file = self.production_module(&identity.module).or(test_module);
        let catalogs: Vec<Node> = file
            .into_iter()
            .flat_map(exported_variables)
            .filter(|variable| {
                variable.initializer().is_some()
                    && variable
                        .name_node()
                        .is_some_and(|name| name.txt() == identity.export_name)
            })
            .collect();
        let (Some(file), [catalog]) = (file, catalogs.as_slice()) else {
            return Err(format!(
                "Persisted codec fixture catalog {}/{} must resolve to exactly one declaration; found {}.",
                self.ws.name,
                identity.key(),
                catalogs.len(),
            ));
        };
        self.assert_fixture_catalogs_registered(file, &identity.module)?;
        Ok(*catalog)
    }

    pub fn declares(&mut self, declaration: Node, target: &PackageIdentity) -> bool {
        let Some(root) = self.identity_root(Some(&target.package_name)) else {
            return false;
        };
        let in_module = file_path(declaration)
            .strip_prefix(root)
            .and_then(|rest| rest.strip_prefix('/'))
            .is_some_and(|module| module == target.identity.module);
        in_module && identity_matches(&target.identity, self.identity_in(declaration, root))
    }

    fn assert_codec_call_registered(
        &mut self,
        call: Node,
        module: &str,
        codec: &PackageIdentity,
    ) -> Fallible {
        let workspace = self.ws;
        let caller = self.identity(call);
        let local_codecs = self.shared.analysis.persistence.persisted_codecs.iter();
        let is_codec = local_codecs
            .filter(|owner| owner.package_name == workspace.package_name)
            .any(|owner| identity_owns(&owner.identity, caller));
        let is_decoder = workspace.boundary_decoders.iter().any(|decoder| {
            decoder.category.as_deref() == Some("persistence")
                && identity_owns(&decoder.identity, caller)
        });
        if is_codec || is_decoder {
            return Ok(());
        }
        let registered = workspace.persisted_store_consumers.iter().any(|consumer| {
            identity_owns(&consumer.identity, caller)
                && consumer.codecs.iter().any(|target| {
                    is_target(
                        workspace,
                        target.package.as_deref(),
                        &target.identity,
                        codec,
                    )
                })
        });
        if registered {
            return Ok(());
        }
        Err(unregistered(
            "persisted store consumer",
            workspace,
            module,
            caller,
            codec,
        ))
    }

    fn assert_transaction_call_registered(
        &mut self,
        call: Node,
        module: &str,
        adapter: &PackageIdentity,
    ) -> Fallible {
        let workspace = self.ws;
        let caller = self.identity(call);
        if adapter.package_name == workspace.package_name
            && identity_owns(&adapter.identity, caller)
        {
            return Ok(());
        }
        let registered = workspace
            .sqlite_transaction_consumers
            .iter()
            .any(|consumer| {
                let target = &consumer.adapter;
                identity_owns(&consumer.identity, caller)
                    && is_target(
                        workspace,
                        target.package.as_deref(),
                        &target.identity,
                        adapter,
                    )
            });
        if registered {
            return Ok(());
        }
        Err(unregistered(
            "SQLite transaction consumer",
            workspace,
            module,
            caller,
            adapter,
        ))
    }

    pub fn assert_event_delivery_calls_registered(&mut self, file: SourceFile) -> Fallible {
        let packages = &self.shared.analysis.event_delivery_api_packages;
        if packages.is_empty() {
            return Ok(());
        }
        let workspace = self.ws;
        for &call in &self.source_index(file).calls {
            let Some(operation @ ("subscribeTopic" | "fetchTopic")) = expression_name(call.inner())
            else {
                continue;
            };
            let signature = self.resolved_signature(call);
            let Some(package) = self.package_for_signature(signature) else {
                continue;
            };
            if !packages.iter().any(|active| active == package) {
                continue;
            }
            let caller = self.identity(call);
            let registered = workspace.event_delivery_consumers.iter().any(|consumer| {
                consumer.api_package == package
                    && consumer
                        .operations
                        .iter()
                        .any(|registered| registered == operation)
                    && identity_owns(&consumer.identity, caller)
            });
            if !registered {
                return Err(format!(
                    "Unregistered event delivery consumer in {}: {}#{} calls {package}#{operation}.",
                    workspace.name, caller.module, caller.symbol_path,
                ));
            }
        }
        Ok(())
    }
}

fn exported_variables(file: SourceFile) -> impl Iterator<Item = Node> {
    let statements = file.get().statements().nodes().iter().copied();
    statements
        .filter(|statement| is_variable_statement(*statement) && has_export_modifier(*statement))
        .flat_map(|statement| {
            let list = statement.as_variable_statement().declaration_list;
            list.as_variable_declaration_list().declarations().nodes()
        })
        .copied()
        .filter(|variable| variable.name_node().is_some_and(is_identifier))
}

pub fn is_target(
    workspace: &Workspace,
    package: Option<&str>,
    identity: &SymbolIdentity,
    active: &PackageIdentity,
) -> bool {
    package.unwrap_or(&workspace.package_name) == active.package_name
        && *identity == active.identity
}

fn unregistered(
    kind: &str,
    workspace: &Workspace,
    module: &str,
    caller: &NodeIdentity,
    target: &PackageIdentity,
) -> String {
    format!(
        "Unregistered {kind} in {}: {module}#{} calls {}#{}.",
        workspace.name,
        caller.symbol_path,
        target.package_name,
        target.identity.key(),
    )
}
