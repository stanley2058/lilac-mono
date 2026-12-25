export const CORE_FINAL_CAPABILITY_IDENTITIES = [
  ["packages/surface-contracts/src/adapter.ts", "hasCacheBurstProvider"],
  ["packages/surface-contracts/src/adapter.ts", "hasRequestReadScopeProvider"],
  ["apps/core/src/surface/bridge/bus-agent-runner/raw.ts", "isModelReasoningEffort"],
  ["apps/core/src/surface/bridge/bus-agent-runner/raw.ts", "requestRawReferencesMessage"],
  ["apps/core/src/surface/bridge/bus-agent-runner/raw.ts", "isSubagentProfile"],
  ["packages/mcp/src/registry.ts", "isNonTerminalInboundMcpError"],
  ["packages/execution/src/tool-env.ts", "isMissingToolEnvFile"],
  ["apps/core/src/plugins/builtin/local-tools.ts", "isDelegateHandler"],
  ["apps/core/src/plugins/builtin/local-tools.ts", "isAgentActivityHandler"],
  ["apps/core/src/surface/bridge/bus-agent-runner.ts", "isWorkflowAgentRecoveryEntry"],
  ["apps/core/src/surface/bridge/bus-agent-runner/session-queue.ts", "isCancelControlEntry"],
] as const;
export const CORE_FINAL_REVIEWED_OPAQUE_IDENTITIES = [
  [
    "packages/workflow/src/workflow-live-parent-bridge.ts",
    "WorkflowLiveParentBridge.registerParent.catch.<callback@1>",
  ],
  ["packages/conversation-memory/src/thread-worker.ts", "rethrowConversationThreadWorkerPanic"],
  [
    "packages/surface-github/src/github-api.ts",
    "captureGithubResponseText.captureGithubApiExternal.<callback@2>",
  ],
  [
    "packages/surface-github/src/github-api.ts",
    "getGithubAppSlugOrNull.captureGithubApiExternal.<callback@2>@1",
  ],
  [
    "packages/surface-github/src/github-api.ts",
    "getGithubAppSlugOrNull.captureGithubApiExternal.<callback@2>@2",
  ],
  ["packages/surface-github/src/github-app.ts", "chmod0600.captureGithubAppFs.<callback@2>"],
  [
    "packages/surface-github/src/github-app.ts",
    "readGithubAppSecretResult.captureGithubAppFs.<callback@2>",
  ],
  [
    "packages/surface-github/src/github-app.ts",
    "clearGithubAppSecret.captureGithubAppFs.<callback@2>",
  ],
  [
    "packages/surface-github/src/github-app.ts",
    "readGithubAppPrivateKeyPemResult.captureGithubAppFs.<callback@2>",
  ],
  [
    "packages/surface-github/src/github-user-token.ts",
    "chmod0600.captureGithubUserTokenFs.<callback@2>",
  ],
  [
    "packages/surface-github/src/github-user-token.ts",
    "readGithubUserTokenSecretResult.captureGithubUserTokenFs.<callback@2>",
  ],
  [
    "packages/surface-github/src/github-user-token.ts",
    "clearGithubUserTokenSecret.captureGithubUserTokenFs.<callback@2>",
  ],
  ["apps/core/src/surface/bridge/bus-agent-runner/errors.ts", "rethrowBusAgentRunnerPanic"],
  ["packages/mcp/src/credential-file.ts", "credentialError"],
  ["packages/mcp/src/oauth-provider.ts", "oauthProviderError"],
  ["apps/core/src/runtime/main.ts", "handleUnhandledRejection"],
  ["packages/execution/src/tool-failure-logging.ts", "ToolFailureSummarizer.<call>"],
] as const;

export const CORE_FINAL_CAPTURE_IDENTITIES = [
  ["packages/coding-tools/src/apply-patch-core.ts", "captureApplyPatchOperation.catch"],
  ["packages/execution/src/bash-output-sanitizer.ts", "captureBashOutputOperation.catch"],
  ["packages/execution/src/bash-output-sanitizer.ts", "captureBashOutputPromise.catch"],
  ["packages/execution/src/tool-env.ts", "captureToolEnvFileOperation.catch"],
  ["packages/execution/src/tool-env.ts", "decodeToolEnvJson.catch"],
  ["packages/execution/src/bash-impl.ts", "overflowStreamBytes.catch"],
  ["packages/execution/src/bash-impl.ts", "readOverflowTail.catch"],
  ["packages/execution/src/bash-impl.ts", "persistTruncatedOutput.catch"],
  ["packages/execution/src/bash-impl.ts", "executeBash.killProcessGroupBestEffort.catch"],
  ["packages/execution/src/restricted-bash.ts", "captureRestrictedBashOperation.catch"],
  ["packages/execution/src/restricted-bash.ts", "captureRestrictedBashSync.catch"],
  ["packages/execution/src/restricted-bash.ts", "decodeRestrictedJson.catch"],
  ["apps/core/src/tools/subagent.ts", "captureSubagentOperation.catch"],
  ["apps/core/src/runtime/process-handlers.ts", "createProcessHandlers.superviseFatal.catch"],
  ["apps/core/src/runtime/main.ts", "catch"],
  ["apps/core/src/runtime/main.ts", "handleProcessSignal.catch"],
  [
    "packages/mcp/src/registry.ts",
    "McpRegistry.initializeCandidate.withDeadline.<callback@2>.onUncaughtError",
  ],
  ["packages/conversation-memory/src/thread-materializer.ts", "mapListChannelIdsError"],
] as const;
