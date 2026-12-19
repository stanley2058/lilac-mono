//! Registered event and tool codec registries must match the catalogs they are built from.

use crate::cx::{Cx, Fallible};
use crate::infrastructure::{is_initialized_variable, missing_values, object_literal_initializer};
use crate::model::{EventCodecRegistryRegistration, ToolCodecRegistryRegistration};
use crate::ts::*;

fn is_implemented_function(node: Node) -> bool {
    is_function_declaration(node) && node.body().is_some()
}

/// The name of an object member that is an identifier or a string.
fn explicit_property_name(property: Node) -> Option<&'static str> {
    property
        .name()
        .filter(|name| is_identifier(*name) || is_string_literal_like(*name))
        .map(NodeExt::txt)
}

fn called_initializer(declaration: Node) -> Option<Node> {
    declaration
        .initializer()
        .map(unwrap_expression)
        .filter(|initializer| is_call_expression(*initializer))
}

fn repeats(values: &[String]) -> bool {
    let unique: Set<&str> = values.iter().map(String::as_str).collect();
    unique.len() != values.len()
}

/// What one catalog entry declares about its event.
#[derive(Default)]
struct EventMetadata {
    wire_type: Option<&'static str>,
    family: Option<&'static str>,
    malformed: bool,
}

impl EventMetadata {
    fn read(entry_name: &str, entry: Node, problems: &mut Vec<String>) -> Self {
        let mut metadata = Self::default();
        for &property in entry.properties() {
            let Some(name) = explicit_property_name(property) else {
                metadata.malformed = true;
                continue;
            };
            if name != "type" && name != "family" {
                continue;
            }
            let initializer = is_property_assignment(property)
                .then(|| property.initializer())
                .flatten();
            let Some(initializer) = initializer else {
                metadata.malformed = true;
                continue;
            };
            let value = unwrap_expression(initializer);
            if !is_string_literal_like(value) {
                problems.push(format!(
                    "catalog entry {entry_name} {name} must be a string literal"
                ));
                continue;
            }
            let field = if name == "type" {
                &mut metadata.wire_type
            } else {
                &mut metadata.family
            };
            if field.replace(value.txt()).is_some() {
                metadata.malformed = true;
            }
        }
        metadata
    }
}

fn event_entry_problems(
    property: Node,
    wire_types: &mut Set<&'static str>,
    problems: &mut Vec<String>,
) {
    let named = is_property_assignment(property)
        .then(|| explicit_property_name(property).zip(property.initializer()))
        .flatten();
    let Some((name, initializer)) = named else {
        problems.push("catalog entries must be explicit non-computed property assignments".into());
        return;
    };
    if name == "__proto__" {
        problems
            .push("catalog entry name __proto__ is reserved by object literal semantics".into());
        return;
    }
    let entry = unwrap_expression(initializer);
    if !is_object_literal_expression(entry) {
        problems.push(format!(
            "catalog entry {name} must be an explicit object literal"
        ));
        return;
    }
    let metadata = EventMetadata::read(name, entry, problems);
    if metadata.malformed {
        problems.push(format!(
            "catalog entry {name} must not use spreads or computed metadata"
        ));
    }
    match metadata.wire_type {
        None | Some("") => problems.push(format!(
            "catalog entry {name} must declare a nonempty literal type"
        )),
        Some(wire_type) if !wire_types.insert(wire_type) => {
            problems.push(format!("catalog contains duplicate wire type {wire_type}"));
        }
        Some(_) => {}
    }
    if metadata.family.is_none_or(str::is_empty) {
        problems.push(format!(
            "catalog entry {name} must declare a nonempty literal family"
        ));
    }
}

