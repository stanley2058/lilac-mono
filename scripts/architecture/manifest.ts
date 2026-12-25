import { createHash } from "node:crypto";

import { ARCHITECTURE_RULES, type ArchitectureRule } from "./model.ts";
import { BOUNDARY_DECODERS } from "./boundary-decoders.ts";
import {
  CORE_FINAL_CAPABILITY_IDENTITIES,
  CORE_FINAL_REVIEWED_OPAQUE_IDENTITIES,
} from "./core-final-boundary-identities.ts";
import {
  CORE_FATAL_SIGNAL_IDENTITIES,
  CORE_PRECISE_EXCEPTION_IDENTITIES,
  PRECISE_EXCEPTION_IDENTITIES,
  type PreciseExceptionIdentity,
} from "./precise-exception-identities.ts";
import { OPERATIONAL_RESULT_APIS } from "./operational-result-apis.ts";
import { createRegistrationRouter } from "./registration-routing.ts";
import {
  CORE_REVIEWED_EXCEPTION_ADAPTERS,
  REVIEWED_EXCEPTION_ADAPTERS,
} from "./reviewed-exception-adapters.ts";

const BOUNDARY_CATEGORIES = ["request", "wire", "persistence", "projection", "plugin"] as const;
export type BoundaryCategory = (typeof BOUNDARY_CATEGORIES)[number];
export type CompatibilityCategory =
  | "http"
  | "redis"
  | "worker"
  | "subprocess"
  | "persistence"
  | "tool"
  | "plugin";
export type ExceptionAdapterCategory =
  | "result-to-framework"
  | "rollback"
  | "compatibility"
  | "defect-supervisor";
export type ExceptionDirection = "signal-host" | "observe-panic";

export interface SymbolIdentity {
  readonly module: string;
  readonly exportName: string;
}

export interface PackageSymbolIdentity extends SymbolIdentity {
  readonly package?: string;
}

export interface PackageModuleIdentity {
  readonly workspace: string;
  readonly module: string;
}

export interface BlobColumnIdentity extends PackageModuleIdentity {
  readonly column: string;
}

export interface BlobStorageArchitecturePolicy {
  readonly storageWorkspace: string;
  readonly storagePackage: string;
  /** Workspaces that may persist managed bytes. The inline-blob rules cover every other one. */
  readonly inlineBlobExemptWorkspaces: readonly string[];
  readonly eventSchemaModules: readonly PackageModuleIdentity[];
  readonly adapterFactoryExports: readonly string[];
  readonly adapterFactoryOwners: readonly PackageModuleIdentity[];
  readonly closeOwnerModules: readonly PackageModuleIdentity[];
  readonly materializationModules: readonly PackageModuleIdentity[];
  readonly allowedBlobColumns: readonly BlobColumnIdentity[];
}

export interface ExternalSymbolIdentity {
  readonly package: string;
  readonly exportName: string;
}

/** Registrations use `external` and `local`. The router turns a `local` sink of another workspace into `workspace`. */
export type CompatibilitySink =
  | ({ readonly kind: "external" } & ExternalSymbolIdentity)
  | ({ readonly kind: "local" } & SymbolIdentity)
  | {
      readonly kind: "workspace";
      readonly packageName: string;
      readonly identity: SymbolIdentity;
    };

export interface BoundaryDecoder {
  readonly identity: SymbolIdentity;
  readonly category: BoundaryCategory;
}

export interface ReasonedSymbolException {
  readonly identity: SymbolIdentity;
  readonly reason: string;
}

export interface CompatibilityOutput {
  readonly sink: CompatibilitySink;
  readonly category: CompatibilityCategory;
  readonly reason: string;
}

export interface StructuredLogger {
  readonly sink: CompatibilitySink;
  /** Modules whose arguments to the logger are not checked. */
  readonly uncheckedModules?: readonly string[];
  readonly reason: string;
}

export interface ExceptionAdapter {
  readonly identity: SymbolIdentity;
  readonly category: ExceptionAdapterCategory;
  readonly externalApi: ExternalSymbolIdentity;
  readonly direction: ExceptionDirection;
  readonly reason: string;
}

export interface FinalExceptionIdentity extends SymbolIdentity {
  readonly workspace: string;
}

/** Callables whose exception adapters must keep exactly the reviewed metadata. */
export interface FinalExceptionIdentities {
  readonly signals: readonly FinalExceptionIdentity[];
  readonly reviewedPanics: readonly FinalExceptionIdentity[];
  readonly fatalSignals: readonly FinalExceptionIdentity[];
}

export type ExceptionAdapterSyntaxKind =
  | "throw-statement"
  | "host-rejection-call"
  | "registered-host-signal-call"
  | "panic-observation";

export type ExceptionAdapterProvenance =
  | "precise-exception-identities"
  | "core-reviewed-panic-identities"
  | "core-fatal-signal-identities"
  | "workspace-reviewed-manifest";

export type ExceptionAdapterRelationship =
  | "external-package"
  | "host-contract"
  | "language-runtime"
  | "panic-brand";

export interface ApprovedExceptionAdapter {
  readonly workspace: string;
  readonly callable: SymbolIdentity;
  readonly category: ExceptionAdapterCategory;
  readonly externalApi: ExternalSymbolIdentity;
  readonly mode: ExceptionDirection;
  readonly syntaxKinds: readonly ExceptionAdapterSyntaxKind[];
  readonly relationship: ExceptionAdapterRelationship;
  readonly provenance: ExceptionAdapterProvenance;
  readonly reason: string;
}

export interface OpenProtocolAdapter {
  readonly identity: SymbolIdentity;
  readonly externalProtocol: ExternalSymbolIdentity;
  readonly protocolParameter: number;
  readonly fallbackVariant: {
    readonly discriminant: string;
    readonly value: string;
  };
  readonly reason: string;
}

export interface PanicSite {
  readonly fingerprint: string;
  readonly reason: string;
}

export interface RuleZone {
  readonly include: string;
}

export interface EventCodecRegistryRegistration {
  readonly identity: SymbolIdentity;
  readonly catalog: SymbolIdentity;
  readonly catalogHelper: SymbolIdentity;
  readonly registryHelper: SymbolIdentity;
}

export interface ToolCodecRegistryRegistration {
  readonly identity: SymbolIdentity;
  readonly aliases: readonly SymbolIdentity[];
  readonly canonicalTools: PackageSymbolIdentity;
}

export interface ResultDecoderRegistration {
  readonly identity: SymbolIdentity;
  readonly category: BoundaryCategory;
  readonly inputParameter: number;
}

export interface UnknownFreeModuleRegistration {
  readonly module: string;
}

export const PERSISTED_CODEC_FIXTURE_CASES = [
  "current",
  "legacy",
  "missing-defaulted",
  "unsupported-version",
  "malformed-serialization",
  "corrupt-fields",
] as const;

export type PersistedValueProvenance = "current" | "migrated" | "missing-defaulted";
export type PersistedMissingOutcome = "missing-defaulted" | "missing-rejected";
export type PersistedLegacyOutcome = "migrated" | "rejected";

export interface PersistedCodecRegistration {
  readonly identity: SymbolIdentity;
  readonly inputParameter: number;
  readonly fixtureCatalog: SymbolIdentity;
  readonly provenance: readonly PersistedValueProvenance[];
  readonly legacyOutcome?: PersistedLegacyOutcome;
  readonly missingOutcomes?: Readonly<Record<string, PersistedMissingOutcome>>;
}

export interface PersistedStoreConsumerRegistration {
  readonly identity: SymbolIdentity;
  readonly codecs: readonly PackageSymbolIdentity[];
}

export interface SqliteTransactionAdapterRegistration {
  readonly identity: SymbolIdentity;
  readonly databaseParameter: number;
  readonly operationParameter: number;
  readonly rollbackSentinel: SymbolIdentity;
  readonly panicClassifier: ExternalSymbolIdentity;
  readonly driverErrorClassifier: SymbolIdentity;
}

export interface SqliteTransactionConsumerRegistration {
  readonly identity: SymbolIdentity;
  readonly adapter: PackageSymbolIdentity;
}

export interface RawEventMessageBoundaryRegistration {
  readonly identity: SymbolIdentity;
  readonly messageType: ExternalSymbolIdentity;
  readonly handlerParameter: number;
  readonly messageParameter: number;
  readonly contextParameter: number;
}

export interface EventDeliveryApiRegistration {
  readonly identity: SymbolIdentity;
  readonly handlerParameter: number;
  readonly handlerMessageParameter: number;
  readonly handlerContextParameter: number;
  readonly deliveryPolicy: SymbolIdentity;
  readonly deliveryErrorParameter: number;
}

export type EventDeliveryOperation = "subscribeTopic" | "fetchTopic";

export interface EventDeliveryConsumerRegistration {
  readonly identity: SymbolIdentity;
  readonly apiPackage: string;
  readonly operations: readonly EventDeliveryOperation[];
}

export interface WorkspaceArchitecture {
  readonly name: string;
  readonly packageName: string;
  readonly root: string;
  readonly tsconfig: string;
  readonly ruleZones: Partial<Readonly<Record<ArchitectureRule, readonly RuleZone[]>>>;
  readonly boundaryDecoders: readonly BoundaryDecoder[];
  readonly opaqueUnknown: readonly ReasonedSymbolException[];
  readonly capabilityPredicates: readonly ReasonedSymbolException[];
  readonly exceptionAdapters: readonly ExceptionAdapter[];
  readonly openProtocolAdapters: readonly OpenProtocolAdapter[];
  readonly panicSites: readonly PanicSite[];
  readonly compatibilityOutputs: readonly CompatibilityOutput[];
  readonly structuredLoggers: readonly StructuredLogger[];
  readonly taggedErrorFormatters: readonly CompatibilitySink[];
  readonly operationalResultApis: readonly SymbolIdentity[];
  readonly eventCodecRegistries: readonly EventCodecRegistryRegistration[];
  readonly toolCodecRegistries: readonly ToolCodecRegistryRegistration[];
  readonly resultDecoders: readonly ResultDecoderRegistration[];
  readonly unknownFreeModules: readonly UnknownFreeModuleRegistration[];
  readonly persistedCodecs: readonly PersistedCodecRegistration[];
  readonly persistedStoreConsumers: readonly PersistedStoreConsumerRegistration[];
  readonly sqliteTransactionAdapters: readonly SqliteTransactionAdapterRegistration[];
  readonly sqliteTransactionConsumers: readonly SqliteTransactionConsumerRegistration[];
  readonly rawEventMessageBoundaries: readonly RawEventMessageBoundaryRegistration[];
  readonly eventDeliveryApis: readonly EventDeliveryApiRegistration[];
  readonly eventDeliveryConsumers: readonly EventDeliveryConsumerRegistration[];
}

type WorkspaceArchitectureWithoutExceptionAdapters = Omit<
  WorkspaceArchitecture,
  "exceptionAdapters"
> & {
  readonly exceptionAdapters: readonly [];
};

export type ArchitectureManifest =
  | {
      readonly version: 1;
      readonly approvedExceptionAdapters?: undefined;
      readonly approvedExceptionAdapterCatalogSha256?: undefined;
      readonly workspaces: readonly WorkspaceArchitectureWithoutExceptionAdapters[];
    }
  | {
      readonly version: 1;
      readonly approvedExceptionAdapters: readonly ApprovedExceptionAdapter[];
      readonly approvedExceptionAdapterCatalogSha256: string;
      readonly workspaces: readonly WorkspaceArchitecture[];
    };

export const EXACT_REGISTRATION_ARCHITECTURE_RULES = new Set<ArchitectureRule>([
  "architecture/open-protocol-normalization",
  "architecture/raw-event-message-boundary",
  "architecture/complete-event-codec-registry",
  "architecture/complete-tool-codec-registry",
  "architecture/result-decoder-contract",
  "architecture/unknown-free-module",
  "architecture/persisted-codec-contract",
  "architecture/persisted-codec-fixture-catalog",
  "architecture/sqlite-transaction-adapter-contract",
  "architecture/sqlite-transaction-consumer",
  "architecture/no-result-err-in-sqlite-callback",
  "architecture/event-handler-result",
  "architecture/event-delivery-policy-exhaustiveness",
]);

export const FINAL_PACKAGE_WIDE_ARCHITECTURE_RULES = [
  "architecture/no-deprecated",
  "architecture/no-unregistered-decoder",
  "architecture/no-domain-unknown",
  "architecture/no-unknown-assertion",
  "architecture/no-rich-unknown-predicate",
  "architecture/no-unknown-member-read",
  "architecture/no-unregistered-custom-decoder",
  "architecture/closed-union-exhaustiveness",
  "architecture/closed-union-map-exhaustiveness",
  "architecture/no-production-unwrap",
  "architecture/no-manual-result-branching",
  "architecture/no-repeated-result-match",
  "architecture/no-nested-result-continuation",
  "architecture/no-unmapped-result-capture",
  "architecture/no-unhandled-exception-contract",
  "architecture/registered-panic-site",
  "architecture/no-result-wire-leak",
  "architecture/no-unredacted-tagged-error-log",
  "architecture/fallible-api-result",
] as const satisfies readonly ArchitectureRule[];

