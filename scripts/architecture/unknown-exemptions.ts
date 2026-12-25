/** Callables by the reason of their exemption, then by module. */
export type ReasonedSymbols = Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;

/** Callables and contracts that may take an `unknown` parameter without decoding it. */
export const OPAQUE_UNKNOWN: ReasonedSymbols = {
  "Carries one opaque external rejection only at its immediate adapter boundary.": {
    "apps/core/src/shared/agent-output-activity.ts": ["createAgentOutputActivityPublisher"],
  },
  "Carries an opaque external cause through an exact error, callback, or function contract without interpreting it as domain data.":
    {
      "apps/core/src/surface/bridge/bus-agent-runner/errors.ts": ["rethrowBusAgentRunnerPanic"],
      "apps/core/src/runtime/main.ts": ["handleUnhandledRejection"],
      "packages/mcp/src/credential-file.ts": ["credentialError"],
      "packages/mcp/src/oauth-provider.ts": ["oauthProviderError"],
      "packages/workflow/src/workflow-live-parent-bridge.ts": [
        "WorkflowLiveParentBridge.registerParent.catch.<callback@1>",
      ],
    },
  "Preserves a decoded event raw payload opaquely for downstream boundary adapters.": {
    "apps/core/src/surface/bridge/bus-agent-runner/raw.ts": ["preserveAgentRunnerRaw"],
  },
  "Serializes an opaque diagnostic value without interpreting domain structure.": {
    "apps/core/src/surface/bridge/bus-agent-runner/formatting.ts": ["safeStringify"],
  },
  "Classifies an opaque top-level CLI defect only for bounded process reporting.": {
    "apps/tool-bridge/client.ts": ["reportMainDefect"],
  },
  "Carries the process rejection reason opaquely to the Core server supervisor.": {
    "apps/tool-bridge/index.ts": ["recordUnhandledRejection"],
  },
  "Carries the model provider's idle failure opaquely to the configured retry policy.": {
    "packages/agent/agent-executor.ts": ["AgentExecutor.requestIdleRecovery"],
  },
  "Carries a server-compaction callback failure opaquely to the caller-owned observer.": {
    "packages/agent/auto-compaction.ts": ["compactCanonicalMessages"],
  },
  "Serializes plugin-owned tool output without interpreting its domain structure.": {
    "packages/claude-code-bridge/claude-code-tools.ts": ["stringifyJson"],
  },
  "The fatal reporter contract carries an opaque rejected value to the registered defect supervisor.":
    {
      "packages/event-bus/event-delivery.ts": ["EventDeliveryFatalReporter.report"],
    },
  "Reports an opaque handler or dependency defect without domain inspection.": {
    "packages/event-bus/redis-streams-bus.ts": ["RedisStreamsBus.subscribe.reportFatal"],
  },
  "Preserves an opaque Redis read exception as a transport failure cause.": {
    "packages/event-bus/redis-streams-bus.ts": ["RedisStreamsBus.subscribe.readFailure"],
  },
  "Formats generic Zod literal and default values without interpreting domain data.": {
    "packages/plugin-runtime/zod-cli.ts": ["formatValue"],
  },
  "Formats an opaque plugin exception without treating it as domain data.": {
    "packages/plugin-runtime/capabilities.ts": ["opaquePluginExceptionMessage"],
  },
  "Projects an opaque plugin exception into a safe plain Error cause.": {
    "packages/plugin-runtime/capabilities.ts": ["safePluginExceptionCause"],
  },
  "Formats an opaque filesystem exception without treating it as domain data.": {
    "packages/plugin-runtime/discovery.ts": ["opaquePluginDiscoveryExceptionMessage"],
  },
  "Public plugin compatibility contract carries tool arguments opaquely to the owning plugin.": {
    "packages/plugin-runtime/types.ts": ["Level1ToolBuildContext.resolveEditTargets"],
  },
  "Public plugin hook receives its plugin-owned tool argument shape opaquely.": {
    "packages/plugin-runtime/types.ts": ["Level1ToolSpec.editTargets"],
  },
  "Public plugin hook formats its plugin-owned tool argument shape opaquely.": {
    "packages/plugin-runtime/types.ts": ["Level1ToolSpec.formatArgs"],
  },
  "Redacts and bounds an opaque external exception for the compatibility response.": {
    "packages/utils/mcp-error-format.ts": ["safeMcpErrorText"],
  },
  "Classifies an opaque caught exception into a closed set of capture kinds.": {
    "packages/utils/runtime-error-format.ts": ["captureRuntimeError"],
  },
  "Formats an opaque external exception without inspecting domain structure.": {
    "packages/utils/mcp-error-format.ts": ["opaqueErrorMessage"],
  },
  "Formats an opaque external exception without interpreting domain data.": {
    "packages/utils/runtime-utils.ts": ["opaqueErrorMessage"],
  },
  "Carries an inspectable exception cause or substitutes a plain opaque Error.": {
    "packages/utils/runtime-utils.ts": ["opaqueErrorCause"],
  },
  "Checks generic logger values without interpreting application domain data.": {
    "packages/utils/logging.ts": ["isPrimitive"],
  },
  "Serializes generic logger values without interpreting application domain data.": {
    "packages/utils/logging.ts": ["safeJsonStringify"],
  },
  "Carries logger message arguments opaquely to the registered structured sink.": {
    "packages/utils/logging.ts": ["MirroredLogger.log"],
  },
  "Forwards SDK tool arguments unchanged to the MCP-owned schema boundary while binding trusted session context.":
    {
      "packages/mcp/src/session-context.ts": ["bindMcpToolToSession.execute"],
    },
};

