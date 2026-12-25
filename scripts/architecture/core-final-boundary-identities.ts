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
] as const;