const DEFAULT_RULE_ZONES = Object.fromEntries(
  ARCHITECTURE_RULES.map((rule) => [
    rule,
    EXACT_REGISTRATION_ARCHITECTURE_RULES.has(rule) ? [] : [{ include: "**" }],
  ]),
);

const EMPTY_POLICY = {
  ruleZones: DEFAULT_RULE_ZONES,
  boundaryDecoders: [],
  opaqueUnknown: [],
  capabilityPredicates: [],
  exceptionAdapters: [],
  openProtocolAdapters: [],
  panicSites: [],
  compatibilityOutputs: [],
  structuredLoggers: [],
  taggedErrorFormatters: [],
  operationalResultApis: [],
  eventCodecRegistries: [],
  toolCodecRegistries: [],
  resultDecoders: [],
  unknownFreeModules: [],
  persistedCodecs: [],
  persistedStoreConsumers: [],
  sqliteTransactionAdapters: [],
  sqliteTransactionConsumers: [],
  rawEventMessageBoundaries: [],
  eventDeliveryApis: [],
  eventDeliveryConsumers: [],
} as const;

export const ACTIVE_WORKSPACES = [
  ["apps/computer-use-gateway", "@stanley2058/lilac-computer-use-gateway"],
  ["packages/computer-use-runner", "@stanley2058/lilac-computer-use-runner"],
  ["apps/core", "@stanley2058/lilac-core"],
  ["apps/installer", "@stanley2058/lilac-installer"],
  ["apps/tool-bridge", "@stanley2058/lilac-tool-bridge"],
  ["apps/remote-runner", "@stanley2058/lilac-remote-runner"],
  ["apps/tui", "@stanley2058/lilac-tui"],
  ["apps/web", "@stanley2058/lilac-web"],
  ["packages/agent", "@stanley2058/lilac-agent"],
  ["packages/bash-safety", "@stanley2058/lilac-bash-safety"],
  ["packages/blob-storage", "@stanley2058/lilac-blob-storage"],
  ["packages/claude-code-bridge", "@stanley2058/lilac-claude-code-bridge"],
  ["packages/coding-tools", "@stanley2058/lilac-coding-tools"],
  ["packages/client", "@stanley2058/lilac-client"],
  ["packages/client-protocol", "@stanley2058/lilac-client-protocol"],
  ["packages/event-bus", "@stanley2058/lilac-event-bus"],
  ["packages/fs", "@stanley2058/lilac-fs"],
  ["packages/plugin-runtime", "@stanley2058/lilac-plugin-runtime"],
  ["packages/tool-results", "@stanley2058/lilac-tool-results"],
  ["packages/utils", "@stanley2058/lilac-utils"],
  ["packages/mcp", "@stanley2058/lilac-mcp"],
  ["packages/surface-contracts", "@stanley2058/lilac-surface-contracts"],
  ["packages/workflow", "@stanley2058/lilac-workflow"],
  ["packages/transcript", "@stanley2058/lilac-transcript"],
  ["packages/request-delivery", "@stanley2058/lilac-request-delivery"],
  ["packages/execution", "@stanley2058/lilac-execution"],
  ["packages/discord-store", "@stanley2058/lilac-discord-store"],
  ["packages/native-store", "@stanley2058/lilac-native-store"],
  ["packages/conversation-memory", "@stanley2058/lilac-conversation-memory"],
  ["packages/web-tools", "@stanley2058/lilac-web-tools"],
  ["packages/surface-github", "@stanley2058/lilac-surface-github"],
  ["packages/surface-discord", "@stanley2058/lilac-surface-discord"],
  ["packages/surface-native", "@stanley2058/lilac-surface-native"],
] as const;

const registrationRouter = createRegistrationRouter(ACTIVE_WORKSPACES);
const { route: routeRegistrations } = registrationRouter;

function locateModule(path: string): PackageModuleIdentity {
  const { workspace, module } = registrationRouter.locate(path);
  return { workspace, module };
}

export const BLOB_STORAGE_ARCHITECTURE_POLICY: BlobStorageArchitecturePolicy = {
  storageWorkspace: "packages/blob-storage",
  storagePackage: "@stanley2058/lilac-blob-storage",
  inlineBlobExemptWorkspaces: [],
  eventSchemaModules: ["packages/event-bus/lilac-spec.ts"].map(locateModule),
  adapterFactoryExports: ["createLocalBlobStore", "createS3BlobStore"],
  adapterFactoryOwners: [
    "apps/core/src/runtime/create-core-blob-store.ts",
    "apps/core/scripts/blob-benchmark-target.ts",
  ].map(locateModule),
  closeOwnerModules: [
    "apps/core/src/runtime/main.ts",
    "apps/core/scripts/bench-blob-storage.ts",
  ].map(locateModule),
  materializationModules: [
    "apps/core/src/agent/anthropic-fallback-media.ts",
    "apps/core/src/surface/bridge/generated-output-materialization.ts",
    "packages/request-delivery/src/prepare-bus-messages.ts",
    "packages/transcript/src/resource/service.ts",
    "packages/transcript/src/resource/image-preview.ts",
    "packages/surface-native/src/resources.ts",
    "apps/core/src/tool-server/tools/attachment.ts",
    "packages/workflow/src/workflow-artifact-store.ts",
    "packages/tool-results/src/blob-tool-result-artifact-store.ts",
    "packages/transcript/src/stored-message-materialization.ts",
    "apps/core/scripts/blob-benchmark-target.ts",
    "apps/core/scripts/bench-blob-storage.ts",
  ].map(locateModule),
  allowedBlobColumns: [
    { ...locateModule("packages/conversation-memory/src/thread-store.ts"), column: "embedding" },
  ],
};

/** The entry of a catalog whose modules start at the repository root, for every workspace. */
const PATH_ROUTED = "(path-routed)";

function registrationsOf<T extends Parameters<typeof routeRegistrations>[1][number]>(
  catalog: ReadonlyMap<string, readonly T[]>,
  root: string,
): readonly T[] {
  return [
    ...(catalog.get(root) ?? []),
    ...routeRegistrations(root, catalog.get(PATH_ROUTED) ?? []),
  ];
}

function finalIdentities(
  identities: readonly (readonly [module: string, exportName: string, ...details: unknown[]])[],
): readonly FinalExceptionIdentity[] {
  return identities.map(([path, exportName]) => {
    const { workspace, module } = registrationRouter.locate(path);
    return { workspace, module, exportName };
  });
}

/** Checked in whichever workspace holds the callable. */
export const FINAL_EXCEPTION_IDENTITIES: FinalExceptionIdentities = {
  signals: finalIdentities(CORE_PRECISE_EXCEPTION_IDENTITIES),
  reviewedPanics: [],
  fatalSignals: finalIdentities(CORE_FATAL_SIGNAL_IDENTITIES),
};

function symbolsByModule(
  table: Readonly<Record<string, readonly string[]>>,
): readonly SymbolIdentity[] {
  return Object.entries(table).flatMap(([module, exportNames]) =>
    exportNames.map((exportName) => ({ module, exportName })),
  );
}

const BOUNDARY_DECODER_REGISTRATIONS = BOUNDARY_CATEGORIES.flatMap((category) =>
  symbolsByModule(BOUNDARY_DECODERS[category]).map((identity) => ({ identity, category })),
);

const OPERATIONAL_RESULT_API_REGISTRATIONS = symbolsByModule(OPERATIONAL_RESULT_APIS);

const INTEGRATED_OPAQUE_UNKNOWN = new Map<string, readonly ReasonedSymbolException[]>([
  [
    "apps/tool-bridge",
    [
      {
        identity: { module: "client.ts", exportName: "reportMainDefect" },
        reason: "Classifies an opaque top-level CLI defect only for bounded process reporting.",
      },
      {
        identity: {
          module: "index.ts",
          exportName: "recordUnhandledRejection",
        },
        reason: "Carries the process rejection reason opaquely to the Core server supervisor.",
      },
    ],
  ],
  [
    "packages/agent",
    [
      {
        identity: {
          module: "agent-executor.ts",
          exportName: "AgentExecutor.requestIdleRecovery",
        },
        reason:
          "Carries the model provider's idle failure opaquely to the configured retry policy.",
      },
      {
        identity: {
          module: "auto-compaction.ts",
          exportName: "compactCanonicalMessages",
        },
        reason:
          "Carries a server-compaction callback failure opaquely to the caller-owned observer.",
      },
    ],
  ],
  [
    PATH_ROUTED,
    [
      {
        identity: {
          module: "packages/mcp/src/session-context.ts",
          exportName: "bindMcpToolToSession.execute",
        },
        reason:
          "Forwards SDK tool arguments unchanged to the MCP-owned schema boundary while binding trusted session context.",
      },
      ...CORE_FINAL_REVIEWED_OPAQUE_IDENTITIES.map(([module, exportName]) => ({
        identity: { module, exportName },
        reason:
          "Carries an opaque external cause through an exact error, callback, or function contract without interpreting it as domain data.",
      })),
      {
        identity: {
          module: "apps/core/src/runtime/core-runtime-cleanup.ts",
          exportName: "createCoreRuntimeCleanupSupervisor.runOutcome",
        },
        reason:
          "Carries an owned cleanup Result error opaquely to the runtime diagnostic formatter.",
      },
      {
        identity: {
          module: "apps/core/src/surface/bridge/bus-agent-runner/raw.ts",
          exportName: "preserveAgentRunnerRaw",
        },
        reason: "Preserves a decoded event raw payload opaquely for downstream boundary adapters.",
      },
      {
        identity: {
          module: "apps/core/src/surface/bridge/bus-agent-runner/formatting.ts",
          exportName: "safeStringify",
        },
        reason: "Serializes an opaque diagnostic value without interpreting domain structure.",
      },
    ],
  ],
  [
    "packages/claude-code-bridge",
    [
      {
        identity: {
          module: "claude-code-run.ts",
          exportName: "ClaudeCodeRunModelSettings.onSdkMessage",
        },
        reason:
          "Carries the SDK callback value opaquely to the registered Claude message projector and optional observer.",
      },
      {
        identity: {
          module: "claude-code-tools.ts",
          exportName: "stringifyJson",
        },
        reason: "Serializes plugin-owned tool output without interpreting its domain structure.",
      },
    ],
  ],
  [
    "packages/plugin-runtime",
    [
      {
        identity: { module: "zod-cli.ts", exportName: "formatValue" },
        reason: "Formats generic Zod literal and default values without interpreting domain data.",
      },
      {
        identity: {
          module: "capabilities.ts",
          exportName: "opaquePluginExceptionMessage",
        },
        reason: "Formats an opaque plugin exception without treating it as domain data.",
      },
      {
        identity: {
          module: "capabilities.ts",
          exportName: "safePluginExceptionCause",
        },
        reason: "Projects an opaque plugin exception into a safe plain Error cause.",
      },
      {
        identity: {
          module: "discovery.ts",
          exportName: "opaquePluginDiscoveryExceptionMessage",
        },
        reason: "Formats an opaque filesystem exception without treating it as domain data.",
      },
      {
        identity: {
          module: "types.ts",
          exportName: "Level1ToolBuildContext.resolveEditTargets",
        },
        reason:
          "Public plugin compatibility contract carries tool arguments opaquely to the owning plugin.",
      },
      {
        identity: {
          module: "types.ts",
          exportName: "Level1ToolSpec.editTargets",
        },
        reason: "Public plugin hook receives its plugin-owned tool argument shape opaquely.",
      },
      {
        identity: {
          module: "types.ts",
          exportName: "Level1ToolSpec.formatArgs",
        },
        reason: "Public plugin hook formats its plugin-owned tool argument shape opaquely.",
      },
      {
        identity: {
          module: "types.ts",
          exportName: "Level1ToolSpec.summarizeFailure",
        },
        reason:
          "Public plugin hook receives the host tool result as an opaque compatibility value.",
      },
      {
        identity: {
          module: "manager.ts",
          exportName: "ToolPluginManagerOptions.getPluginConfig",
        },
        reason:
          "Public plugin configuration remains opaque until the selected plugin interprets it.",
      },
    ],
  ],
  [
    "packages/utils",
    [
      {
        identity: {
          module: "runtime-utils.ts",
          exportName: "opaqueErrorMessage",
        },
        reason: "Formats an opaque external exception without interpreting domain data.",
      },
      {
        identity: {
          module: "runtime-utils.ts",
          exportName: "opaqueErrorCause",
        },
        reason: "Carries an inspectable exception cause or substitutes a plain opaque Error.",
      },
      {
        identity: { module: "logging.ts", exportName: "isPrimitive" },
        reason: "Checks generic logger values without interpreting application domain data.",
      },
      {
        identity: { module: "logging.ts", exportName: "safeJsonStringify" },
        reason: "Serializes generic logger values without interpreting application domain data.",
      },
      {
        identity: { module: "logging.ts", exportName: "MirroredLogger.log" },
        reason: "Carries logger message arguments opaquely to the registered structured sink.",
      },
    ],
  ],
]);

