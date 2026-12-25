export const CORE_FINAL_CAPABILITY_IDENTITIES = [
  ["packages/surface-contracts/src/adapter.ts", "hasCacheBurstProvider"],
  ["packages/surface-contracts/src/adapter.ts", "hasRequestReadScopeProvider"],
  ["apps/core/src/surface/bridge/bus-agent-runner/raw.ts", "isModelReasoningEffort"],
  ["apps/core/src/surface/bridge/bus-agent-runner/raw.ts", "requestRawReferencesMessage"],
  ["apps/core/src/surface/bridge/bus-agent-runner/raw.ts", "isSubagentProfile"],
  ["apps/core/src/plugins/builtin/local-tools.ts", "isDelegateHandler"],
  ["apps/core/src/plugins/builtin/local-tools.ts", "isAgentActivityHandler"],
] as const;
export const CORE_FINAL_REVIEWED_OPAQUE_IDENTITIES = [
  [
    "packages/workflow/src/workflow-live-parent-bridge.ts",
    "WorkflowLiveParentBridge.registerParent.catch.<callback@1>",
  ],
  ["apps/core/src/surface/bridge/bus-agent-runner/errors.ts", "rethrowBusAgentRunnerPanic"],
  ["packages/mcp/src/credential-file.ts", "credentialError"],
  ["packages/mcp/src/oauth-provider.ts", "oauthProviderError"],
  ["apps/core/src/runtime/main.ts", "handleUnhandledRejection"],
] as const;
