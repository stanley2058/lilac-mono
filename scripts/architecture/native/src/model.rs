//! `manifest.ts` owns the policy.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

use crate::syntax::SyntaxFinding;
use crate::ts::Map;

/// Policy and analyses stay text until a workspace has to be judged, and are part of its cache key.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request<'a> {
    pub repository_root: String,
    #[serde(borrow)]
    pub policy: &'a RawValue,
    #[serde(borrow)]
    pub analyses: Vec<&'a RawValue>,
    /// Checkers per workspace, in place of the number that suits its size.
    pub checkers: Option<usize>,
    pub cache_file: Option<PathBuf>,
    /// Absent where only the types are judged.
    pub syntax: Option<SyntaxPolicy>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyntaxPolicy {
    pub workspaces: Vec<Workspace>,
    pub blob_storage: BlobStoragePolicy,
    pub canonical_record_guards: Vec<CanonicalRecordGuard>,
    pub production_file_exclusions: Vec<String>,
    pub test_files: TestFiles,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobStoragePolicy {
    pub storage_workspace: String,
    pub storage_package: String,
    /// Workspaces that may persist managed bytes. The inline-blob rules cover every other one.
    pub inline_blob_exempt_workspaces: Vec<String>,
    pub event_schema_modules: Vec<WorkspaceModule>,
    pub adapter_factory_exports: Vec<String>,
    pub adapter_factory_owners: Vec<WorkspaceModule>,
    pub close_owner_modules: Vec<WorkspaceModule>,
    pub materialization_modules: Vec<WorkspaceModule>,
    pub allowed_blob_columns: Vec<BlobColumn>,
}

#[derive(Deserialize)]
pub struct BlobColumn {
    #[serde(flatten)]
    pub owner: WorkspaceModule,
    pub column: String,
}

#[derive(Deserialize)]
pub struct WorkspaceModule {
    pub workspace: String,
    pub module: String,
}

#[derive(Deserialize)]
pub struct CanonicalRecordGuard {
    pub workspace: String,
    pub module: String,
    pub symbol: String,
}

#[derive(Deserialize)]
pub struct TestFiles {
    pub roots: Vec<String>,
    pub patterns: Vec<String>,
    pub exclusions: Vec<String>,
}

#[derive(Serialize)]
pub struct Response<'a> {
    pub outcomes: Vec<&'a Outcome>,
    pub syntax: Option<SyntaxOutcome>,
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum SyntaxOutcome {
    Findings { findings: Vec<SyntaxFinding> },
    Failure { error: String },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Policy {
    pub architecture_rules: Vec<String>,
    pub production_file_exclusions: Vec<String>,
    pub persisted_codec_fixture_cases: Vec<String>,
    pub final_exception_identities: FinalExceptionIdentities,
}

/// Callables whose exception adapters must keep exactly the reviewed metadata.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FinalExceptionIdentities {
    pub signals: Vec<FinalExceptionIdentity>,
    pub reviewed_panics: Vec<FinalExceptionIdentity>,
    pub fatal_signals: Vec<FinalExceptionIdentity>,
}

#[derive(Deserialize)]
pub struct FinalExceptionIdentity {
    pub workspace: String,
    #[serde(flatten)]
    pub callable: SymbolIdentity,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Analysis {
    pub workspace: Workspace,
    pub package_roots: Vec<PackageRoot>,
    pub event_delivery_api_packages: Vec<String>,
    pub persistence: ActivePersistenceInfrastructure,
    pub approved_exception_adapters: Vec<ApprovedExceptionAdapter>,
    /// Callables of every workspace that signal a host failure.
    pub signal_hosts: Vec<PackageIdentity>,
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum Outcome {
    Findings { findings: Vec<Finding> },
    Failure { error: String },
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Location {
    pub file: String,
    pub line: usize,
    pub column: usize,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Finding {
    pub rule: String,
    pub severity: String,
    pub workspace: String,
    pub message: String,
    pub suggestion: String,
    pub identity: String,
    pub fingerprint: String,
    pub location: Location,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageRoot {
    pub package_name: String,
    pub root: String,
}

#[derive(Clone, Debug, Deserialize, Eq, Hash, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SymbolIdentity {
    pub module: String,
    pub export_name: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageSymbolIdentity {
    pub package: Option<String>,
    #[serde(flatten)]
    pub identity: SymbolIdentity,
}

#[derive(Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSymbolIdentity {
    pub package: String,
    pub export_name: String,
}

#[derive(Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CompatibilitySink {
    External(ExternalSymbolIdentity),
    Local(SymbolIdentity),
    Workspace(PackageIdentity),
}

impl CompatibilitySink {
    pub fn export_name(&self) -> &str {
        match self {
            Self::External(identity) => &identity.export_name,
            Self::Local(identity) => &identity.export_name,
            Self::Workspace(sink) => &sink.identity.export_name,
        }
    }

    pub fn local(&self) -> Option<&SymbolIdentity> {
        match self {
            Self::External(_) | Self::Workspace(_) => None,
            Self::Local(identity) => Some(identity),
        }
    }
}

#[derive(Deserialize)]
pub struct Registration {
    pub identity: SymbolIdentity,
    pub category: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuredLogger {
    pub sink: CompatibilitySink,
    #[serde(default)]
    pub unchecked_modules: Vec<String>,
}

#[derive(Deserialize)]
pub struct CompatibilityOutput {
    pub sink: CompatibilitySink,
    pub category: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExceptionAdapter {
    pub identity: SymbolIdentity,
    pub category: String,
    pub external_api: ExternalSymbolIdentity,
    pub direction: String,
    pub reason: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovedExceptionAdapter {
    pub workspace: String,
    pub callable: SymbolIdentity,
    pub category: String,
    pub external_api: ExternalSymbolIdentity,
    pub mode: String,
    pub relationship: String,
    pub reason: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FallbackVariant {
    pub discriminant: String,
    pub value: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenProtocolAdapter {
    pub identity: SymbolIdentity,
    pub external_protocol: ExternalSymbolIdentity,
    pub protocol_parameter: usize,
    pub fallback_variant: FallbackVariant,
}

#[derive(Deserialize)]
pub struct PanicSite {
    pub fingerprint: String,
}

#[derive(Deserialize)]
pub struct RuleZone {
    pub include: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventCodecRegistryRegistration {
    pub identity: SymbolIdentity,
    pub catalog: SymbolIdentity,
    pub catalog_helper: SymbolIdentity,
    pub registry_helper: SymbolIdentity,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCodecRegistryRegistration {
    pub identity: SymbolIdentity,
    pub aliases: Vec<SymbolIdentity>,
    pub canonical_tools: PackageSymbolIdentity,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultDecoderRegistration {
    pub identity: SymbolIdentity,
    pub input_parameter: usize,
}

#[derive(Deserialize)]
pub struct UnknownFreeModuleRegistration {
    pub module: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedCodecRegistration {
    pub identity: SymbolIdentity,
    pub input_parameter: usize,
    pub fixture_catalog: SymbolIdentity,
    pub provenance: Vec<String>,
    pub legacy_outcome: Option<String>,
}

#[derive(Deserialize)]
pub struct PersistedStoreConsumerRegistration {
    pub identity: SymbolIdentity,
    pub codecs: Vec<PackageSymbolIdentity>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqliteTransactionAdapterRegistration {
    pub identity: SymbolIdentity,
    pub database_parameter: usize,
    pub operation_parameter: usize,
    pub rollback_sentinel: SymbolIdentity,
    pub panic_classifier: ExternalSymbolIdentity,
    pub driver_error_classifier: SymbolIdentity,
}

#[derive(Deserialize)]
pub struct SqliteTransactionConsumerRegistration {
    pub identity: SymbolIdentity,
    pub adapter: PackageSymbolIdentity,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawEventMessageBoundaryRegistration {
    pub identity: SymbolIdentity,
    pub message_type: ExternalSymbolIdentity,
    pub handler_parameter: usize,
    pub message_parameter: usize,
    pub context_parameter: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventDeliveryApiRegistration {
    pub identity: SymbolIdentity,
    pub handler_parameter: usize,
    pub handler_message_parameter: usize,
    pub handler_context_parameter: usize,
    pub delivery_policy: SymbolIdentity,
    pub delivery_error_parameter: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventDeliveryConsumerRegistration {
    pub identity: SymbolIdentity,
    pub api_package: String,
    pub operations: Vec<String>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageIdentity {
    pub package_name: String,
    pub identity: SymbolIdentity,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivePersistenceInfrastructure {
    pub persisted_codecs: Vec<PackageIdentity>,
    pub sqlite_transaction_adapters: Vec<PackageIdentity>,
    #[serde(default)]
    pub scan_all_production_modules: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub name: String,
    pub package_name: String,
    pub root: String,
    pub tsconfig: String,
    pub rule_zones: Map<String, Vec<RuleZone>>,
    pub boundary_decoders: Vec<Registration>,
    pub opaque_unknown: Vec<Registration>,
    pub capability_predicates: Vec<Registration>,
    pub exception_adapters: Vec<ExceptionAdapter>,
    pub open_protocol_adapters: Vec<OpenProtocolAdapter>,
    pub panic_sites: Vec<PanicSite>,
    pub compatibility_outputs: Vec<CompatibilityOutput>,
    pub structured_loggers: Vec<StructuredLogger>,
    pub tagged_error_formatters: Vec<CompatibilitySink>,
    pub operational_result_apis: Vec<SymbolIdentity>,
    pub event_codec_registries: Vec<EventCodecRegistryRegistration>,
    pub tool_codec_registries: Vec<ToolCodecRegistryRegistration>,
    pub result_decoders: Vec<ResultDecoderRegistration>,
    pub unknown_free_modules: Vec<UnknownFreeModuleRegistration>,
    pub persisted_codecs: Vec<PersistedCodecRegistration>,
    pub persisted_store_consumers: Vec<PersistedStoreConsumerRegistration>,
    pub sqlite_transaction_adapters: Vec<SqliteTransactionAdapterRegistration>,
    pub sqlite_transaction_consumers: Vec<SqliteTransactionConsumerRegistration>,
    pub raw_event_message_boundaries: Vec<RawEventMessageBoundaryRegistration>,
    pub event_delivery_apis: Vec<EventDeliveryApiRegistration>,
    pub event_delivery_consumers: Vec<EventDeliveryConsumerRegistration>,
}