const INTEGRATED_CAPABILITY_PREDICATES = new Map<string, readonly ReasonedSymbolException[]>([
  [
    "packages/agent",
    [
      {
        identity: { module: "failure-adapters.ts", exportName: "isAgentPanic" },
        reason: "Checks exact Panic identity without interpreting an ordinary failure.",
      },
      {
        identity: {
          module: "atomic-tool-execution.ts",
          exportName: "isAsyncIterable",
        },
        reason: "Checks only the standard async-iterator capability on tool output.",
      },
      {
        identity: {
          module: "atomic-tool-execution.ts",
          exportName: "isInvalidToolInputError",
        },
        reason: "Checks exact AI SDK, Zod, and owned invalid-input error identities.",
      },
      {
        identity: {
          module: "atomic-tool-execution.ts",
          exportName: "isJsonToolOutputValue",
        },
        reason:
          "Checks complete recursive JSON output representability, including finite numbers and cycles.",
      },
      {
        identity: {
          module: "atomic-tool-execution.ts",
          exportName: "isJsonToolOutputValueInner",
        },
        reason:
          "Performs the recursive JSON output representability check with explicit cycle tracking.",
      },
      {
        identity: {
          module: "message-clone.ts",
          exportName: "isClonedModelMessage",
        },
        reason:
          "Checks the closed model-message role capability after the structure-preserving clone.",
      },
    ],
  ],
  [
    "packages/plugin-runtime",
    ["isFunctionCapability", "isPluginPanic"].map((exportName) => ({
      identity: { module: "capabilities.ts", exportName },
      reason: "Checks one exact runtime capability without interpreting plugin-owned domain data.",
    })),
  ],
  [
    PATH_ROUTED,
    [
      ...CORE_FINAL_CAPABILITY_IDENTITIES.map(([module, exportName]) => ({
        identity: { module, exportName },
        reason:
          "Checks one exact external capability, discriminant, brand, or bounded protocol condition without projecting domain data.",
      })),
      {
        identity: {
          module: "apps/core/src/tool-server/tools/generate.ts",
          exportName: "writeFileWithUniqueName",
        },
        reason: "Checks the exact Node filesystem EEXIST code before retrying a unique filename.",
      },
    ],
  ],
  [
    "packages/utils",
    [
      {
        identity: { module: "runtime-utils.ts", exportName: "isPanic" },
        reason:
          "Checks exact Panic identity while treating hostile classifier inspection as ordinary opaque failure.",
      },
      {
        identity: { module: "runtime-utils.ts", exportName: "isRecord" },
        reason: "Checks only the exact plain record capability used by boundary projections.",
      },
      {
        identity: {
          module: "model-message-provider-options.ts",
          exportName: "isOpenAICompactionPart",
        },
        reason: "Delegates to the complete OpenAI compaction-part schema decoder.",
      },
    ],
  ],
]);

const INTEGRATED_OPEN_PROTOCOL_ADAPTERS = new Map<string, readonly OpenProtocolAdapter[]>([
  [
    "packages/agent",
    [
      {
        identity: {
          module: "adapters/ai-sdk/support.ts",
          exportName: "projectAiSdkTextStreamPart",
        },
        externalProtocol: { package: "ai", exportName: "TextStreamPart" },
        protocolParameter: 0,
        fallbackVariant: { discriminant: "kind", value: "unsupported" },
        reason:
          "Projects generic AI SDK TextStreamPart tool instantiations into a closed agent stream union.",
      },
    ],
  ],
]);

const EVENT_BUS_CODEC_REGISTRY: EventCodecRegistryRegistration = {
  identity: {
    module: "lilac-codecs.ts",
    exportName: "lilacEventCodecRegistry",
  },
  catalog: { module: "lilac-spec.ts", exportName: "LILAC_EVENTS" },
  catalogHelper: {
    module: "define-lilac-events.ts",
    exportName: "defineLilacEvents",
  },
  registryHelper: {
    module: "define-lilac-events.ts",
    exportName: "createLilacEventCodecRegistry",
  },
};

const WAVE_2_RESULT_DECODERS = new Map<string, readonly ResultDecoderRegistration[]>([
  [
    "packages/claude-code-bridge",
    [
      {
        identity: {
          module: "claude-code-run.ts",
          exportName: "decodeClaudeContextUsage",
        },
        category: "plugin",
        inputParameter: 0,
      },
      {
        identity: {
          module: "claude-code-run.ts",
          exportName: "decodeClaudeStopHookInput",
        },
        category: "plugin",
        inputParameter: 0,
      },
      {
        identity: {
          module: "claude-code-run.ts",
          exportName: "decodeClaudeSessionInfo",
        },
        category: "plugin",
        inputParameter: 0,
      },
    ],
  ],
  [
    "packages/utils",
    ["parseFriendlyByteSizeResult", "parseFriendlyDurationMsResult"].map((exportName) => ({
      identity: { module: "friendly-units.ts", exportName },
      category: "request" as const,
      inputParameter: 0,
    })),
  ],
]);

const UTILS_CODEX_TOKENS_PERSISTED_CODEC = {
  identity: { module: "codex-oauth.ts", exportName: "decodeCodexTokens" },
  inputParameter: 0,
  fixtureCatalog: {
    module: "codex-oauth.ts",
    exportName: "codexTokensCodecCases",
  },
  provenance: ["current", "migrated", "missing-defaulted"],
} as const satisfies PersistedCodecRegistration;

const UTILS_CODEX_TOKENS_PERSISTED_CONSUMER = {
  identity: { module: "codex-oauth.ts", exportName: "readCodexTokensResult" },
  codecs: [UTILS_CODEX_TOKENS_PERSISTED_CODEC.identity],
} as const satisfies PersistedStoreConsumerRegistration;

const INSTALLER_CODEX_TOKENS_PERSISTED_CONSUMER = {
  identity: { module: "src/providers.ts", exportName: "readExistingCodexLogin" },
  codecs: [{ package: "@stanley2058/lilac-utils", ...UTILS_CODEX_TOKENS_PERSISTED_CODEC.identity }],
} as const satisfies PersistedStoreConsumerRegistration;

const CORE_NATIVE_RECORD_PERSISTED_CODEC = {
  identity: {
    module: "packages/native-store/src/codec.ts",
    exportName: "decodeNativeRecord",
  },
  inputParameter: 0,
  fixtureCatalog: {
    module: "packages/native-store/src/codec.ts",
    exportName: "nativeRecordCodecCases",
  },
  provenance: ["current"],
  legacyOutcome: "rejected",
} as const satisfies PersistedCodecRegistration;

const CORE_NATIVE_RECORD_PERSISTED_CONSUMERS = [
  ...[
    "NativeStore.readRecord",
    "NativeStore.readRows",
    "NativeStore.readableRows",
    "NativeStore.replay",
    "NativeStore.displayStatus",
  ].map((exportName) => ({
    module: "packages/native-store/src/store.ts",
    exportName,
  })),
  { module: "packages/native-store/src/store-surface.ts", exportName: "decodeMessageRow" },
  ...[
    "readNativeConversationThreads",
    "readNativeConversationMessages",
    "readNativeDmContextGapMs",
  ].map((exportName) => ({
    module: "packages/native-store/src/conversation-source.ts",
    exportName,
  })),
].map((identity): PersistedStoreConsumerRegistration => ({
  identity,
  codecs: [CORE_NATIVE_RECORD_PERSISTED_CODEC.identity],
}));

const CORE_THREAD_PERSISTED_CODECS = [
  {
    identity: {
      module: "packages/conversation-memory/src/thread-summary-persistence-codec.ts",
      exportName: "decodeConversationThreadSummaryRow",
    },
    inputParameter: 0,
    fixtureCatalog: {
      module: "packages/conversation-memory/src/thread-summary-persistence-codec.ts",
      exportName: "conversationThreadSummaryRowCodecCases",
    },
    provenance: ["current", "missing-defaulted"],
    legacyOutcome: "rejected",
  },
] as const satisfies readonly PersistedCodecRegistration[];

const CORE_THREAD_PERSISTED_CONSUMERS = [
  "ConversationThreadStore.getSummary",
  "ConversationThreadStore.listSummaryEntries",
  "ConversationThreadStore.search",
  "ConversationThreadStore.searchSemantic",
].map((exportName): PersistedStoreConsumerRegistration => ({
  identity: { module: "packages/conversation-memory/src/thread-store.ts", exportName },
  codecs: [CORE_THREAD_PERSISTED_CODECS[0].identity],
}));

const CORE_TRANSCRIPT_PERSISTED_CODECS = [
  ["decodeTranscriptCompactionContext", "transcriptCompactionContextCodecCases"],
  ["decodeTranscriptProviderState", "transcriptProviderStateCodecCases"],
  ["decodeTranscriptRow", "transcriptRowCodecCases"],
  ["decodeCoreSurfaceProjectionRow", "coreSurfaceProjectionRowCodecCases"],
  ["decodeCoreLineageManifestRow", "coreLineageManifestRowCodecCases"],
  ["decodeRecentAgentWriteRow", "recentAgentWriteRowCodecCases"],
  ["decodeDiscoveryRecordRow", "discoveryRecordRowCodecCases"],
  ["decodeSurfaceMessageLinkRow", "surfaceMessageLinkRowCodecCases"],
].map(([exportName, fixtureExportName]): PersistedCodecRegistration => ({
  identity: {
    module: "packages/transcript/src/transcript-persistence-codec.ts",
    exportName,
  },
  inputParameter: 0,
  fixtureCatalog: {
    module: "packages/transcript/src/transcript-persistence-codec.ts",
    exportName: fixtureExportName,
  },
  provenance:
    exportName === "decodeRecentAgentWriteRow" ||
    exportName === "decodeDiscoveryRecordRow" ||
    exportName === "decodeSurfaceMessageLinkRow"
      ? ["current", "migrated"]
      : ["current", "migrated", "missing-defaulted"],
}));

const CORE_RESOURCE_PERSISTED_CODEC = {
  identity: {
    module: "packages/transcript/src/transcript-persistence-codec.ts",
    exportName: "decodeResourceRecordRow",
  },
  inputParameter: 0,
  fixtureCatalog: {
    module: "packages/transcript/src/transcript-persistence-codec.ts",
    exportName: "resourceRecordRowCodecCases",
  },
  provenance: ["current"],
  legacyOutcome: "rejected",
} as const satisfies PersistedCodecRegistration;

const CORE_RESOURCE_PERSISTED_CONSUMER = {
  identity: {
    module: "packages/transcript/src/transcript-store.ts",
    exportName: "decodeResourceRecordRow",
  },
  codecs: [CORE_RESOURCE_PERSISTED_CODEC.identity],
} as const satisfies PersistedStoreConsumerRegistration;

const CORE_TRANSCRIPT_PERSISTED_CONSUMERS = [
  ["decodeTranscriptCompactionContext", [0]],
  ["decodeTranscriptRow", [2]],
  ["decodeCoreSurfaceProjectionRow", [3]],
  ["decodeCoreLineageManifestRow", [4]],
  ["decodeRecentAgentWriteRow", [5]],
  ["decodeDiscoveryRecordRow", [6]],
  ["decodeSurfaceMessageLinkRow", [7]],
].map(([exportName, codecIndexes]): PersistedStoreConsumerRegistration => ({
  identity: {
    module: "packages/transcript/src/transcript-store.ts",
    exportName: String(exportName),
  },
  codecs: (codecIndexes as number[]).map(
    (index) => CORE_TRANSCRIPT_PERSISTED_CODECS[index]!.identity,
  ),
}));

const CORE_CLAUDE_ATTEMPT_PERSISTED_CONSUMER = {
  identity: {
    module: "packages/transcript/src/claude-attempt-lifecycle.ts",
    exportName: "CoreClaudeAttemptLifecycle.reserve",
  },
  codecs: [
    {
      module: "packages/transcript/src/transcript-persistence-codec.ts",
      exportName: "decodeTranscriptRow",
    },
  ],
} as const satisfies PersistedStoreConsumerRegistration;

const CORE_WORKFLOW_ARTIFACT_PERSISTED_CODEC = {
  identity: {
    module: "packages/workflow/src/workflow-artifact-persistence-codec.ts",
    exportName: "decodeWorkflowValueArtifact",
  },
  inputParameter: 0,
  fixtureCatalog: {
    module: "packages/workflow/src/workflow-artifact-persistence-codec.ts",
    exportName: "workflowValueArtifactCodecCases",
  },
  provenance: ["current", "migrated", "missing-defaulted"],
} as const satisfies PersistedCodecRegistration;

