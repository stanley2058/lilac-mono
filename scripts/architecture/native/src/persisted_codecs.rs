//! Registered persisted codecs, their fixture catalogs, and the stores that read through them.

use crate::cx::{Cx, Fallible};
use crate::infrastructure::{
    UNDECODED, is_initialized_variable, missing_values, object_literal_initializer,
    string_literal_text,
};
use crate::model::{
    PackageSymbolIdentity, PersistedCodecRegistration, PersistedStoreConsumerRegistration,
};
use crate::registry::is_callable_implementation;
use crate::ts::*;

const MAX_PERSISTED_CODEC_PROPERTIES: usize = 1024;

#[derive(Default, PartialEq)]
struct FixtureExpectation {
    outcome: Option<&'static str>,
    provenance: Option<&'static str>,
}

impl FixtureExpectation {
    fn ok(provenance: &'static str) -> Self {
        Self {
            outcome: Some("ok"),
            provenance: Some(provenance),
        }
    }

    fn error() -> Self {
        Self {
            outcome: Some("error"),
            provenance: None,
        }
    }
}

fn expected_fixtures(
    registration: &PersistedCodecRegistration,
) -> [(&'static str, FixtureExpectation); 6] {
    let legacy = if registration.legacy_outcome.as_deref() == Some("rejected") {
        FixtureExpectation::error()
    } else {
        FixtureExpectation::ok("migrated")
    };
    let defaults_missing = registration
        .provenance
        .iter()
        .any(|provenance| provenance == "missing-defaulted");
    let missing = if defaults_missing {
        FixtureExpectation::ok("missing-defaulted")
    } else {
        FixtureExpectation::error()
    };
    [
        ("current", FixtureExpectation::ok("current")),
        ("legacy", legacy),
        ("missing-defaulted", missing),
        ("unsupported-version", FixtureExpectation::error()),
        ("malformed-serialization", FixtureExpectation::error()),
        ("corrupt-fields", FixtureExpectation::error()),
    ]
}

fn literal_string_values(node_type: Type) -> Option<Vec<String>> {
    if node_type.has(TypeFlags::StringLiteral) {
        return string_literal_text(node_type).map(|value| vec![value]);
    }
    if !node_type.has(TypeFlags::Union) {
        return None;
    }
    let members = node_type.parts();
    let values: Vec<String> = members
        .iter()
        .filter_map(|member| literal_string_values(*member))
        .flatten()
        .collect();
    (values.len() == members.len()).then_some(values)
}

/// The values in their first order, without repeats.
fn unique(values: &[String]) -> Vec<&str> {
    let mut seen: Set<&str> = Set::default();
    values
        .iter()
        .map(String::as_str)
        .filter(|value| seen.insert(value))
        .collect()
}

impl Cx<'_> {
    pub fn analyze_persisted_codec(
        &mut self,
        registration: &'static PersistedCodecRegistration,
    ) -> Fallible {
        let declaration = self.require_registered_node(
            "Persisted codec",
            None,
            &registration.identity,
            is_callable_implementation,
        )?;
        self.analyze_codec_contract(registration, declaration);
        let catalog = self.require_registered_node(
            "Persisted codec fixture catalog",
            None,
            &registration.fixture_catalog,
            is_initialized_variable,
        )?;
        self.analyze_fixture_catalog(registration, catalog);
        Ok(())
    }

    fn analyze_codec_contract(
        &mut self,
        registration: &'static PersistedCodecRegistration,
        declaration: Node,
    ) {
        let parameters = declaration.parameters();
        let input = parameters.get(registration.input_parameter).copied();
        let result = self.declared_result(declaration);
        let success = result.map(|(success, _)| success);
        let value = success.and_then(|success| self.property_type(success, "value", declaration));
        let provenance =
            success.and_then(|success| self.property_type(success, "provenance", declaration));

        let mut failures: Vec<String> = Vec::new();
        if input.is_none() {
            failures.push("registered input parameter does not exist".into());
        }
        if !input.is_some_and(|input| !self.type_at(input).has(TypeFlags::Any)) {
            failures.push("registered input is any or missing".into());
        }
        if result.is_none() {
            failures.push("return type is not a direct better-result Result<T, E>".into());
        }
        if !value.is_some_and(|value| self.is_decoded_value(value, declaration)) {
            failures.push("Result success value is not fully decoded".into());
        }
        if provenance.is_none() {
            failures.push("Result success lacks provenance".into());
        }
        let actual = provenance
            .and_then(literal_string_values)
            .unwrap_or_default();
        let expected = &registration.provenance;
        if !missing_values(expected, &actual).is_empty()
            || !missing_values(&actual, expected).is_empty()
        {
            failures.push(format!(
                "provenance must be exactly {}",
                unique(expected).join(" | "),
            ));
        }
        if !result.is_some_and(|(_, error)| self.is_specific_error(error, declaration)) {
            failures.push("Result error type is not specific".into());
        }
        if failures.is_empty() {
            return;
        }
        self.report(
            "architecture/persisted-codec-contract",
            input.unwrap_or(declaration),
            format!(
                "Persisted codec {} is invalid: {}.",
                registration.identity.export_name,
                failures.join("; "),
            ),
            "Return Result<{ value: Decoded; provenance: the exact declared provenance union }, SpecificStorageError> from the exact persisted boundary.",
        );
    }

    fn is_decoded_value(&mut self, value: Type, location: Node) -> bool {
        !self.type_contains_flags_within(
            value,
            UNDECODED,
            location,
            true,
            MAX_PERSISTED_CODEC_PROPERTIES,
        )
    }

    fn analyze_fixture_catalog(
        &mut self,
        registration: &'static PersistedCodecRegistration,
        catalog: Node,
    ) {
        let object = object_literal_initializer(catalog);
        let cases = object.map(|object| self.fixture_cases(object));
        let cases = cases.unwrap_or_default();
        let expected_cases = &self.shared.policy.persisted_codec_fixture_cases;
        let actual_cases: Vec<&str> = cases.keys().map(String::as_str).collect();

        let mut failures: Vec<String> = Vec::new();
        if object.is_none() {
            failures.push("catalog is not an explicit object literal".into());
        }
        let missing = missing_values(expected_cases, &actual_cases);
        if !missing.is_empty() {
            failures.push(format!("missing {}", missing.join(", ")));
        }
        let extra = missing_values(&actual_cases, expected_cases);
        if !extra.is_empty() {
            failures.push(format!("contains extra {}", extra.join(", ")));
        }
        let invalid: Vec<&str> = expected_fixtures(registration)
            .into_iter()
            .filter(|(name, expected)| cases.get(*name) != Some(expected))
            .map(|(name, _)| name)
            .collect();
        if !invalid.is_empty() {
            failures.push(format!(
                "invalid outcome/provenance for {}",
                invalid.join(", "),
            ));
        }
        if failures.is_empty() {
            return;
        }
        self.report(
            "architecture/persisted-codec-fixture-catalog",
            catalog,
            format!(
                "Persisted codec fixture catalog {} is invalid: {}.",
                registration.fixture_catalog.export_name,
                failures.join("; "),
            ),
            "Declare all six explicit compatibility cases; missing-defaulted must be an error unless that provenance is declared.",
        );
    }

    fn fixture_cases(&mut self, object: Node) -> Map<String, FixtureExpectation> {
        let mut cases: Map<String, FixtureExpectation> = Map::default();
        for &property in object.properties() {
            if !is_property_assignment(property) {
                continue;
            }
            let Some(value) = property.initializer() else {
                continue;
            };
            let name = self.property_string_value(property);
            if let Some(name) = name.filter(|name| !name.is_empty()) {
                let expectation = self.fixture_case_expectation(value);
                cases.insert(name, expectation);
            }
        }
        cases
    }

    fn fixture_case_expectation(&mut self, value: Node) -> FixtureExpectation {
        let object = unwrap_expression(value);
        if !is_object_literal_expression(object) {
            return FixtureExpectation::default();
        }
        FixtureExpectation {
            outcome: self.literal_property(object, "outcome"),
            provenance: self.literal_property(object, "provenance"),
        }
    }

    fn literal_property(&mut self, object: Node, name: &str) -> Option<&'static str> {
        let property = object.properties().iter().copied().find(|property| {
            is_property_assignment(*property)
                && self.property_string_value(*property).as_deref() == Some(name)
        })?;
        let value = unwrap_expression(property.initializer()?);
        is_string_literal_like(value).then(|| value.txt())
    }

    pub fn owner_calls(&mut self, node: Node, target: &PackageSymbolIdentity) -> bool {
        (is_call_expression(node) && self.resolved_call_matches_identity(node, target))
            || any_child(node, |child| self.owner_calls(child, target))
    }

    pub fn analyze_persisted_store_consumer(
        &mut self,
        registration: &'static PersistedStoreConsumerRegistration,
    ) -> Fallible {
        let owner = self.require_registered_node(
            "Persisted store consumer",
            None,
            &registration.identity,
            is_callable_implementation,
        )?;
        let missing: Vec<String> = registration
            .codecs
            .iter()
            .filter(|codec| !self.owner_calls(owner, codec))
            .map(|codec| codec.identity.key())
            .collect();
        if missing.is_empty() {
            return Ok(());
        }
        self.report(
            "architecture/persisted-codec-contract",
            owner,
            format!(
                "Persisted store consumer {} does not call registered codecs {}.",
                registration.identity.export_name,
                missing.join(", "),
            ),
            "Decode persisted values through every registered codec before passing typed values into store policy.",
        );
        Ok(())
    }
}