/** Callables that may check one exact capability of an `unknown` value. */
export const CAPABILITY_PREDICATES: ReasonedSymbols = {
  "Checks one exact external capability, discriminant, brand, or bounded protocol condition without projecting domain data.":
    {
      "apps/core/src/surface/bridge/bus-agent-runner/raw.ts": [
        "isModelReasoningEffort",
        "requestRawReferencesMessage",
        "isSubagentProfile",
      ],
      "apps/core/src/plugins/builtin/local-tools.ts": [
        "isDelegateHandler",
        "isAgentActivityHandler",
      ],
      "packages/surface-contracts/src/adapter.ts": [
        "hasCacheBurstProvider",
        "hasRequestReadScopeProvider",
      ],
    },
  "Checks the exact Node filesystem EEXIST code before retrying a unique filename.": {
    "apps/core/src/tool-server/tools/generate.ts": ["writeFileWithUniqueName"],
  },
  "Checks exact Panic identity without interpreting an ordinary failure.": {
    "packages/agent/failure-adapters.ts": ["isAgentPanic"],
  },
  "Checks only the standard async-iterator capability on tool output.": {
    "packages/agent/atomic-tool-execution.ts": ["isAsyncIterable"],
  },
  "Checks exact AI SDK, Zod, and owned invalid-input error identities.": {
    "packages/agent/atomic-tool-execution.ts": ["isInvalidToolInputError"],
  },
  "Checks complete recursive JSON output representability, including finite numbers and cycles.": {
    "packages/agent/atomic-tool-execution.ts": ["isJsonToolOutputValue"],
  },
  "Performs the recursive JSON output representability check with explicit cycle tracking.": {
    "packages/agent/atomic-tool-execution.ts": ["isJsonToolOutputValueInner"],
  },
  "Checks the closed model-message role capability after the structure-preserving clone.": {
    "packages/agent/message-clone.ts": ["isClonedModelMessage"],
  },
  "Checks exact membership in the closed adapter platform string union.": {
    "packages/event-bus/is-adapter-platform.ts": ["isAdapterPlatform"],
  },
  "Checks one exact runtime capability without interpreting plugin-owned domain data.": {
    "packages/plugin-runtime/capabilities.ts": ["isFunctionCapability", "isPluginPanic"],
  },
  "Checks only the SQLite busy/locked error-message capability.": {
    "packages/utils/sqlite.ts": ["isSqliteBusyError"],
  },
  "Checks exact Panic identity while treating hostile classifier inspection as ordinary opaque failure.":
    {
      "packages/utils/runtime-utils.ts": ["isPanic"],
    },
  "Checks only the exact plain record capability used by boundary projections.": {
    "packages/utils/runtime-utils.ts": ["isRecord"],
  },
  "Delegates to the complete OpenAI compaction-part schema decoder.": {
    "packages/utils/model-message-provider-options.ts": ["isOpenAICompactionPart"],
  },
  "Checks the exact optional Discord channel scope lookup capability preserved by the descriptor-bound facade.":
    {
      "packages/surface-contracts/src/adapter.ts": ["hasSurfaceChannelScopeResolver"],
    },
  "Checks one primitive SQLite field capability before constructing a typed request-delivery record.":
    {
      "packages/request-delivery/src/sqlite-store.ts": ["requiredString", "requiredTimestamp"],
    },
};