const CORE_ANTHROPIC_FALLBACK_CACHE_PERSISTED_CODEC = {
  identity: {
    module: "apps/core/src/agent/anthropic-fallback-cache-codec.ts",
    exportName: "decodeAnthropicFallbackCacheRecord",
  },
  inputParameter: 0,
  fixtureCatalog: {
    module: "apps/core/src/agent/anthropic-fallback-cache-codec.ts",
    exportName: "anthropicFallbackCacheCodecCases",
  },
  provenance: ["current"],
  legacyOutcome: "rejected",
} as const satisfies PersistedCodecRegistration;

const CORE_ANTHROPIC_FALLBACK_CACHE_PERSISTED_CONSUMER = {
  identity: {
    module: "apps/core/src/agent/anthropic-fallback-media.ts",
    exportName: "readAnthropicFallbackCacheIndex",
  },
  codecs: [CORE_ANTHROPIC_FALLBACK_CACHE_PERSISTED_CODEC.identity],
} as const satisfies PersistedStoreConsumerRegistration;

const CORE_WORKFLOW_ROW_PERSISTED_CODEC = {
  identity: {
    module: "packages/workflow/src/workflow-persistence-codec.ts",
    exportName: "decodeWorkflowPersistenceRow",
  },
  inputParameter: 0,
  fixtureCatalog: {
    module: "packages/workflow/src/workflow-persistence-codec.ts",
    exportName: "workflowPersistenceRowCodecCases",
  },
  provenance: ["current", "migrated", "missing-defaulted"],
  missingOutcomes: {
    revision: "missing-rejected",
    run: "missing-rejected",
    operation: "missing-rejected",
    wait: "missing-rejected",
    trigger: "missing-rejected",
    binding: "missing-rejected",
    action: "missing-defaulted",
    dispatch: "missing-rejected",
    receipt: "missing-rejected",
    outbox: "missing-rejected",
    artifact: "missing-rejected",
  },
} as const satisfies PersistedCodecRegistration;

const CORE_WORKFLOW_ROW_PERSISTED_CONSUMERS = [
  "decodeWorkflowRevisionRow",
  "decodeWorkflowRunRow",
  "decodeWorkflowOperationRow",
  "decodeWorkflowWaitRow",
  "decodeWorkflowTriggerRow",
  "decodeWorkflowSurfaceBindingRow",
  "decodeWorkflowSurfaceActionRow",
  "decodeWorkflowRequestDispatchRow",
  "decodeWorkflowRequestTerminalReceiptRow",
  "decodeWorkflowActionOutboxRow",
  "decodeWorkflowArtifactRow",
].map((exportName): PersistedStoreConsumerRegistration => ({
  identity: { module: "packages/workflow/src/workflow-store-rows.ts", exportName },
  codecs: [CORE_WORKFLOW_ROW_PERSISTED_CODEC.identity],
}));

const CORE_WORKFLOW_ARTIFACT_PERSISTED_CONSUMER = {
  identity: {
    module: "packages/workflow/src/workflow-artifact-store.ts",
    exportName: "readWorkflowValueArtifact",
  },
  codecs: [CORE_WORKFLOW_ARTIFACT_PERSISTED_CODEC.identity],
} as const satisfies PersistedStoreConsumerRegistration;

const CORE_AGENT_RUN_OPENED_PERSISTED_CODEC = {
  identity: {
    module: "packages/request-delivery/src/agent-run-journal/index.ts",
    exportName: "decodeAgentRunOpenedPayload",
  },
  inputParameter: 0,
  fixtureCatalog: {
    module: "packages/request-delivery/src/agent-run-journal/index.ts",
    exportName: "agentRunOpenedPayloadCodecCases",
  },
  provenance: ["current"],
  legacyOutcome: "rejected",
} as const satisfies PersistedCodecRegistration;

const CORE_AGENT_RUN_CHECKPOINT_PERSISTED_CODEC = {
  identity: {
    module: "packages/request-delivery/src/agent-run-journal/index.ts",
    exportName: "decodeAgentRunCheckpointPayload",
  },
  inputParameter: 0,
  fixtureCatalog: {
    module: "packages/request-delivery/src/agent-run-journal/index.ts",
    exportName: "agentRunCheckpointPayloadCodecCases",
  },
  provenance: ["current"],
  legacyOutcome: "rejected",
} as const satisfies PersistedCodecRegistration;

const CORE_AGENT_RUN_CHECKPOINT_DELTA_PERSISTED_CODEC = {
  identity: {
    module: "packages/request-delivery/src/agent-run-journal/index.ts",
    exportName: "decodeAgentRunCheckpointDelta",
  },
  inputParameter: 0,
  fixtureCatalog: {
    module: "packages/request-delivery/src/agent-run-journal/index.ts",
    exportName: "agentRunCheckpointDeltaPayloadCodecCases",
  },
  provenance: ["current"],
  legacyOutcome: "rejected",
} as const satisfies PersistedCodecRegistration;

const CORE_AGENT_RUN_TERMINAL_PERSISTED_CODEC = {
  identity: {
    module: "packages/request-delivery/src/agent-run-journal/index.ts",
    exportName: "decodeAgentRunTerminalPayload",
  },
  inputParameter: 0,
  fixtureCatalog: {
    module: "packages/request-delivery/src/agent-run-journal/index.ts",
    exportName: "agentRunTerminalPayloadCodecCases",
  },
  provenance: ["current"],
  legacyOutcome: "rejected",
} as const satisfies PersistedCodecRegistration;

const CORE_AGENT_RUN_JOURNAL_PERSISTED_CONSUMER = {
  identity: {
    module: "packages/request-delivery/src/agent-run-journal/index.ts",
    exportName: "SqliteAgentRunJournal.#decodeHead",
  },
  codecs: [CORE_AGENT_RUN_TERMINAL_PERSISTED_CODEC.identity],
} as const satisfies PersistedStoreConsumerRegistration;

const CORE_AGENT_RUN_OPENED_EVENT_PERSISTED_CONSUMER = {
  identity: {
    module: "packages/request-delivery/src/agent-run-journal/index.ts",
    exportName: "SqliteAgentRunJournal.#validateHeadEvents",
  },
  codecs: [CORE_AGENT_RUN_OPENED_PERSISTED_CODEC.identity],
} as const satisfies PersistedStoreConsumerRegistration;

const CORE_AGENT_RUN_CHECKPOINT_CHAIN_PERSISTED_CONSUMER = {
  identity: {
    module: "packages/request-delivery/src/agent-run-journal/index.ts",
    exportName: "SqliteAgentRunJournal.#decodeCheckpointChain",
  },
  codecs: [
    CORE_AGENT_RUN_CHECKPOINT_PERSISTED_CODEC.identity,
    CORE_AGENT_RUN_CHECKPOINT_DELTA_PERSISTED_CODEC.identity,
  ],
} as const satisfies PersistedStoreConsumerRegistration;

const CORE_AGENT_RUN_JOURNAL_ENCODER_CONSUMERS = [
  {
    identity: {
      module: "packages/request-delivery/src/agent-run-journal/index.ts",
      exportName: "openedPayload",
    },
    codecs: [CORE_AGENT_RUN_OPENED_PERSISTED_CODEC.identity],
  },
  {
    identity: {
      module: "packages/request-delivery/src/agent-run-journal/index.ts",
      exportName: "terminalPayload",
    },
    codecs: [CORE_AGENT_RUN_TERMINAL_PERSISTED_CODEC.identity],
  },
] as const satisfies readonly PersistedStoreConsumerRegistration[];

const UTILS_SQLITE_TRANSACTION_ADAPTER_IDENTITY = {
  package: "@stanley2058/lilac-utils",
  module: "persistence.ts",
  exportName: "runBunSqliteTransaction",
} as const satisfies PackageSymbolIdentity;

const CORE_SQLITE_TRANSACTION_CONSUMERS = [
  {
    module: "packages/native-store/src/store.ts",
    exportName: "nativeStoreTransaction",
  },
  {
    module: "packages/conversation-memory/src/thread-store.ts",
    exportName: "ConversationThreadStore.upsertSummary",
  },
  {
    module: "packages/request-delivery/src/sqlite-store.ts",
    exportName: "transaction",
  },
  {
    module: "packages/request-delivery/src/agent-run-journal/index.ts",
    exportName: "transaction",
  },
  {
    module: "packages/transcript/src/transcript-store.ts",
    exportName: "SqliteTranscriptStore.saveRequestTranscript",
  },
  ...[
    "SqliteTranscriptStore.pruneRetentionInTransaction",
    "SqliteTranscriptStore.admitCoreSurfaceProjection",
    "SqliteTranscriptStore.unlinkSurfaceMessage",
    "SqliteTranscriptStore.deleteUnlinkedCheckpointCandidate",
    "SqliteTranscriptStore.reserveCoreNamedClaudeSessionAttempt",
    "SqliteTranscriptStore.recordCoreNamedClaudeSessionAttemptOutcome",
    "SqliteTranscriptStore.publishCoreNamedClaudeSuccess",
    "SqliteTranscriptStore.promoteCoreNamedClaudeSessionBinding",
    "SqliteTranscriptStore.reserveCorePrimaryClaudeSessionAttempt",
    "SqliteTranscriptStore.recordCorePrimaryClaudeSessionAttemptOutcome",
    "SqliteTranscriptStore.publishCorePrimaryClaudeSuccess",
    "SqliteTranscriptStore.promoteCorePrimaryClaudeSessionBinding",
    "SqliteTranscriptStore.registerOrGet",
    "SqliteTranscriptStore.compareAndSwapCache",
    "SqliteTranscriptStore.finalizeUnretained",
    "SqliteTranscriptStore.retainAgentRunCheckpointBlobs",
    "SqliteTranscriptStore.replaceAgentRunCheckpointBlobs",
    "SqliteTranscriptStore.reconcileAgentRunCheckpointBlobs",
    "SqliteTranscriptStore.reconcileNativeTranscriptReferences",
  ].map((exportName) => ({
    module: "packages/transcript/src/transcript-store.ts",
    exportName,
  })),
  {
    module: "packages/workflow/src/durable-workflow-store.ts",
    exportName: "DurableWorkflowStore.createInvocation",
  },
  {
    module: "packages/workflow/src/durable-workflow-store.ts",
    exportName: "DurableWorkflowStore.applySurfaceAction",
  },
  {
    module: "packages/workflow/src/durable-workflow-store.ts",
    exportName: "runWorkflowTransaction",
  },
  {
    module: "packages/workflow/src/workflow-migrations.ts",
    exportName: "applyWorkflowSchemaMigrations",
  },
  ...[
    "SqliteQuestionStore.create",
    "SqliteQuestionStore.replaceTokens",
    "SqliteQuestionStore.applyAnswer",
    "SqliteQuestionStore.interruptPending",
  ].map((exportName) => ({
    module: "packages/request-delivery/src/question-store.ts",
    exportName,
  })),
  ...["SqliteJobStore.reserve", "SqliteJobStore.finish", "SqliteJobStore.claimWake"].map(
    (exportName) => ({
      module: "packages/execution/src/jobs/job-store.ts",
      exportName,
    }),
  ),
].map((identity): SqliteTransactionConsumerRegistration => ({
  identity,
  adapter: UTILS_SQLITE_TRANSACTION_ADAPTER_IDENTITY,
}));