impl Cx<'_> {
    fn call_targets_declared_helper(&mut self, call: Node, helper: Node) -> bool {
        let Some(target) = self.expression_symbol(call.inner()) else {
            return false;
        };
        helper
            .name()
            .and_then(|name| self.canonical_symbol_at(name))
            .is_some_and(|declared| declared == target)
    }

    fn event_catalog_dsl_problems(&mut self, declaration: Node, helper: Node) -> Vec<String> {
        let Some(call) = called_initializer(declaration) else {
            return vec!["catalog must be a defineLilacEvents({ ... }) call".into()];
        };
        let mut problems: Vec<String> = Vec::new();
        if !self.call_targets_declared_helper(call, helper) {
            problems.push("catalog must call its registered defineLilacEvents symbol".into());
        }
        let [argument] = call.arguments() else {
            problems.push("defineLilacEvents must receive exactly one argument".into());
            return problems;
        };
        let catalog = unwrap_expression(*argument);
        if !is_object_literal_expression(catalog) {
            problems.push("defineLilacEvents input must be an explicit object literal".into());
            return problems;
        }
        if catalog.properties().is_empty() {
            problems.push("event catalog must contain at least one event".into());
        }
        let mut wire_types: Set<&'static str> = Set::default();
        for &property in catalog.properties() {
            event_entry_problems(property, &mut wire_types, &mut problems);
        }
        problems
    }

    fn event_registry_projection_problems(
        &mut self,
        registry: Node,
        catalog: Node,
        helper: Node,
    ) -> Vec<String> {
        let Some(call) = called_initializer(registry) else {
            return vec!["registry must be a createLilacEventCodecRegistry(catalog) call".into()];
        };
        let mut problems: Vec<String> = Vec::new();
        if !self.call_targets_declared_helper(call, helper) {
            problems.push(
                "registry must call its registered createLilacEventCodecRegistry symbol".into(),
            );
        }
        let [argument] = call.arguments() else {
            problems.push("createLilacEventCodecRegistry must receive exactly one catalog".into());
            return problems;
        };
        let registered = catalog
            .name()
            .and_then(|name| self.canonical_symbol_at(name));
        let projected = self.expression_symbol(*argument);
        if registered.is_none() || registered != projected {
            problems.push("registry must be projected from its registered catalog symbol".into());
        }
        problems
    }

    pub fn analyze_event_codec_registry(
        &mut self,
        registration: &'static EventCodecRegistryRegistration,
    ) -> Fallible {
        let registry = self.require_registered_node(
            "Event codec registry",
            None,
            &registration.identity,
            is_initialized_variable,
        )?;
        let catalog = self.require_registered_node(
            "Lilac event catalog",
            None,
            &registration.catalog,
            is_initialized_variable,
        )?;
        let catalog_helper = self.require_registered_node(
            "Lilac event catalog helper",
            None,
            &registration.catalog_helper,
            is_implemented_function,
        )?;
        let registry_helper = self.require_registered_node(
            "Lilac event codec registry helper",
            None,
            &registration.registry_helper,
            is_implemented_function,
        )?;
        let mut details = self.event_catalog_dsl_problems(catalog, catalog_helper);
        details.extend(self.event_registry_projection_problems(registry, catalog, registry_helper));
        if details.is_empty() {
            return Ok(());
        }
        self.report(
            "architecture/complete-event-codec-registry",
            registry,
            format!(
                "Registered Lilac event infrastructure is invalid: {}.",
                details.join("; "),
            ),
            "Define every event with literal type and family metadata in defineLilacEvents({ ... }), then derive the registry with createLilacEventCodecRegistry(catalog).",
        );
        Ok(())
    }

    /// The strings of an array literal, looking through names and spreads of other arrays.
    fn canonical_tool_values(
        &mut self,
        expression: Node,
        seen: &mut Set<Symbol>,
    ) -> Option<Vec<String>> {
        let initializer = unwrap_expression(expression);
        if !is_array_literal_expression(initializer) {
            return self.named_tool_values(initializer, seen);
        }
        let mut values: Vec<String> = Vec::new();
        for &element in initializer.elements() {
            if is_spread_element(element) {
                values.extend(self.canonical_tool_values(element.inner(), seen)?);
                continue;
            }
            let value = unwrap_expression(element);
            if !is_string_literal_like(value) {
                return None;
            }
            values.push(value.txt().to_owned());
        }
        Some(values)
    }

    fn named_tool_values(&mut self, name: Node, seen: &mut Set<Symbol>) -> Option<Vec<String>> {
        let symbol = self.canonical_symbol_at(name)?;
        if !seen.insert(symbol) {
            return None;
        }
        let declarations = symbol.declarations().iter().copied();
        let values = declarations
            .filter(|declaration| is_variable_declaration(*declaration))
            .find_map(|declaration| declaration.initializer())
            .and_then(|initializer| self.canonical_tool_values(initializer, seen));
        seen.remove(&symbol);
        values
    }

    fn codec_registry_values(&mut self, declaration: Node) -> Option<Vec<String>> {
        let object = object_literal_initializer(declaration)?;
        object
            .properties()
            .iter()
            .map(|property| self.property_string_value(*property))
            .collect()
    }

    fn invalid_registry_aliases(
        &mut self,
        registration: &'static ToolCodecRegistryRegistration,
        registry: Node,
    ) -> Fallible<Vec<&'static str>> {
        let registered = registry.name().and_then(|name| self.symbol_at(name));
        let mut invalid: Vec<&'static str> = Vec::new();
        for identity in &registration.aliases {
            let alias = self.require_registered_node(
                "Tool codec registry alias",
                None,
                identity,
                is_initialized_variable,
            )?;
            let target = alias
                .initializer()
                .and_then(|initializer| self.canonical_symbol_at(unwrap_expression(initializer)));
            if registered.is_none() || target != registered {
                invalid.push(&identity.export_name);
            }
        }
        Ok(invalid)
    }

    fn tool_registry_problems(&mut self, registry: Node, canonical: Node) -> Vec<String> {
        let catalog_values = canonical
            .initializer()
            .and_then(|initializer| self.canonical_tool_values(initializer, &mut Set::default()));
        let catalog_type = self.type_at(canonical.name().unwrap_or(canonical));
        let broad_catalog = !self.is_tuple(catalog_type);
        let registry_values = self.codec_registry_values(registry);
        let registry_type = self.type_at(registry.name().unwrap_or(registry));
        let broad_registry = self.string_index_type(registry_type).is_some()
            || self.number_index_type(registry_type).is_some();

        let mut details: Vec<String> = Vec::new();
        if catalog_values.is_none() || registry_values.is_none() {
            details.push("catalog must be an explicit or const-tuple-composed string tuple and registry must be an explicit object literal with statically named members".into());
        }
        let catalog_values = catalog_values.unwrap_or_default();
        let registry_values = registry_values.unwrap_or_default();
        let missing = missing_values(&catalog_values, &registry_values);
        if !missing.is_empty() {
            details.push(format!("codecs missing {}", missing.join(", ")));
        }
        let extra = missing_values(&registry_values, &catalog_values);
        if !extra.is_empty() {
            details.push(format!("codecs contain noncanonical {}", extra.join(", ")));
        }
        if repeats(&catalog_values) {
            details.push("canonical tool catalog contains duplicates".into());
        }
        if repeats(&registry_values) {
            details.push("tool codec registry contains duplicate canonical keys".into());
        }
        if broad_catalog {
            details.push("canonical tool catalog is not a literal tuple".into());
        }
        if broad_registry {
            details.push("tool codec registry has a broad index signature".into());
        }
        details
    }

    pub fn analyze_tool_codec_registry(
        &mut self,
        registration: &'static ToolCodecRegistryRegistration,
    ) -> Fallible {
        let registry = self.require_registered_node(
            "Tool codec registry",
            None,
            &registration.identity,
            is_initialized_variable,
        )?;
        let invalid_aliases = self.invalid_registry_aliases(registration, registry)?;
        let tools = &registration.canonical_tools;
        let canonical = self.require_registered_node(
            "Canonical tool catalog",
            tools.package.as_deref(),
            &tools.identity,
            is_initialized_variable,
        )?;
        let mut details = self.tool_registry_problems(registry, canonical);
        if !invalid_aliases.is_empty() {
            details.push(format!(
                "registry aliases do not reference the registered value: {}",
                invalid_aliases.join(", "),
            ));
        }
        if details.is_empty() {
            return Ok(());
        }
        self.report(
            "architecture/complete-tool-codec-registry",
            registry,
            format!(
                "Registered tool codec registry is incomplete: {}.",
                details.join("; "),
            ),
            "Keep the shared executable-plus-transcript tool catalog and codec registry as exhaustive one-to-one declarations without broad keys or manifest member copies.",
        );
        Ok(())
    }
}