const CORE_EVENT_DELIVERY_CONSUMERS = [
  {
    identity: {
      module: "packages/surface-native/src/deferred-sends.ts",
      exportName: "subscribeNativeDeferredSends",
    },
    apiPackage: "@stanley2058/lilac-event-bus",
    operations: ["subscribeTopic"],
  },
  {
    identity: {
      module: "packages/surface-native/src/runtime.ts",
      exportName: "createNativeRuntime.startOutput",
    },
    apiPackage: "@stanley2058/lilac-event-bus",
    operations: ["subscribeTopic"],
  },
  {
    identity: {
      module: "packages/request-delivery/src/durable-request-bus.ts",
      exportName: "createDurableCoreRequestBus",
    },
    apiPackage: "@stanley2058/lilac-event-bus",
    operations: ["subscribeTopic", "fetchTopic"],
  },
  {
    identity: {
      module: "apps/core/src/heartbeat/heartbeat-service.ts",
      exportName: "startHeartbeatServiceResult.startHeartbeatLifecycleResult",
    },
    apiPackage: "@stanley2058/lilac-event-bus",
    operations: ["subscribeTopic"],
  },
  {
    identity: {
      module: "apps/core/src/surface/bridge/bus-agent-runner.ts",
      exportName: "startBusAgentRunner",
    },
    apiPackage: "@stanley2058/lilac-event-bus",
    operations: ["subscribeTopic"],
  },
  {
    identity: {
      module: "packages/surface-discord/src/discord-request-router.ts",
      exportName: "startDiscordRequestRouter",
    },
    apiPackage: "@stanley2058/lilac-event-bus",
    operations: ["subscribeTopic"],
  },
  {
    identity: {
      module: "apps/core/src/surface/bridge/subscribe-from-bus.ts",
      exportName: "bridgeBusToAdapter",
    },
    apiPackage: "@stanley2058/lilac-event-bus",
    operations: ["subscribeTopic"],
  },
  {
    identity: {
      module: "packages/workflow/src/workflow-action-resolver.ts",
      exportName: "startWorkflowActionResolver.startWorkflowActionSubscriptionResult",
    },
    apiPackage: "@stanley2058/lilac-event-bus",
    operations: ["subscribeTopic"],
  },
  {
    identity: {
      module: "packages/workflow/src/workflow-engine.ts",
      exportName: "WorkflowEngine.subscribeLifecycle",
    },
    apiPackage: "@stanley2058/lilac-event-bus",
    operations: ["subscribeTopic"],
  },
  {
    identity: {
      module: "packages/workflow/src/workflow-engine.ts",
      exportName: "WorkflowEngine.startWakeSubscription",
    },
    apiPackage: "@stanley2058/lilac-event-bus",
    operations: ["subscribeTopic"],
  },
  {
    identity: {
      module: "packages/workflow/src/workflow-engine.ts",
      exportName: "WorkflowEngine.waitForAgentRequest",
    },
    apiPackage: "@stanley2058/lilac-event-bus",
    operations: ["subscribeTopic", "fetchTopic"],
  },
  {
    identity: {
      module: "packages/workflow/src/workflow-live-parent-bridge.ts",
      exportName: "WorkflowLiveParentBridge.start",
    },
    apiPackage: "@stanley2058/lilac-event-bus",
    operations: ["subscribeTopic"],
  },
  {
    identity: {
      module: "packages/workflow/src/workflow-live-parent-bridge.ts",
      exportName: "WorkflowLiveParentBridge.ensureChildOutputSubscription",
    },
    apiPackage: "@stanley2058/lilac-event-bus",
    operations: ["subscribeTopic"],
  },
  {
    identity: {
      module: "packages/workflow/src/workflow-live-parent-bridge.ts",
      exportName: "WorkflowLiveParentBridge.replayChildToolCalls",
    },
    apiPackage: "@stanley2058/lilac-event-bus",
    operations: ["fetchTopic"],
  },
  {
    identity: {
      module: "packages/workflow/src/workflow-progress-projector.ts",
      exportName: "WorkflowProgressProjector.startWorkflowProgressSubscriptionResult",
    },
    apiPackage: "@stanley2058/lilac-event-bus",
    operations: ["subscribeTopic"],
  },
  {
    identity: {
      module: "packages/workflow/src/workflow-wait-resolver.ts",
      exportName: "WorkflowWaitResolver.startWorkflowWaitSubscriptionResult",
    },
    apiPackage: "@stanley2058/lilac-event-bus",
    operations: ["subscribeTopic"],
  },
] as const satisfies readonly EventDeliveryConsumerRegistration[];

const CORE_COMPATIBILITY_OUTPUTS: readonly CompatibilityOutput[] = [
  {
    sink: {
      kind: "local",
      module: "apps/core/src/tool-server/create-tool-server.ts",
      exportName: "createToolServer.post.<callback@2>@2",
    },
    category: "http",
    reason: "Projects Level-2 Results to the established strict Core tool-server wire envelope.",
  },
];

const STRUCTURED_LOGGERS = [
  "debug",
  "error",
  "fatal",
  "info",
  "log",
  "logDebug",
  "logError",
  "logFatal",
  "logInfo",
  "logWarn",
  "warn",
].map((exportName) => ({
  sink: { kind: "external" as const, package: "@stanley2058/simple-module-logger", exportName },
  reason: "Core logger arguments are generically serialized in text or JSONL output.",
}));

/** These modules log a TaggedError without its redacting formatter. Fix them; do not add others. */
const UNREDACTED_LOG_MODULES = [
  "packages/event-bus/redis-streams-bus.ts",
  "packages/tool-results/src/blob-tool-result-artifact-store.ts",
  "packages/tool-results/src/tool-result-output-normalizer.ts",
].map(locateModule);

function structuredLoggersOf(root: string): readonly StructuredLogger[] {
  const uncheckedModules = UNREDACTED_LOG_MODULES.filter(({ workspace }) => workspace === root).map(
    ({ module }) => module,
  );
  if (uncheckedModules.length === 0) return STRUCTURED_LOGGERS;
  return STRUCTURED_LOGGERS.map((logger) => ({ ...logger, uncheckedModules }));
}

const TAGGED_ERROR_FORMATTERS: readonly { readonly sink: CompatibilitySink }[] = [
  {
    sink: {
      kind: "external",
      package: "@stanley2058/lilac-utils",
      exportName: "formatTaggedErrorForLog",
    },
  },
  {
    sink: {
      kind: "local",
      module: "apps/core/src/tool-server/create-tool-server.ts",
      exportName: "toolServerTaggedErrorLogProjection",
    },
  },
  ...["formatBridgeLogContext", "formatBridgeTaggedErrorForLog"].map((exportName) => ({
    sink: {
      kind: "local" as const,
      module: "packages/surface-contracts/src/bridge-log.ts",
      exportName,
    },
  })),
  {
    sink: {
      kind: "local",
      module: "apps/core/src/agent/claude-composition.ts",
      exportName: "formatClaudeLifecycleLogFields",
    },
  },
];

export function ruleZonesOf(
  registrations: Omit<WorkspaceArchitecture, "ruleZones">,
): WorkspaceArchitecture["ruleZones"] {
  const exact = [...requiredExactRuleModules(registrations)].map(([rule, modules]) => [
    rule,
    [...modules].map((include) => ({ include })),
  ]);
  return { ...DEFAULT_RULE_ZONES, ...Object.fromEntries(exact) };
}

function preciseExceptionAdapter([module, exportName]: PreciseExceptionIdentity): ExceptionAdapter {
  return {
    identity: { module, exportName },
    category: "compatibility",
    externalApi: { package: "global", exportName: "language host failure signal" },
    direction: "signal-host",
    reason: "Signals an owned failure through this exact callable's host contract.",
  };
}

const ARCHITECTURE_WORKSPACES = ACTIVE_WORKSPACES.map(([root, packageName]) => {
  const registrations = {
    ...EMPTY_POLICY,
    eventCodecRegistries: root === "packages/event-bus" ? [EVENT_BUS_CODEC_REGISTRY] : [],
    toolCodecRegistries: [],
    resultDecoders: registrationsOf(WAVE_2_RESULT_DECODERS, root),
    unknownFreeModules: [],
    persistedCodecs: [
      ...(root === "packages/utils" ? [UTILS_CODEX_TOKENS_PERSISTED_CODEC] : []),
      ...routeRegistrations<PersistedCodecRegistration>(root, [
        CORE_NATIVE_RECORD_PERSISTED_CODEC,
        ...CORE_THREAD_PERSISTED_CODECS,
        ...CORE_TRANSCRIPT_PERSISTED_CODECS,
        CORE_RESOURCE_PERSISTED_CODEC,
        CORE_AGENT_RUN_OPENED_PERSISTED_CODEC,
        CORE_AGENT_RUN_CHECKPOINT_PERSISTED_CODEC,
        CORE_AGENT_RUN_CHECKPOINT_DELTA_PERSISTED_CODEC,
        CORE_AGENT_RUN_TERMINAL_PERSISTED_CODEC,
        CORE_WORKFLOW_ARTIFACT_PERSISTED_CODEC,
        CORE_WORKFLOW_ROW_PERSISTED_CODEC,
        CORE_ANTHROPIC_FALLBACK_CACHE_PERSISTED_CODEC,
      ]),
    ],
    persistedStoreConsumers: [
      ...(root === "apps/installer" ? [INSTALLER_CODEX_TOKENS_PERSISTED_CONSUMER] : []),
      ...(root === "packages/utils" ? [UTILS_CODEX_TOKENS_PERSISTED_CONSUMER] : []),
      ...routeRegistrations<PersistedStoreConsumerRegistration>(root, [
        ...CORE_NATIVE_RECORD_PERSISTED_CONSUMERS,
        ...CORE_THREAD_PERSISTED_CONSUMERS,
        ...CORE_TRANSCRIPT_PERSISTED_CONSUMERS,
        CORE_CLAUDE_ATTEMPT_PERSISTED_CONSUMER,
        CORE_RESOURCE_PERSISTED_CONSUMER,
        CORE_AGENT_RUN_JOURNAL_PERSISTED_CONSUMER,
        CORE_AGENT_RUN_OPENED_EVENT_PERSISTED_CONSUMER,
        CORE_AGENT_RUN_CHECKPOINT_CHAIN_PERSISTED_CONSUMER,
        ...CORE_AGENT_RUN_JOURNAL_ENCODER_CONSUMERS,
        CORE_WORKFLOW_ARTIFACT_PERSISTED_CONSUMER,
        CORE_ANTHROPIC_FALLBACK_CACHE_PERSISTED_CONSUMER,
        ...CORE_WORKFLOW_ROW_PERSISTED_CONSUMERS,
      ]),
    ],
    sqliteTransactionAdapters:
      root === "packages/utils"
        ? [
            {
              identity: {
                module: "persistence.ts",
                exportName: "runBunSqliteTransaction",
              },
              databaseParameter: 0,
              operationParameter: 1,
              rollbackSentinel: {
                module: "persistence.ts",
                exportName: "BunSqliteRollbackSentinel",
              },
              panicClassifier: {
                package: "better-result",
                exportName: "Panic.is",
              },
              driverErrorClassifier: {
                module: "persistence.ts",
                exportName: "classifyBunSqliteDriverFailure",
              },
            },
          ]
        : [],
    sqliteTransactionConsumers: routeRegistrations(root, CORE_SQLITE_TRANSACTION_CONSUMERS),
    rawEventMessageBoundaries:
      root === "packages/event-bus"
        ? [
            {
              identity: {
                module: "raw-bus.ts",
                exportName: "RawBus.subscribe",
              },
              messageType: {
                package: "@stanley2058/lilac-event-bus",
                exportName: "Message",
              },
              handlerParameter: 2,
              messageParameter: 0,
              contextParameter: 1,
            },
            {
              identity: {
                module: "redis-streams-bus.ts",
                exportName: "RedisStreamsBus.subscribe",
              },
              messageType: {
                package: "@stanley2058/lilac-event-bus",
                exportName: "Message",
              },
              handlerParameter: 2,
              messageParameter: 0,
              contextParameter: 1,
            },
          ]
        : [],
    eventDeliveryApis:
      root === "packages/event-bus"
        ? [
            {
              identity: {
                module: "lilac-bus.ts",
                exportName: "LilacBus.subscribeTopic",
              },
              handlerParameter: 2,
              handlerMessageParameter: 0,
              handlerContextParameter: 1,
              deliveryPolicy: {
                module: "event-delivery.ts",
                exportName: "applyEventDeliveryPolicy",
              },
              deliveryErrorParameter: 0,
            },
          ]
        : [],
    eventDeliveryConsumers: routeRegistrations<EventDeliveryConsumerRegistration>(
      root,
      CORE_EVENT_DELIVERY_CONSUMERS,
    ),
    compatibilityOutputs: registrationRouter.routeSinks(root, CORE_COMPATIBILITY_OUTPUTS),
    boundaryDecoders: routeRegistrations(root, BOUNDARY_DECODER_REGISTRATIONS),
    openProtocolAdapters: registrationsOf(INTEGRATED_OPEN_PROTOCOL_ADAPTERS, root),
    opaqueUnknown: [
      ...(root === "packages/event-bus"
        ? ([
            {
              identity: {
                module: "event-delivery.ts",
                exportName: "EventDeliveryFatalReporter.report",
              },
              reason:
                "The fatal reporter contract carries an opaque rejected value to the registered defect supervisor.",
            },
            {
              identity: {
                module: "redis-streams-bus.ts",
                exportName: "RedisStreamsBus.subscribe.reportFatal",
              },
              reason: "Reports an opaque handler or dependency defect without domain inspection.",
            },
            {
              identity: {
                module: "redis-streams-bus.ts",
                exportName: "RedisStreamsBus.subscribe.readFailure",
              },
              reason: "Preserves an opaque Redis read exception as a transport failure cause.",
            },
          ] satisfies readonly ReasonedSymbolException[])
        : []),
      ...routeRegistrations(root, [
        {
          identity: {
            module: "packages/utils/mcp-error-format.ts",
            exportName: "safeMcpErrorText",
          },
          reason: "Redacts and bounds an opaque external exception for the compatibility response.",
        },
        {
          identity: {
            module: "packages/utils/runtime-error-format.ts",
            exportName: "captureRuntimeError",
          },
          reason: "Classifies an opaque caught exception into a closed set of capture kinds.",
        },
        {
          identity: {
            module: "packages/utils/mcp-error-format.ts",
            exportName: "opaqueErrorMessage",
          },
          reason: "Formats an opaque external exception without inspecting domain structure.",
        },
        ...[
          [
            "packages/conversation-memory/src/discovery-service.ts",
            "DiscoveryService.searchResult.catch",
          ],
          [
            "packages/conversation-memory/src/discovery-service.ts",
            "DiscoveryService.closeResult.catch",
          ],
          ["apps/core/src/heartbeat/heartbeat-service.ts", "reloadHeartbeatCoreConfig"],
          ["apps/core/src/heartbeat/heartbeat-service.ts", "computeHeartbeatCronAtMs"],
          ["apps/core/src/shared/agent-output-activity.ts", "createAgentOutputActivityPublisher"],
        ].map(([module, exportName]) => ({
          identity: { module: module!, exportName: exportName! },
          reason: "Carries one opaque external rejection only at its immediate adapter boundary.",
        })),
      ]),
      ...registrationsOf(INTEGRATED_OPAQUE_UNKNOWN, root),
    ],
    capabilityPredicates: [
      ...routeRegistrations(root, [
        {
          identity: {
            module: "packages/utils/sqlite.ts",
            exportName: "isSqliteBusyError",
          },
          reason: "Checks only the SQLite busy/locked error-message capability.",
        },
        {
          identity: {
            module: "packages/event-bus/is-adapter-platform.ts",
            exportName: "isAdapterPlatform",
          },
          reason: "Checks exact membership in the closed adapter platform string union.",
        },
        {
          identity: {
            module: "packages/surface-contracts/src/adapter.ts",
            exportName: "hasSurfaceChannelScopeResolver",
          },
          reason:
            "Checks the exact optional Discord channel scope lookup capability preserved by the descriptor-bound facade.",
        },
        ...["requiredString", "requiredTimestamp"].map((exportName) => ({
          identity: {
            module: "packages/request-delivery/src/sqlite-store.ts",
            exportName,
          },
          reason:
            "Checks one primitive SQLite field capability before constructing a typed request-delivery record.",
        })),
      ]),
      ...registrationsOf(INTEGRATED_CAPABILITY_PREDICATES, root),
    ],
    exceptionAdapters: [
      ...(REVIEWED_EXCEPTION_ADAPTERS[root] ?? []),
      ...routeRegistrations(root, CORE_REVIEWED_EXCEPTION_ADAPTERS),
      ...(PRECISE_EXCEPTION_IDENTITIES[root] ?? []).map(preciseExceptionAdapter),
      ...routeRegistrations(root, CORE_PRECISE_EXCEPTION_IDENTITIES.map(preciseExceptionAdapter)),
    ],
    structuredLoggers: structuredLoggersOf(root),
    taggedErrorFormatters: registrationRouter
      .routeSinks(root, TAGGED_ERROR_FORMATTERS)
      .map(({ sink }) => sink),
    name: root,
    packageName,
    root,
    tsconfig: `${root}/tsconfig.json`,
  } satisfies WorkspaceArchitecture;
  return {
    ...registrations,
    operationalResultApis: [
      ...registeredResultBoundaries(registrations),
      ...routeRegistrations(root, OPERATIONAL_RESULT_API_REGISTRATIONS),
    ],
    ruleZones: ruleZonesOf(registrations),
  };
});

function exceptionAdapterKey(
  workspace: string,
  { module, exportName }: SymbolIdentity,
  direction: ExceptionDirection,
): string {
  return `${workspace}\0${module}\0${exportName}\0${direction}`;
}

/** What `PRECISE_EXCEPTION_IDENTITIES` claims about a callable follows from its name. */
function preciseExceptionDirection(exportName: string): ExceptionDirection {
  return exportName.startsWith("preserve") ? "observe-panic" : "signal-host";
}

const PRECISE_EXCEPTION_ADAPTER_KEYS = new Set([
  ...Object.entries(PRECISE_EXCEPTION_IDENTITIES).flatMap(([workspace, identities]) =>
    identities.map(([module, exportName]) =>
      exceptionAdapterKey(workspace, { module, exportName }, preciseExceptionDirection(exportName)),
    ),
  ),
  ...FINAL_EXCEPTION_IDENTITIES.signals.map((identity) =>
    exceptionAdapterKey(
      identity.workspace,
      identity,
      preciseExceptionDirection(identity.exportName),
    ),
  ),
]);

const REVIEWED_PANIC_ADAPTER_KEYS = new Set(
  FINAL_EXCEPTION_IDENTITIES.reviewedPanics.map((identity) =>
    exceptionAdapterKey(identity.workspace, identity, "observe-panic"),
  ),
);

const FATAL_SIGNAL_ADAPTER_KEYS = new Set(
  FINAL_EXCEPTION_IDENTITIES.fatalSignals.map((identity) =>
    exceptionAdapterKey(identity.workspace, identity, "signal-host"),
  ),
);

function exceptionAdapterSyntaxKinds(
  direction: ExceptionAdapter["direction"],
): readonly ExceptionAdapterSyntaxKind[] {
  switch (direction) {
    case "signal-host":
      return ["throw-statement", "host-rejection-call", "registered-host-signal-call"];
    case "observe-panic":
      return ["panic-observation"];
  }
}

function exceptionAdapterProvenance(
  workspace: string,
  adapter: ExceptionAdapter,
): ExceptionAdapterProvenance {
  const key = exceptionAdapterKey(workspace, adapter.identity, adapter.direction);
  if (PRECISE_EXCEPTION_ADAPTER_KEYS.has(key)) return "precise-exception-identities";
  if (REVIEWED_PANIC_ADAPTER_KEYS.has(key)) return "core-reviewed-panic-identities";
  if (FATAL_SIGNAL_ADAPTER_KEYS.has(key)) return "core-fatal-signal-identities";
  return "workspace-reviewed-manifest";
}

function exceptionAdapterRelationship(
  workspace: string,
  packageName: string,
  adapter: ExceptionAdapter,
): ExceptionAdapterRelationship {
  if (adapter.externalApi.package === "global") return "language-runtime";
  if (adapter.externalApi.package === "Intl") return "language-runtime";
  if (
    adapter.externalApi.package === "better-result" &&
    adapter.externalApi.exportName === "Panic.is"
  ) {
    return "panic-brand";
  }
  if (
    adapter.direction === "signal-host" &&
    (adapter.category === "result-to-framework" ||
      adapter.category === "rollback" ||
      adapter.category === "defect-supervisor")
  ) {
    return "host-contract";
  }
  return "external-package";
}

export const APPROVED_EXCEPTION_ADAPTER_CATALOG = ARCHITECTURE_WORKSPACES.flatMap((workspace) =>
  workspace.exceptionAdapters.map((adapter): ApprovedExceptionAdapter => ({
    workspace: workspace.name,
    callable: adapter.identity,
    category: adapter.category,
    externalApi: adapter.externalApi,
    mode: adapter.direction,
    syntaxKinds: exceptionAdapterSyntaxKinds(adapter.direction),
    relationship: exceptionAdapterRelationship(workspace.name, workspace.packageName, adapter),
    provenance: exceptionAdapterProvenance(workspace.name, adapter),
    reason: adapter.reason,
  })),
);

function approvedExceptionAdapterCatalogSha256(
  approvals: readonly ApprovedExceptionAdapter[],
): string {
  const hash = createHash("sha256");
  for (const approval of approvals) {
    hash.update(
      JSON.stringify([
        approval.workspace,
        approval.callable.module,
        approval.callable.exportName,
        approval.category,
        approval.externalApi.package,
        approval.externalApi.exportName,
        approval.mode,
        approval.syntaxKinds,
        approval.relationship,
        approval.provenance,
        approval.reason,
      ]),
    );
    hash.update("\n");
  }
  return hash.digest("hex");
}

export const APPROVED_EXCEPTION_ADAPTER_CATALOG_SHA256 =
  "86cec07ae69b3e96a782c8c503988d37e4b50d2aebb2614612a243062b703ddb";

export const architectureManifest = {
  version: 1,
  approvedExceptionAdapters: APPROVED_EXCEPTION_ADAPTER_CATALOG,
  approvedExceptionAdapterCatalogSha256: APPROVED_EXCEPTION_ADAPTER_CATALOG_SHA256,
  workspaces: ARCHITECTURE_WORKSPACES,
} satisfies ArchitectureManifest;

function requireNonempty(value: string, description: string): void {
  if (!value.trim()) throw new Error(`Architecture manifest ${description} must be nonempty.`);
}

function requireExactIdentity(identity: SymbolIdentity, description: string): void {
  requireNonempty(identity.module, `${description} module`);
  requireNonempty(identity.exportName, `${description} exportName`);
  if (
    identity.module.includes("*") ||
    identity.exportName.includes("*") ||
    identity.exportName === "<module>"
  ) {
    throw new Error(
      `Architecture manifest ${description} must name an exact symbol: ${identity.module}#${identity.exportName}.`,
    );
  }
}

function requireExactModule(module: string, description: string): void {
  requireNonempty(module, `${description} module`);
  if (module.includes("*")) {
    throw new Error(`Architecture manifest ${description} must name an exact module: ${module}.`);
  }
}

function requireExactExceptionAdapterIdentity(adapter: ExceptionAdapter): void {
  if (adapter.identity.exportName !== "<module>") {
    requireExactIdentity(adapter.identity, "exception adapter");
    return;
  }
  requireExactModule(adapter.identity.module, "module entrypoint exception adapter");
  if (adapter.category !== "compatibility" || adapter.direction !== "signal-host") {
    throw new Error(
      `Architecture manifest module entrypoint exception adapter must signal an exact compatibility host contract: ${adapter.identity.module}.`,
    );
  }
}

function identityKey(identity: SymbolIdentity): string {
  return `${identity.module}#${identity.exportName}`;
}

function approvedExceptionAdapterKey(
  workspace: string,
  identity: SymbolIdentity,
  direction: ExceptionAdapter["direction"],
): string {
  return `${workspace}/${identityKey(identity)}@${direction}`;
}

function exceptionAdapterMatchesApproval(
  adapter: ExceptionAdapter,
  approval: ApprovedExceptionAdapter,
): boolean {
  return (
    identityKey(adapter.identity) === identityKey(approval.callable) &&
    adapter.category === approval.category &&
    adapter.externalApi.package === approval.externalApi.package &&
    adapter.externalApi.exportName === approval.externalApi.exportName &&
    adapter.direction === approval.mode &&
    adapter.reason === approval.reason
  );
}

function requireParameterIndex(value: number, description: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Architecture manifest ${description} must be a nonnegative integer.`);
  }
}

function requireUniqueValues(values: readonly string[], description: string): Set<string> {
  const unique = new Set<string>();
  for (const value of values) {
    requireNonempty(value, description);
    if (unique.has(value)) {
      throw new Error(`Architecture manifest ${description} contains duplicate '${value}'.`);
    }
    unique.add(value);
  }
  return unique;
}

function requiredExactRuleModules(
  workspace: Omit<WorkspaceArchitecture, "ruleZones">,
): ReadonlyMap<ArchitectureRule, ReadonlySet<string>> {
  const modules = new Map<ArchitectureRule, Set<string>>();
  const add = (rule: ArchitectureRule, module: string): void => {
    const registered = modules.get(rule) ?? new Set<string>();
    registered.add(module);
    modules.set(rule, registered);
  };
  for (const { identity } of workspace.openProtocolAdapters) {
    add("architecture/open-protocol-normalization", identity.module);
  }
  for (const { identity } of workspace.eventCodecRegistries) {
    add("architecture/complete-event-codec-registry", identity.module);
  }
  for (const { identity, aliases } of workspace.toolCodecRegistries) {
    for (const registered of [identity, ...aliases]) {
      add("architecture/complete-tool-codec-registry", registered.module);
    }
  }
  for (const { identity } of workspace.resultDecoders) {
    add("architecture/result-decoder-contract", identity.module);
  }
  for (const { module } of workspace.unknownFreeModules) {
    add("architecture/unknown-free-module", module);
  }
  for (const { identity } of workspace.persistedCodecs) {
    add("architecture/persisted-codec-contract", identity.module);
    add("architecture/persisted-codec-fixture-catalog", identity.module);
  }
  for (const { identity } of workspace.persistedStoreConsumers) {
    add("architecture/persisted-codec-contract", identity.module);
  }
  for (const { identity } of workspace.sqliteTransactionAdapters) {
    add("architecture/sqlite-transaction-adapter-contract", identity.module);
    add("architecture/no-result-err-in-sqlite-callback", identity.module);
  }
  for (const { identity } of workspace.sqliteTransactionConsumers) {
    add("architecture/sqlite-transaction-consumer", identity.module);
    add("architecture/no-result-err-in-sqlite-callback", identity.module);
  }
  for (const { identity } of workspace.rawEventMessageBoundaries) {
    add("architecture/raw-event-message-boundary", identity.module);
  }
  for (const { identity, deliveryPolicy } of workspace.eventDeliveryApis) {
    add("architecture/event-handler-result", identity.module);
    add("architecture/event-delivery-policy-exhaustiveness", deliveryPolicy.module);
  }
  return modules;
}

/** The callables whose registration as another Result contract also makes them operational Result APIs. */
function registeredResultBoundaries(
  workspace: Omit<WorkspaceArchitecture, "ruleZones">,
): readonly SymbolIdentity[] {
  return [
    ...workspace.resultDecoders.map(({ identity }) => identity),
    ...workspace.persistedCodecs.map(({ identity }) => identity),
    ...workspace.persistedStoreConsumers.map(({ identity }) => identity),
    ...workspace.sqliteTransactionAdapters.map(({ identity }) => identity),
    ...workspace.sqliteTransactionConsumers.map(({ identity }) => identity),
    ...workspace.eventDeliveryApis.map(({ identity }) => identity),
  ];
}

export function assertBlobStorageArchitecturePolicyIntegrity(
  manifest: ArchitectureManifest,
  policy: BlobStorageArchitecturePolicy = BLOB_STORAGE_ARCHITECTURE_POLICY,
): void {
  const storage = manifest.workspaces.find(
    (workspace) => workspace.name === policy.storageWorkspace,
  );
  if (!storage) return;
  if (storage.packageName !== policy.storagePackage) {
    throw new Error(
      `Blob storage workspace ${policy.storageWorkspace} must own package ${policy.storagePackage}.`,
    );
  }
  const inactiveExemption = policy.inlineBlobExemptWorkspaces.find(
    (name) => !manifest.workspaces.some((workspace) => workspace.name === name),
  );
  if (inactiveExemption) {
    throw new Error(`Blob storage policy exempts inactive workspace ${inactiveExemption}.`);
  }
  for (const registrations of [
    policy.eventSchemaModules,
    policy.adapterFactoryOwners,
    policy.closeOwnerModules,
    policy.materializationModules,
    policy.allowedBlobColumns,
  ]) {
    const seen = new Set<string>();
    for (const registration of registrations) {
      requireNonempty(registration.workspace, "blob storage policy workspace");
      requireNonempty(registration.module, "blob storage policy module");
      if (!manifest.workspaces.some((workspace) => workspace.name === registration.workspace)) {
        throw new Error(
          `Blob storage policy module ${registration.workspace}/${registration.module} references an inactive workspace.`,
        );
      }
      const key = `${registration.workspace}\0${registration.module}`;
      if (seen.has(key)) {
        throw new Error(
          `Duplicate blob storage policy module ${registration.workspace}/${registration.module}.`,
        );
      }
      seen.add(key);
    }
  }
  requireUniqueValues(policy.adapterFactoryExports, "blob storage adapter factory exports");
}

export function assertArchitectureManifestIntegrity(manifest: ArchitectureManifest): void {
  assertBlobStorageArchitecturePolicyIntegrity(manifest);
  const workspacesByName = new Map(
    manifest.workspaces.map((workspace) => [workspace.name, workspace] as const),
  );
  const hasExceptionAdapters = manifest.workspaces.some(
    (workspace) => workspace.exceptionAdapters.length > 0,
  );
  if (
    hasExceptionAdapters &&
    (manifest.approvedExceptionAdapters === undefined ||
      manifest.approvedExceptionAdapterCatalogSha256 === undefined)
  ) {
    throw new Error(
      "Architecture manifests with exception adapters must declare the approved global catalog and its exact digest.",
    );
  }
  if (
    (manifest.approvedExceptionAdapters === undefined) !==
    (manifest.approvedExceptionAdapterCatalogSha256 === undefined)
  ) {
    throw new Error(
      "Architecture manifest approved exception adapters and catalog digest must be declared together.",
    );
  }
  const approvedExceptionAdapters = new Map<string, ApprovedExceptionAdapter>();
  if (manifest.approvedExceptionAdapterCatalogSha256 !== undefined) {
    const actualDigest = approvedExceptionAdapterCatalogSha256(
      manifest.approvedExceptionAdapters ?? [],
    );
    if (
      manifest.approvedExceptionAdapterCatalogSha256 !==
        APPROVED_EXCEPTION_ADAPTER_CATALOG_SHA256 ||
      actualDigest !== APPROVED_EXCEPTION_ADAPTER_CATALOG_SHA256
    ) {
      throw new Error(
        `Approved global exception adapter catalog digest mismatch: expected ${APPROVED_EXCEPTION_ADAPTER_CATALOG_SHA256}, received ${actualDigest}.`,
      );
    }
  }
  for (const approval of manifest.approvedExceptionAdapters ?? []) {
    requireExactIdentity(approval.callable, "approved exception adapter callable");
    requireNonempty(approval.externalApi.package, "approved exception adapter external package");
    requireNonempty(
      approval.externalApi.exportName,
      "approved exception adapter external exportName",
    );
    requireNonempty(approval.reason, "approved exception adapter reason");
    const expectedSyntaxKinds = exceptionAdapterSyntaxKinds(approval.mode);
    if (
      approval.syntaxKinds.length !== expectedSyntaxKinds.length ||
      approval.syntaxKinds.some((kind, index) => kind !== expectedSyntaxKinds[index])
    ) {
      throw new Error(
        `Approved exception adapter ${approvedExceptionAdapterKey(approval.workspace, approval.callable, approval.mode)} has syntax kinds that do not match its mode.`,
      );
    }
    const expectedProvenance = exceptionAdapterProvenance(approval.workspace, {
      identity: approval.callable,
      category: approval.category,
      externalApi: approval.externalApi,
      direction: approval.mode,
      reason: approval.reason,
    });
    if (approval.provenance !== expectedProvenance) {
      throw new Error(
        `Approved exception adapter ${approvedExceptionAdapterKey(approval.workspace, approval.callable, approval.mode)} has mismatched provenance.`,
      );
    }
    const expectedRelationship = exceptionAdapterRelationship(
      approval.workspace,
      workspacesByName.get(approval.workspace)?.packageName ?? "",
      {
        identity: approval.callable,
        category: approval.category,
        externalApi: approval.externalApi,
        direction: approval.mode,
        reason: approval.reason,
      },
    );
    if (approval.relationship !== expectedRelationship) {
      throw new Error(
        `Approved exception adapter ${approvedExceptionAdapterKey(approval.workspace, approval.callable, approval.mode)} has a mismatched external/host relationship.`,
      );
    }
    const key = approvedExceptionAdapterKey(approval.workspace, approval.callable, approval.mode);
    if (approvedExceptionAdapters.has(key)) {
      throw new Error(`Duplicate approved exception adapter: ${key}.`);
    }
    approvedExceptionAdapters.set(key, approval);
  }
  const registeredExceptionAdapters = new Set<string>();
  for (const workspace of manifest.workspaces) {
    for (const rule of FINAL_PACKAGE_WIDE_ARCHITECTURE_RULES) {
      const zones = workspace.ruleZones[rule] ?? [];
      if (zones.length !== 1 || zones[0]?.include !== "**") {
        throw new Error(
          `Workspace ${workspace.name} must enforce permanent package-wide rule ${rule} with the single '**' zone.`,
        );
      }
    }
    const requiredModules = requiredExactRuleModules(workspace);
    for (const rule of EXACT_REGISTRATION_ARCHITECTURE_RULES) {
      const actual = new Set((workspace.ruleZones[rule] ?? []).map(({ include }) => include));
      const expected = requiredModules.get(rule) ?? new Set<string>();
      if (actual.size !== expected.size || [...expected].some((module) => !actual.has(module))) {
        throw new Error(
          `Workspace ${workspace.name} exact ${rule} zones must equal registered modules; expected ${[...expected].sort().join(", ") || "none"}; received ${[...actual].sort().join(", ") || "none"}. Remove broad or stale zones and register every exact owner.`,
        );
      }
    }
    const unknownFreeModules = new Map<string, UnknownFreeModuleRegistration>();
    for (const registration of workspace.unknownFreeModules) {
      requireExactModule(registration.module, "unknown-free registration");
      if (unknownFreeModules.has(registration.module)) {
        throw new Error(
          `Duplicate unknown-free module registration in ${workspace.name}: ${registration.module}.`,
        );
      }
      unknownFreeModules.set(registration.module, registration);
      if (
        !(workspace.ruleZones["architecture/unknown-free-module"] ?? []).some(
          (zone) => zone.include === registration.module,
        )
      ) {
        throw new Error(
          `Unknown-free module ${registration.module} in ${workspace.name} is outside its workspace rule zones.`,
        );
      }
    }
    const decoderIdentities = new Set<string>();
    for (const decoder of workspace.boundaryDecoders) {
      requireExactIdentity(decoder.identity, "boundary decoder");
      const key = identityKey(decoder.identity);
      if (decoderIdentities.has(key)) {
        throw new Error(`Duplicate boundary decoder registration in ${workspace.name}: ${key}.`);
      }
      decoderIdentities.add(key);
      if (unknownFreeModules.has(decoder.identity.module)) {
        throw new Error(
          `Unknown-free module ${decoder.identity.module} cannot own boundary decoder ${key}.`,
        );
      }
    }
    const resultDecoderIdentities = new Set<string>();
    for (const decoder of workspace.resultDecoders) {
      requireExactIdentity(decoder.identity, "Result decoder");
      requireParameterIndex(decoder.inputParameter, "Result decoder inputParameter");
      const key = identityKey(decoder.identity);
      if (resultDecoderIdentities.has(key)) {
        throw new Error(`Duplicate Result decoder registration in ${workspace.name}: ${key}.`);
      }
      resultDecoderIdentities.add(key);
      if (unknownFreeModules.has(decoder.identity.module)) {
        throw new Error(
          `Unknown-free module ${decoder.identity.module} cannot own Result decoder ${key}.`,
        );
      }
      if (
        !(workspace.ruleZones["architecture/result-decoder-contract"] ?? []).some(
          (zone) => zone.include === decoder.identity.module,
        )
      ) {
        throw new Error(`Result decoder ${key} is outside its workspace rule zones.`);
      }
    }
    const persistedCodecIdentities = new Set<string>();
    for (const codec of workspace.persistedCodecs) {
      requireExactIdentity(codec.identity, "persisted codec");
      requireExactIdentity(codec.fixtureCatalog, "persisted codec fixture catalog");
      requireParameterIndex(codec.inputParameter, "persisted codec inputParameter");
      const key = identityKey(codec.identity);
      if (persistedCodecIdentities.has(key)) {
        throw new Error(`Duplicate persisted codec registration in ${workspace.name}: ${key}.`);
      }
      persistedCodecIdentities.add(key);
      const provenance = requireUniqueValues(codec.provenance, `persisted codec ${key} provenance`);
      if (!provenance.has("current")) {
        throw new Error(`Persisted codec ${key} must declare 'current' provenance.`);
      }
      const legacyOutcome = codec.legacyOutcome ?? "migrated";
      if (legacyOutcome === "migrated" && !provenance.has("migrated")) {
        throw new Error(
          `Persisted codec ${key} must declare 'migrated' provenance for a migrated legacy outcome.`,
        );
      }
      if (legacyOutcome === "rejected" && provenance.has("migrated")) {
        throw new Error(
          `Persisted codec ${key} cannot declare 'migrated' provenance when legacy values are rejected.`,
        );
      }
      if (codec.missingOutcomes !== undefined) {
        const families = Object.entries(codec.missingOutcomes);
        if (families.length === 0) {
          throw new Error(`Persisted codec ${key} missing-outcome registry must not be empty.`);
        }
        for (const [family, outcome] of families) {
          requireNonempty(family, `persisted codec ${key} missing-outcome family`);
          if (outcome === "missing-defaulted" && !provenance.has("missing-defaulted")) {
            throw new Error(
              `Persisted codec ${key} family ${family} defaults missing data without declaring missing-defaulted provenance.`,
            );
          }
        }
      }
      for (const rule of [
        "architecture/persisted-codec-contract",
        "architecture/persisted-codec-fixture-catalog",
      ] as const) {
        if (
          !(workspace.ruleZones[rule] ?? []).some((zone) => zone.include === codec.identity.module)
        ) {
          throw new Error(`Persisted codec ${key} is outside ${rule} workspace rule zones.`);
        }
      }
    }
    const persistedConsumerIdentities = new Set<string>();
    for (const consumer of workspace.persistedStoreConsumers) {
      requireExactIdentity(consumer.identity, "persisted store consumer");
      const key = identityKey(consumer.identity);
      if (persistedConsumerIdentities.has(key)) {
        throw new Error(`Duplicate persisted store consumer in ${workspace.name}: ${key}.`);
      }
      persistedConsumerIdentities.add(key);
      if (consumer.codecs.length === 0) {
        throw new Error(`Persisted store consumer ${key} must declare at least one codec.`);
      }
      for (const codec of consumer.codecs) {
        requireExactIdentity(codec, "persisted store consumer codec");
        const targetWorkspace =
          codec.package === undefined
            ? workspace
            : manifest.workspaces.find((candidate) => candidate.packageName === codec.package);
        if (
          !targetWorkspace?.persistedCodecs.some(
            (candidate) => identityKey(candidate.identity) === identityKey(codec),
          )
        ) {
          throw new Error(
            `Persisted store consumer ${key} references unregistered codec ${codec.package ?? workspace.packageName}/${identityKey(codec)}.`,
          );
        }
      }
      if (
        !(workspace.ruleZones["architecture/persisted-codec-contract"] ?? []).some(
          (zone) => zone.include === consumer.identity.module,
        )
      ) {
        throw new Error(`Persisted store consumer ${key} is outside its workspace rule zones.`);
      }
    }
    const transactionAdapterIdentities = new Set<string>();
    for (const adapter of workspace.sqliteTransactionAdapters) {
      requireExactIdentity(adapter.identity, "SQLite transaction adapter");
      requireExactIdentity(adapter.rollbackSentinel, "SQLite rollback sentinel");
      requireExactIdentity(adapter.driverErrorClassifier, "SQLite driver error classifier");
      requireNonempty(adapter.panicClassifier.package, "SQLite Panic classifier package");
      requireNonempty(adapter.panicClassifier.exportName, "SQLite Panic classifier exportName");
      requireParameterIndex(adapter.databaseParameter, "SQLite adapter databaseParameter");
      requireParameterIndex(adapter.operationParameter, "SQLite adapter operationParameter");
      if (adapter.databaseParameter === adapter.operationParameter) {
        throw new Error(
          `SQLite transaction adapter ${identityKey(adapter.identity)} must use distinct database and operation parameters.`,
        );
      }
      if (
        adapter.panicClassifier.package !== "better-result" ||
        adapter.panicClassifier.exportName !== "Panic.is"
      ) {
        throw new Error(
          `SQLite transaction adapter ${identityKey(adapter.identity)} must use exact better-result#Panic.is classification.`,
        );
      }
      const key = identityKey(adapter.identity);
      if (transactionAdapterIdentities.has(key)) {
        throw new Error(`Duplicate SQLite transaction adapter in ${workspace.name}: ${key}.`);
      }
      transactionAdapterIdentities.add(key);
      if (
        !(workspace.ruleZones["architecture/sqlite-transaction-adapter-contract"] ?? []).some(
          (zone) => zone.include === adapter.identity.module,
        )
      ) {
        throw new Error(`SQLite transaction adapter ${key} is outside its workspace rule zones.`);
      }
    }
    const transactionConsumerIdentities = new Set<string>();
    for (const consumer of workspace.sqliteTransactionConsumers) {
      requireExactIdentity(consumer.identity, "SQLite transaction consumer");
      requireExactIdentity(consumer.adapter, "SQLite transaction consumer adapter");
      const key = identityKey(consumer.identity);
      if (transactionConsumerIdentities.has(key)) {
        throw new Error(`Duplicate SQLite transaction consumer in ${workspace.name}: ${key}.`);
      }
      transactionConsumerIdentities.add(key);
      const adapterWorkspace =
        consumer.adapter.package === undefined
          ? workspace
          : manifest.workspaces.find(
              (candidate) => candidate.packageName === consumer.adapter.package,
            );
      if (
        !adapterWorkspace?.sqliteTransactionAdapters.some(
          (candidate) => identityKey(candidate.identity) === identityKey(consumer.adapter),
        )
      ) {
        throw new Error(
          `SQLite transaction consumer ${key} references unregistered adapter ${consumer.adapter.package ?? workspace.packageName}/${identityKey(consumer.adapter)}.`,
        );
      }
      if (
        !(workspace.ruleZones["architecture/sqlite-transaction-consumer"] ?? []).some(
          (zone) => zone.include === consumer.identity.module,
        )
      ) {
        throw new Error(`SQLite transaction consumer ${key} is outside its workspace rule zones.`);
      }
    }
    for (const exception of [...workspace.opaqueUnknown, ...workspace.capabilityPredicates]) {
      requireExactIdentity(exception.identity, "reasoned symbol registration");
      requireNonempty(exception.reason, "reasoned symbol registration reason");
    }
    for (const adapter of workspace.exceptionAdapters) {
      requireExactExceptionAdapterIdentity(adapter);
      requireNonempty(adapter.externalApi.package, "exception adapter external package");
      requireNonempty(adapter.externalApi.exportName, "exception adapter external exportName");
      requireNonempty(adapter.reason, "exception adapter reason");
      const key = approvedExceptionAdapterKey(workspace.name, adapter.identity, adapter.direction);
      const approval = approvedExceptionAdapters.get(key);
      if (!approval || !exceptionAdapterMatchesApproval(adapter, approval)) {
        throw new Error(
          `Exception adapter ${key} is not an exact member of the approved global catalog.`,
        );
      }
      if (registeredExceptionAdapters.has(key)) {
        throw new Error(`Duplicate exception adapter registration: ${key}.`);
      }
      registeredExceptionAdapters.add(key);
    }
    for (const api of workspace.operationalResultApis) {
      requireExactIdentity(api, "operational Result API");
    }
    const codecRegistries = new Set<string>();
    for (const registry of workspace.eventCodecRegistries) {
      requireExactIdentity(registry.identity, "event codec registry");
      requireExactIdentity(registry.catalog, "canonical event catalog");
      requireExactIdentity(registry.catalogHelper, "event catalog helper");
      requireExactIdentity(registry.registryHelper, "event codec registry helper");
      const key = identityKey(registry.identity);
      if (unknownFreeModules.has(registry.identity.module)) {
        throw new Error(
          `Unknown-free module ${registry.identity.module} cannot own event codec registry ${key}.`,
        );
      }
      if (codecRegistries.has(key)) {
        throw new Error(
          `Duplicate event codec registry registration in ${workspace.name}: ${key}.`,
        );
      }
      codecRegistries.add(key);
    }
    const toolCodecRegistries = new Set<string>();
    for (const registry of workspace.toolCodecRegistries) {
      requireExactIdentity(registry.identity, "tool codec registry");
      requireExactIdentity(registry.canonicalTools, "canonical tool catalog");
      if (
        registry.canonicalTools.package !== undefined &&
        !manifest.workspaces.some(
          (candidate) => candidate.packageName === registry.canonicalTools.package,
        )
      ) {
        throw new Error(
          `Canonical tool catalog package ${registry.canonicalTools.package} is not an active workspace package.`,
        );
      }
      const key = identityKey(registry.identity);
      if (unknownFreeModules.has(registry.identity.module)) {
        throw new Error(
          `Unknown-free module ${registry.identity.module} cannot own tool codec registry ${key}.`,
        );
      }
      if (toolCodecRegistries.has(key)) {
        throw new Error(`Duplicate tool codec registry registration in ${workspace.name}: ${key}.`);
      }
      toolCodecRegistries.add(key);
      const aliases = new Set<string>();
      for (const alias of registry.aliases) {
        requireExactIdentity(alias, "tool codec registry alias");
        const aliasKey = identityKey(alias);
        if (aliasKey === key || aliases.has(aliasKey)) {
          throw new Error(
            `Duplicate tool codec registry value registration in ${workspace.name}: ${aliasKey}.`,
          );
        }
        aliases.add(aliasKey);
        if (unknownFreeModules.has(alias.module)) {
          throw new Error(
            `Unknown-free module ${alias.module} cannot own tool codec registry alias ${aliasKey}.`,
          );
        }
      }
      if (
        !(workspace.ruleZones["architecture/complete-tool-codec-registry"] ?? []).some(
          (zone) => zone.include === registry.identity.module,
        )
      ) {
        throw new Error(`Tool codec registry ${key} is outside its workspace rule zones.`);
      }
    }
    const rawBoundaryIdentities = new Set<string>();
    for (const boundary of workspace.rawEventMessageBoundaries) {
      requireExactIdentity(boundary.identity, "raw event message boundary");
      requireNonempty(boundary.messageType.package, "raw event message type package");
      requireNonempty(boundary.messageType.exportName, "raw event message type exportName");
      requireParameterIndex(boundary.handlerParameter, "raw event handlerParameter");
      requireParameterIndex(boundary.messageParameter, "raw event messageParameter");
      requireParameterIndex(boundary.contextParameter, "raw event contextParameter");
      if (boundary.messageParameter === boundary.contextParameter) {
        throw new Error(
          `Architecture manifest raw event boundary ${identityKey(boundary.identity)} must use distinct message and context parameters.`,
        );
      }
      const key = identityKey(boundary.identity);
      if (rawBoundaryIdentities.has(key)) {
        throw new Error(`Duplicate raw event message boundary in ${workspace.name}: ${key}.`);
      }
      rawBoundaryIdentities.add(key);
    }
    const deliveryApiIdentities = new Set<string>();
    for (const api of workspace.eventDeliveryApis) {
      requireExactIdentity(api.identity, "event delivery API");
      requireExactIdentity(api.deliveryPolicy, "event delivery policy");
      requireParameterIndex(api.handlerParameter, "event delivery handlerParameter");
      requireParameterIndex(api.handlerMessageParameter, "event delivery handlerMessageParameter");
      requireParameterIndex(api.handlerContextParameter, "event delivery handlerContextParameter");
      requireParameterIndex(api.deliveryErrorParameter, "event delivery deliveryErrorParameter");
      if (api.handlerMessageParameter === api.handlerContextParameter) {
        throw new Error(
          `Architecture manifest event delivery API ${identityKey(api.identity)} must use distinct handler message and context parameters.`,
        );
      }
      const key = identityKey(api.identity);
      if (deliveryApiIdentities.has(key)) {
        throw new Error(`Duplicate event delivery API registration in ${workspace.name}: ${key}.`);
      }
      deliveryApiIdentities.add(key);
    }
    const deliveryConsumerIdentities = new Set<string>();
    for (const consumer of workspace.eventDeliveryConsumers) {
      requireExactIdentity(consumer.identity, "event delivery consumer");
      requireNonempty(consumer.apiPackage, "event delivery consumer apiPackage");
      const key = identityKey(consumer.identity);
      if (deliveryConsumerIdentities.has(key)) {
        throw new Error(
          `Duplicate event delivery consumer registration in ${workspace.name}: ${key}.`,
        );
      }
      deliveryConsumerIdentities.add(key);
      const operations = requireUniqueValues(
        consumer.operations,
        `event delivery consumer ${key} operations`,
      );
      if (operations.size === 0) {
        throw new Error(
          `Architecture manifest event delivery consumer ${key} must declare operations.`,
        );
      }
    }
    const openProtocolZones = workspace.ruleZones["architecture/open-protocol-normalization"] ?? [];
    for (const zone of openProtocolZones) {
      requireNonempty(zone.include, "open-protocol rule zone");
      if (zone.include.includes("*")) {
        throw new Error(
          `Architecture manifest open-protocol rule zone in ${workspace.name} must name an exact module: ${zone.include}.`,
        );
      }
    }
    const identities = new Set<string>();
    for (const adapter of workspace.openProtocolAdapters) {
      requireNonempty(adapter.identity.module, "open-protocol adapter module");
      requireNonempty(adapter.identity.exportName, "open-protocol adapter exportName");
      requireNonempty(adapter.externalProtocol.package, "open-protocol package");
      requireNonempty(adapter.externalProtocol.exportName, "open-protocol exportName");
      requireNonempty(adapter.fallbackVariant.discriminant, "open-protocol fallback discriminant");
      requireNonempty(adapter.fallbackVariant.value, "open-protocol fallback value");
      requireNonempty(adapter.reason, "open-protocol adapter reason");
      if (!Number.isInteger(adapter.protocolParameter) || adapter.protocolParameter < 0) {
        throw new Error(
          `Architecture manifest open-protocol adapter ${adapter.identity.module}#${adapter.identity.exportName} has an invalid protocolParameter.`,
        );
      }
      if (!openProtocolZones.some((zone) => zone.include === adapter.identity.module)) {
        throw new Error(
          `Architecture manifest open-protocol adapter ${adapter.identity.module}#${adapter.identity.exportName} is outside its workspace rule zones.`,
        );
      }
      const identity = `${adapter.identity.module}#${adapter.identity.exportName}`;
      if (identities.has(identity)) {
        throw new Error(
          `Duplicate open-protocol adapter registration in ${workspace.name}: ${identity}.`,
        );
      }
      identities.add(identity);
    }
  }
  for (const key of approvedExceptionAdapters.keys()) {
    if (!registeredExceptionAdapters.has(key)) {
      throw new Error(
        `Approved global exception adapter ${key} is not registered by its workspace.`,
      );
    }
  }
}
