import { migratedTranscriptDb, TemporaryTranscriptStore } from "../../helpers/migrated-native-dbs";
import {
  createFreshOnlyLineage,
  type RunCorePrimaryLineage,
} from "../../../src/shared/core-primary-lineage";
import { generatedMessageMetadata } from "@stanley2058/lilac-agent";
import { describe, expect, it, jest } from "bun:test";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  createLilacBus,
  EventPublishTransportFailed,
  lilacEventTypes,
  outReqTopic,
  type CoreLineageManifestV2,
} from "@stanley2058/lilac-event-bus";
import { createLogger, parseCoreConfigV2ToUniversal } from "@stanley2058/lilac-utils";
import { type ModelMessage, type ToolSet } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { Panic, Result, TaggedError } from "better-result";
import { createMemoryBlobStore } from "@stanley2058/lilac-blob-storage";
import {
  AiSdkPiAgent,
  buildSyntheticToolCallId,
  createAgentRunIdleWatchdog,
  hashCanonicalMessagesV1,
  RetryBackoffAborted,
} from "@stanley2058/lilac-agent";
import {
  applyCompleteLevel1Tools,
  assertWorkflowDispatchPolicy,
  BusAgentRunnerIntakeFailed,
  BusAgentRunnerRequestHeadersInvalid,
  BusAgentRunnerQueueAttemptRouteInvalid,
  busAgentRunnerDeliveryDisposition,
  buildCustomCommandFailureFinalText,
  customCommandExecutionErrorText,
  completeLevel1ToolMapping,
  degradeCorePrimaryLineageForMutation,
  formatBusAgentRunnerDrainFailureForLog,
  formatClaudeLifecycleLogFields,
  formatAutoCompactionToolDisplay,
  buildDeferredSubagentResultMessages,
  hasDeferredSubagentResult,
  planDeferredSubagentBoundary,
  persistHeartbeatSurfaceHandoffs,
  corePrimaryLineageHasCompactionCheckpoint,
  isActiveRuntimeModelCompatible,
  refreshSelectedLevel1Tools,
  resolveAgentRunModel,
  resolveAgentRunModelFallbacks,
  selectNextNativeModelFallback,
  shouldQueueIncompatibleActiveRuntimeModel,
  shouldLogLevel1ToolCompletionAtInfo,
  shouldUsePersistentCoreClaudeRuntime,
  startBusAgentRunnerTerminalCleanup,
  selectPersistedTranscriptMessages,
  selectedLevel1ToolNames,
  resolveCompactionCheckpointMeta,
  resolveCorePrimaryTranscriptProviderState,
  resolveCoreStableNamedContinuation,
  resolveModelViewMediaTarget,
  resolveStoredResourceProviderTarget,
  projectTranscriptMessagesForPersistence,
  toIdleRetryDecision,
  WORKFLOW_REQUEST_CLAIM_HEARTBEAT_MS,
  validateCorePrimaryLineageAtRunnerIntake,
  type BusAgentRunnerTerminalCleanup,
} from "../../../src/surface/bridge/bus-agent-runner";
import {
  CustomCommandExecuteMissingError,
  CustomCommandExecuteRejectedError,
  CustomCommandExecuteThrownError,
  CustomCommandImportError,
  CustomCommandResultInvalidError,
  type CustomCommandExecutionError,
} from "../../../src/custom-commands/manager";
import { SqliteTranscriptStore } from "../../../src/transcript/transcript-store";
import { createStoredMessageIdentityProjectionV1 } from "../../../src/transcript/stored-message-materialization";
import { createAgentOutputActivityPublisher } from "../../../src/shared/agent-output-activity";
import {
  parseSubagentMetaFromRaw,
  parseWorkflowRequestHintFromRaw,
} from "../../../src/surface/bridge/bus-agent-runner/raw";
import {
  transcriptResultValue,
  buildCoreLineageManifestV2,
  level1TestToolset,
  level1TextStep,
  level1ToolCallStep,
  level1OfferedToolNames,
  createInMemoryRawBus,
  deferred,
  readGeneratedPayload,
} from "./bus-agent-runner-test-support";
import { useTestBlobStore } from "./bus-agent-runner-test-support";

useTestBlobStore();

describe("Claude lifecycle logging", () => {
  it("redacts lifecycle detail and formats TaggedErrors without exposing causes", () => {
    class LifecycleFailure extends TaggedError("LifecycleFailure")<{
      readonly cause: unknown;
      readonly message: string;
    }> {}

    const projected = formatClaudeLifecycleLogFields(
      "candidate-finalization-failed",
      {
        requestId: "request-1",
        detail: "token=sk-detail-secret",
      },
      new LifecycleFailure({
        cause: { authorization: "Bearer cause-secret" },
        message: "finalization failed token=sk-message-secret",
      }),
    );

    expect(projected).toMatchObject({
      lifecycle: "candidate-finalization-failed",
      requestId: "request-1",
      detail: "token=<redacted>",
      errorTag: "LifecycleFailure",
      errorMessage: "finalization failed token=<redacted>",
    });
    expect(projected).not.toHaveProperty("cause");
    expect(JSON.stringify(projected)).not.toContain("cause-secret");
    expect(JSON.stringify(projected)).not.toContain("sk-detail-secret");
    expect(JSON.stringify(projected)).not.toContain("sk-message-secret");
  });

  it("serializes drain publication failures to JSONL without raw causes or stacks", () => {
    const secret = "sk-drain-cause-secret";
    const cause = new Error(`transport cause ${secret}`);
    const failure = new EventPublishTransportFailed({
      cause,
      eventType: "evt.request.lifecycle.changed",
      topic: "evt.request",
      message: `publish failed token=${secret}`,
    });
    const chunks: string[] = [];
    const output = { write: (chunk: string) => chunks.push(chunk) };
    const logger = createLogger({
      module: "bus-agent-runner-drain-test",
      outputFormat: "jsonl",
      stdout: output,
      stderr: output,
    });

    logger.error(
      "drainSessionQueue failed",
      formatBusAgentRunnerDrainFailureForLog(failure, {
        sessionId: "session-1",
        requestId: "request-1",
      }),
    );

    const serialized = chunks.join("");
    expect(serialized).toContain('"errorTag":"EventPublishTransportFailed"');
    expect(serialized).toContain('"errorMessage":"publish failed token=<redacted>"');
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("transport cause");
    expect(serialized).not.toContain('"cause"');
    expect(serialized).not.toContain('"stack"');
  });
});

describe("runner Level 1 catalog selection", () => {
  it("audits portable search and MCP completions at info without duplicating built-in logs", () => {
    const toolset = level1TestToolset();
    const mcpEntry = toolset.catalog[0];
    if (!mcpEntry) throw new Error("missing MCP catalog fixture");

    expect(shouldLogLevel1ToolCompletionAtInfo("find_tools", toolset.catalog)).toBe(true);
    expect(shouldLogLevel1ToolCompletionAtInfo("deferred_tool", toolset.catalog)).toBe(true);
    expect(shouldLogLevel1ToolCompletionAtInfo("builtin", toolset.catalog)).toBe(false);
  });

  it("applies persisted initial selection by stable ID and omits unavailable selected rows", () => {
    const toolset = level1TestToolset();
    const persistedRows = ["catalog-id", "missing-catalog-id"];

    expect([...selectedLevel1ToolNames(toolset, persistedRows)]).toEqual([
      "builtin",
      "find_tools",
      "deferred_tool",
    ]);
    expect(persistedRows).toEqual(["catalog-id", "missing-catalog-id"]);
    expect([...selectedLevel1ToolNames({ ...toolset, catalog: [] }, persistedRows)]).toEqual([
      "builtin",
      "find_tools",
    ]);
    expect(persistedRows).toEqual(["catalog-id", "missing-catalog-id"]);
  });

  it("activates find_tools results on the next step and denies hidden same-step calls", async () => {
    const offered: string[][] = [];
    const selectedIds: string[] = [];
    let catalogCreates = 0;
    let catalogExecutions = 0;
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        offered.push(level1OfferedToolNames(options));
        if (offered.length === 1) {
          return level1ToolCallStep([
            { toolCallId: "search", toolName: "find_tools" },
            { toolCallId: "hidden", toolName: "deferred_tool" },
          ]);
        }
        return offered.length === 2
          ? level1ToolCallStep([{ toolCallId: "selected", toolName: "deferred_tool" }])
          : level1TextStep("done");
      },
    });
    const toolset = level1TestToolset({
      onCatalogCreate: () => {
        catalogCreates += 1;
      },
      searchExecute: () => {
        selectedIds.push("catalog-id");
        return "selected";
      },
      catalogExecute: () => {
        catalogExecutions += 1;
        return "catalog";
      },
    });
    let agent: AiSdkPiAgent<ToolSet> | null = null;
    agent = new AiSdkPiAgent({
      system: "test",
      model,
      tools: toolset.tools,
      beforeStep: async () => {
        if (!agent) throw new Error("agent not ready");
        await refreshSelectedLevel1Tools({
          target: agent,
          toolset,
          listSelectedCatalogIds: () => selectedIds,
        });
      },
    });

    await agent.prompt("find it");

    expect(catalogCreates).toBe(1);
    expect(catalogExecutions).toBe(1);
    expect(offered).toEqual([
      ["builtin", "find_tools"],
      ["builtin", "find_tools", "deferred_tool"],
      ["builtin", "find_tools", "deferred_tool"],
    ]);
    expect(agent.getLastStepToolSnapshot()?.names).toEqual([
      "builtin",
      "find_tools",
      "deferred_tool",
    ]);
  });

  it("passes Claude the exact complete tools and deferred metadata with complete authority", () => {
    const toolset = level1TestToolset();
    const mapping = completeLevel1ToolMapping(toolset);
    const applied: { tools?: ToolSet; names?: ReadonlySet<string> } = {};

    applyCompleteLevel1Tools(
      {
        setTools: (tools) => {
          applied.tools = tools;
        },
        setActiveTools: (names) => {
          applied.names = new Set(names);
        },
      },
      toolset,
    );

    expect(mapping.tools).toBe(toolset.tools);
    expect(mapping.catalogMetadata).toBe(toolset.catalogMetadata);
    expect(Object.keys(mapping.catalogMetadata)).toEqual(["deferred_tool"]);
    expect(applied.tools).toBe(toolset.tools);
    expect([...(applied.names ?? [])]).toEqual(["builtin", "find_tools", "deferred_tool"]);
  });

  it("refreshes selection without rebuilding the catalog", async () => {
    let catalogCreates = 0;
    let appliedNames: ReadonlySet<string> = new Set();
    const toolset = level1TestToolset({
      onCatalogCreate: () => {
        catalogCreates += 1;
      },
    });

    await refreshSelectedLevel1Tools({
      target: {
        setActiveTools: (names) => {
          appliedNames = names;
        },
      },
      toolset,
      listSelectedCatalogIds: () => [],
    });

    expect(catalogCreates).toBe(1);
    expect([...appliedNames]).toEqual(["builtin", "find_tools"]);
  });
});

describe("deferred subagent result", () => {
  it("exposes the durable workflow run ID without exposing the child request ID", () => {
    const messages = buildDeferredSubagentResultMessages({
      runId: "wfrun:subagent:opaque-run",
      parentToolCallId: "delegate-call",
      childRequestId: "sub:synthetic-child-request",
      profile: "explore",
      sessionName: "audit",
      status: "resolved",
      ok: true,
      finalText: "complete",
    });

    expect(messages).toHaveLength(1);
    expect(messages[0]?.role).toBe("user");
    expect(generatedMessageMetadata(messages[0]!)).toMatchObject({
      kind: "subagent_completion",
      id: "wfrun:subagent:opaque-run",
    });
    expect(readGeneratedPayload(messages)).toMatchObject({
      workflowRunId: "wfrun:subagent:opaque-run",
      finalText: "complete",
    });
    expect(JSON.stringify(messages)).not.toContain("synthetic-child-request");
  });

  it("deduplicates a recovered legacy child-request result while emitting only the run ID form", () => {
    const completion = {
      runId: "wfrun:subagent:recovered-run",
      parentToolCallId: "delegate-call",
      childRequestId: "sub:legacy-child-request",
      profile: "explore" as const,
      sessionName: "recovered-audit",
      status: "resolved" as const,
      ok: true,
      finalText: "recovered",
    };
    const legacyToolCallId = buildSyntheticToolCallId({
      prefix: "subagent_result",
      seed: completion.childRequestId,
    });
    const checkpointMessages: ModelMessage[] = [
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: legacyToolCallId,
            toolName: "subagent_result",
            output: { type: "json", value: { status: "resolved" } },
          },
        ],
      },
    ];

    expect(hasDeferredSubagentResult(checkpointMessages, completion)).toBe(true);

    const emitted = buildDeferredSubagentResultMessages(completion);
    expect(generatedMessageMetadata(emitted[0]!)?.id).toBe(completion.runId);
    expect(hasDeferredSubagentResult(emitted, completion)).toBe(true);

    const upgrade = planDeferredSubagentBoundary({
      canonicalMessages: checkpointMessages,
      modelInputMessages: [],
      completions: [completion],
    });
    expect(upgrade.append).toEqual(emitted);
    expect(upgrade.forceNextTurn).toBe(true);
  });

  it("keeps appended results pending until they appear in a model input", () => {
    const completion = {
      runId: "wfrun:subagent:boundary-run",
      parentToolCallId: "delegate-call",
      childRequestId: "sub:boundary-child",
      profile: "explore" as const,
      sessionName: "boundary-audit",
      status: "resolved" as const,
      ok: true,
      finalText: "boundary result",
    };

    const admitted = planDeferredSubagentBoundary({
      canonicalMessages: [],
      modelInputMessages: [],
      completions: [completion],
    });
    expect(admitted.append).toEqual(buildDeferredSubagentResultMessages(completion));
    expect(admitted.consumedRunIds).toEqual([]);
    expect(admitted.forceNextTurn).toBe(true);

    const appendedButUnconsumed = planDeferredSubagentBoundary({
      canonicalMessages: admitted.append,
      modelInputMessages: [],
      completions: [completion],
    });
    expect(appendedButUnconsumed.append).toEqual([]);
    expect(appendedButUnconsumed.consumedRunIds).toEqual([]);
    expect(appendedButUnconsumed.forceNextTurn).toBe(true);

    const consumed = planDeferredSubagentBoundary({
      canonicalMessages: admitted.append,
      modelInputMessages: admitted.append,
      completions: [completion],
    });
    expect(consumed.append).toEqual([]);
    expect(consumed.consumedRunIds).toEqual([completion.runId]);
    expect(consumed.forceNextTurn).toBe(false);
  });

  it("recognizes consumption after provider tool-call ID normalization", () => {
    const completion = {
      runId: "wfrun:subagent:normalized-run",
      parentToolCallId: "delegate-call",
      childRequestId: "sub:normalized-child",
      profile: "explore" as const,
      sessionName: "normalized-audit",
      status: "resolved" as const,
      ok: true,
      finalText: "normalized result",
    };
    const normalizedModelInput: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "subagentr",
            toolName: "subagent_result",
            input: { workflowRunId: completion.runId, status: "resolved" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "subagentr",
            toolName: "subagent_result",
            output: {
              type: "json",
              value: {
                workflowRunId: completion.runId,
                finalText: "normalized result",
              },
            },
          },
        ],
      },
    ];

    const consumed = planDeferredSubagentBoundary({
      canonicalMessages: buildDeferredSubagentResultMessages(completion),
      modelInputMessages: normalizedModelInput,
      completions: [completion],
    });

    expect(consumed.consumedRunIds).toEqual([completion.runId]);
    expect(consumed.forceNextTurn).toBe(false);

    const assistantOnly = planDeferredSubagentBoundary({
      canonicalMessages: buildDeferredSubagentResultMessages(completion),
      modelInputMessages: [normalizedModelInput[0]!],
      completions: [completion],
    });
    expect(assistantOnly.consumedRunIds).toEqual([]);
    expect(assistantOnly.forceNextTurn).toBe(true);

    const missingResult = planDeferredSubagentBoundary({
      canonicalMessages: [normalizedModelInput[0]!],
      modelInputMessages: [],
      completions: [completion],
    });
    expect(missingResult.append.map((message) => message.role)).toEqual(["tool", "user"]);
    expect(missingResult.append[0]).toMatchObject({
      content: [{ type: "tool-result", toolCallId: "subagentr" }],
    });
    expect(missingResult.append[1]).toEqual(buildDeferredSubagentResultMessages(completion)[0]);
    const restartedResult: ModelMessage = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolName: "subagent_result",
          toolCallId: "subagentr",
          output: { type: "error-text", value: "server restarted" },
        },
      ],
    };
    const restarted = planDeferredSubagentBoundary({
      canonicalMessages: [normalizedModelInput[0]!, restartedResult],
      modelInputMessages: [],
      completions: [completion],
    });
    expect(restarted.append).toEqual(buildDeferredSubagentResultMessages(completion));
  });
});

describe("subagent model selection", () => {
  it("maps model capabilities to resource image, PDF, audio, and video support", () => {
    const capability = {
      provider: "test",
      model: "vision",
      attachment: true,
      limit: { context: 100_000, output: 4_000 },
      modalities: { input: ["text" as const, "image" as const] },
    };

    expect(
      resolveStoredResourceProviderTarget({ provider: "openrouter", capability }).supportsStaticGif,
    ).toBe(true);
    expect(resolveStoredResourceProviderTarget({ provider: "openai", capability })).toEqual({
      family: "ai-sdk",
      supportsStaticGif: true,
      supportsImage: true,
      supportsPdf: false,
      supportsAudio: false,
      supportsVideo: false,
    });
    expect(
      resolveStoredResourceProviderTarget({
        provider: "google",
        capability: {
          ...capability,
          modalities: {
            input: ["text" as const, "image" as const, "audio" as const, "video" as const],
          },
        },
      }),
    ).toMatchObject({ supportsAudio: true, supportsVideo: true });
    const pdfCapability = {
      ...capability,
      modalities: { input: ["text" as const, "image" as const, "pdf" as const] },
    };
    expect(
      resolveStoredResourceProviderTarget({ provider: "openai", capability: pdfCapability }),
    ).toMatchObject({ supportsImage: true, supportsPdf: true });
    expect(
      resolveStoredResourceProviderTarget({ provider: "codex", capability: pdfCapability }),
    ).toMatchObject({ supportsImage: true, supportsPdf: false });
    expect(
      resolveStoredResourceProviderTarget({
        provider: "claude-code",
        capability: null,
      }),
    ).toEqual({
      family: "claude-code",
      supportsStaticGif: true,
      supportsImage: true,
      supportsPdf: false,
    });
  });

  it("keeps media for models without catalog capabilities, except Codex PDFs", () => {
    expect(
      resolveModelViewMediaTarget({ provider: "openai-compatible", capability: null }),
    ).toEqual({
      family: "ai-sdk",
      supportsStaticGif: false,
      supportsImage: true,
      supportsPdf: true,
      supportsAudio: true,
      supportsVideo: true,
    });
    expect(resolveModelViewMediaTarget({ provider: "codex", capability: null })).toMatchObject({
      supportsImage: true,
      supportsPdf: false,
    });
    const textOnly = {
      provider: "test",
      model: "text",
      limit: { context: 100_000, output: 4_000 },
      modalities: { input: ["text" as const] },
    };
    expect(resolveModelViewMediaTarget({ provider: "openai", capability: textOnly })).toMatchObject(
      { supportsImage: false, supportsPdf: false },
    );
  });

  it("runtime-validates primary lineage, rejects stale proof, and omits it outside Discord", () => {
    const messages = [{ role: "user", content: "hello" }] satisfies ModelMessage[];
    const manifest = buildCoreLineageManifestV2([
      {
        atoms: [
          {
            kind: "surface",
            requestClient: "discord",
            surfaceId: "discord:channel",
            sessionId: "channel",
            messageId: "message",
          },
        ],
        canonicalMessages: messages,
      },
    ]);
    const staleStore = {
      saveRequestTranscript() {
        return Result.ok(undefined);
      },
      linkSurfaceMessagesToRequest() {},
      getCoreSurfaceProjection() {
        return Result.ok(null);
      },
      getTranscriptBySurfaceMessage() {
        return Result.ok(null);
      },
      validateCorePrimaryLineageReferences() {
        return Result.ok("stale-surface-lineage");
      },
      close() {},
    };
    const validStore = {
      ...staleStore,
      getCoreSurfaceProjection() {
        return Result.ok({
          requestClient: "discord" as const,
          surfaceId: "discord:channel",
          sessionId: "channel",
          messageId: "message",
          projectionFormatVersion: 1 as const,
          canonicalMessages: messages,
          sourceFacts: {
            segmentMessageIds: ["message"],
            segmentDigest: hashCanonicalMessagesV1(messages).hash,
          },
          ownedBlobs: [],
          createdAt: 1,
        });
      },
      validateCorePrimaryLineageReferences(input: { manifest: CoreLineageManifestV2 }) {
        return Result.ok(
          input.manifest.segments[0]?.canonicalMessages[0]?.content === "hello"
            ? null
            : "transformed-surface-lineage",
        );
      },
    };

    expect(
      validateCorePrimaryLineageAtRunnerIntake({
        requestClient: "discord",
        sessionId: "channel",
        runProfile: "primary",
        messages,
        corePrimaryLineage: manifest,
        transcriptStore: validStore,
      }),
    ).toEqual(manifest);

    expect(
      validateCorePrimaryLineageAtRunnerIntake({
        requestClient: "discord",
        sessionId: "channel",
        runProfile: "primary",
        messages,
        corePrimaryLineage: manifest,
        transcriptStore: staleStore,
      }),
    ).toEqual({
      state: "fresh-only",
      lineageVersion: 2,
      currentCanonicalStart: 0,
      reason: "stale-surface-lineage",
    });
    const transformedMessages = [{ role: "user", content: "edited" }] satisfies ModelMessage[];
    const transformedManifest = buildCoreLineageManifestV2([
      {
        atoms: manifest.segments[0]!.atoms,
        canonicalMessages: transformedMessages,
      },
    ]);
    expect(
      validateCorePrimaryLineageAtRunnerIntake({
        requestClient: "discord",
        sessionId: "channel",
        runProfile: "primary",
        messages: transformedMessages,
        corePrimaryLineage: transformedManifest,
        transcriptStore: validStore,
      }),
    ).toEqual({
      state: "fresh-only",
      lineageVersion: 2,
      currentCanonicalStart: 0,
      reason: "transformed-surface-lineage",
    });
    expect(
      validateCorePrimaryLineageAtRunnerIntake({
        requestClient: "discord",
        sessionId: "channel",
        runProfile: "primary",
        messages,
        corePrimaryLineage: { ...manifest, segments: [] },
        transcriptStore: staleStore,
      }),
    ).toEqual({
      state: "fresh-only",
      lineageVersion: 2,
      currentCanonicalStart: 0,
      reason: "malformed-or-unaligned-manifest",
    });
    expect(
      validateCorePrimaryLineageAtRunnerIntake({
        requestClient: "github",
        sessionId: "channel",
        runProfile: "primary",
        messages,
        corePrimaryLineage: manifest,
        transcriptStore: staleStore,
      }),
    ).toBeUndefined();
  });

  it("enables persistent Claude only for Discord primary or stable named ownership", () => {
    const manifest = buildCoreLineageManifestV2([
      {
        atoms: [
          {
            kind: "synthetic",
            source: "test",
            messageDigest: "11".repeat(32),
          },
        ],
        canonicalMessages: [{ role: "user", content: "hello" }],
      },
    ]);
    expect(
      shouldUsePersistentCoreClaudeRuntime({
        runProfile: "primary",
        requestClient: "discord",
        stableNamedContinuation: null,
        corePrimaryLineage: manifest,
      }),
    ).toBe(true);
    expect(
      shouldUsePersistentCoreClaudeRuntime({
        runProfile: "primary",
        requestClient: "github",
        stableNamedContinuation: null,
        corePrimaryLineage: manifest,
      }),
    ).toBe(false);
  });

  it("treats missing provider metadata and unidentified assistant history as mixed", () => {
    const requestLineage = buildCoreLineageManifestV2([
      {
        atoms: [
          {
            kind: "request",
            requestId: "request",
            transcriptDigest: "11".repeat(32),
            providerFamily: "claude-code",
            containsCrossFamilyTurns: false,
          },
        ],
        requestSource: {
          aliases: [
            {
              requestClient: "discord",
              surfaceId: "discord:channel",
              sessionId: "channel",
              messageId: "output",
            },
          ],
        },
        canonicalMessages: [{ role: "assistant", content: "request output" }],
      },
    ]);
    expect(
      resolveCorePrimaryTranscriptProviderState({
        targetFamily: "claude-code",
        lineage: requestLineage,
      }).containsCrossFamilyTurns,
    ).toBe(true);

    const syntheticAssistantLineage = buildCoreLineageManifestV2([
      {
        atoms: [{ kind: "synthetic", source: "test", messageDigest: "22".repeat(32) }],
        canonicalMessages: [{ role: "assistant", content: "unknown provider" }],
      },
    ]);
    expect(
      resolveCorePrimaryTranscriptProviderState({
        targetFamily: "claude-code",
        lineage: syntheticAssistantLineage,
      }).containsCrossFamilyTurns,
    ).toBe(true);
  });

  it("treats only the listed families as compatible with fresh-only history", () => {
    const lineage: RunCorePrimaryLineage = {
      ...createFreshOnlyLineage("regrouped-surface-lineage", 1),
      verifiedHistory: { compatibleFamilies: ["ai-sdk"], loadedCatalogIds: [] },
    };
    const crossFamily = (targetFamily: "ai-sdk" | "claude-code") =>
      resolveCorePrimaryTranscriptProviderState({ targetFamily, lineage }).containsCrossFamilyTurns;
    expect(crossFamily("ai-sdk")).toBe(false);
    expect(crossFamily("claude-code")).toBe(true);
  });

  it("marks queue, follow-up, steering, recovery, and synthetic transforms fresh-only", () => {
    for (const reason of [
      "queued-request-coalesced",
      "queued-buffer-absorbed-into-steering",
      "follow-up-transform",
      "steering-transform",
      "restart-recovery-checkpoint",
      "compaction-checkpoint-transform",
      "synthetic-thread-search-insertion",
      "deferred-result-insertion",
    ]) {
      expect(degradeCorePrimaryLineageForMutation(reason)).toEqual({
        state: "fresh-only",
        lineageVersion: 2,
        currentCanonicalStart: 0,
        reason,
      });
    }
  });

  it("parses the minimal workflow dispatch hint and requires its epoch", () => {
    expect(
      parseWorkflowRequestHintFromRaw({
        workflow: {
          runId: "run-1",
          operationId: "operation-1",
          dispatchEpoch: "dispatch-epoch-0001",
        },
      }),
    ).toEqual({
      runId: "run-1",
      operationId: "operation-1",
      dispatchEpoch: "dispatch-epoch-0001",
    });
    expect(
      parseWorkflowRequestHintFromRaw({
        workflow: { runId: "run-1", operationId: "operation-1" },
      }),
    ).toBeNull();
  });

  it("parses a subagent reasoning override from raw request metadata", () => {
    expect(
      parseSubagentMetaFromRaw({
        subagent: { profile: "explore", depth: 1, reasoning: "xhigh" },
      }),
    ).toEqual({ profile: "explore", depth: 1, reasoning: "xhigh" });
  });

  it("preserves subagent profile and depth when reasoning metadata is invalid", () => {
    expect(
      parseSubagentMetaFromRaw({
        subagent: { profile: "explore", depth: 2, reasoning: "future-effort" },
      }),
    ).toEqual({ profile: "explore", depth: 2 });
  });

  it("resolves an agent-selectable alias and applies per-call reasoning", () => {
    const cfg = parseCoreConfigV2ToUniversal({});
    cfg.models.def = {
      scout: {
        model: "openai/gpt-4o-mini",
        reasoning: "low",
        agentCanSelect: true,
      },
    };

    const resolved = resolveAgentRunModel({
      cfg,
      runProfile: "explore",
      requestModelOverride: "scout",
      reasoningOverride: "high",
    });

    expect(resolved.head.alias).toBe("scout");
    expect(resolved.head.spec).toBe("openai/gpt-4o-mini");
    expect(resolved.head.reasoning).toBe("high");
  });

  it("merges requested provider options over alias options on the head model", () => {
    const cfg = parseCoreConfigV2ToUniversal({});
    cfg.models.def = {
      deep: {
        model: "openai/gpt-5.5",
        options: { serviceTier: "flex", textVerbosity: "low" },
        fallback: ["openai/gpt-5.5-mini"],
        agentCanSelect: true,
      },
    };

    const plan = resolveAgentRunModel({
      cfg,
      runProfile: "restricted",
      requestModelOverride: "deep",
      providerOptionsOverride: { serviceTier: "priority" },
    });

    expect(plan.head.providerOptions?.["openai"]).toMatchObject({
      serviceTier: "priority",
      textVerbosity: "low",
    });
    expect(plan.fallbacks[0]?.providerOptions?.["openai"]?.["serviceTier"]).toBeUndefined();
    expect(() =>
      resolveAgentRunModel({
        cfg,
        runProfile: "restricted",
        requestModelOverride: "deep",
        providerOptionsOverride: { store: true },
      }),
    ).toThrow("store is not a supported option");
  });

  it("rejects direct and opted-out subagent model overrides", () => {
    const cfg = parseCoreConfigV2ToUniversal({});
    cfg.models.def = {
      manual: {
        model: "openai/gpt-4o",
        agentCanSelect: false,
      },
    };

    expect(() =>
      resolveAgentRunModel({
        cfg,
        runProfile: "general",
        requestModelOverride: "openai/gpt-4o",
      }),
    ).toThrow("must be a models.def alias");
    expect(() =>
      resolveAgentRunModel({
        cfg,
        runProfile: "general",
        requestModelOverride: "manual",
      }),
    ).toThrow("not available for agent selection");
  });

  it("runs subagents on models.main and its fallbacks when no alias is delegated", () => {
    const cfg = parseCoreConfigV2ToUniversal({});
    cfg.models.def = {
      slot: { model: "openai/slot", fallback: ["openai/alias-backup"] },
    };
    cfg.models.main = { model: "slot", fallback: ["openai/main-backup"] };
    cfg.models.fast = { model: "openai/fast" };

    const plan = resolveAgentRunModel({
      cfg,
      runProfile: "restricted",
      reasoningOverride: "medium",
    });

    expect([plan.head, ...plan.fallbacks].map((candidate) => candidate.spec)).toEqual([
      "openai/slot",
      "openai/main-backup",
    ]);
    expect(plan.head.reasoning).toBe("medium");
  });

  it("rehydrates a durable workflow model request without current preset resolution", () => {
    const cfg = parseCoreConfigV2ToUniversal({});
    cfg.models.def = {
      changed: {
        model: "openai/current-model",
        options: { openai: { route: "current" } },
      },
    };
    const resolved = resolveAgentRunModel({
      cfg,
      runProfile: "general",
      resolvedModelRequest: {
        alias: "removed-preset",
        spec: "codex/durable-model",
        provider: "codex",
        modelId: "durable-model",
        providerOptions: { openai: { route: "durable", store: false } },
        reasoning: "high",
        responseCommentary: true,
        anthropicPromptCache: true,
        reasoningDisplay: "none",
      },
    });

    expect(resolved.head).toMatchObject({
      alias: "removed-preset",
      spec: "codex/durable-model",
      provider: "codex",
      modelId: "durable-model",
      providerOptions: { openai: { route: "durable", store: false } },
      reasoning: "high",
      responseCommentary: true,
      anthropicPromptCache: true,
    });
  });

  it("preserves request alias fallback order and applies the strongest reasoning chain-wide", () => {
    const cfg = parseCoreConfigV2ToUniversal({});
    cfg.models.def = {
      requested: {
        model: "openai/head",
        reasoning: "low",
        agentCanSelect: true,
        fallback: [
          "openai/backup",
          { model: "openai/special", reasoning: "none" },
          "openai/backup",
        ],
      },
    };
    const defaultReasoningPlan = resolveAgentRunModel({
      cfg,
      runProfile: "full",
      requestModelOverride: "requested",
    });
    expect(
      [defaultReasoningPlan.head, ...defaultReasoningPlan.fallbacks].map(
        (candidate) => candidate.reasoning,
      ),
    ).toEqual(["low", undefined, "none", undefined]);

    const plan = resolveAgentRunModel({
      cfg,
      runProfile: "full",
      requestModelOverride: "requested",
      reasoningOverride: "xhigh",
    });

    expect([plan.head, ...plan.fallbacks].map((candidate) => candidate.spec)).toEqual([
      "openai/head",
      "openai/backup",
      "openai/special",
      "openai/backup",
    ]);
    expect([plan.head, ...plan.fallbacks].map((candidate) => candidate.reasoning)).toEqual([
      "xhigh",
      "xhigh",
      "xhigh",
      "xhigh",
    ]);
  });

  it("resolves current override fallbacks without resolving or validating the alias head", () => {
    const cfg = parseCoreConfigV2ToUniversal({});
    cfg.models.def = {
      requested: {
        model: "invalid-changed-head",
        agentCanSelect: false,
        fallback: ["openai/current", { model: "openai/explicit", reasoning: "low" }],
      },
    };
    const fallbacks = resolveAgentRunModelFallbacks({
      cfg,
      runProfile: "full",
      requestModelOverride: "requested",
    });

    expect(fallbacks.map((candidate) => [candidate.spec, candidate.reasoning])).toEqual([
      ["openai/current", undefined],
      ["openai/explicit", "low"],
    ]);
    delete cfg.models.def.requested;
    expect(
      resolveAgentRunModelFallbacks({
        cfg,
        runProfile: "full",
        requestModelOverride: "requested",
        reasoningOverride: "high",
      }),
    ).toEqual([]);
  });

  it("rehydrates the complete durable fallback plan", () => {
    const cfg = parseCoreConfigV2ToUniversal({});
    const plan = resolveAgentRunModel({
      cfg,
      runProfile: "general",
      resolvedModelRequest: {
        spec: "openai/durable-head",
        provider: "openai",
        modelId: "durable-head",
        reasoning: "low",
        reasoningDisplay: "simple",
        fallbacks: [
          {
            spec: "openai/durable-backup",
            provider: "openai",
            modelId: "durable-backup",
            reasoning: "high",
            reasoningDisplay: "simple",
          },
        ],
      },
    });

    expect([plan.head, ...plan.fallbacks].map((candidate) => candidate.spec)).toEqual([
      "openai/durable-head",
      "openai/durable-backup",
    ]);
    expect(plan.fallbacks[0]?.reasoning).toBe("high");
    expect(plan.fallbacks[0]?.reasoningDisplay).toBe("simple");
  });

  it("skips claude-code candidates, preserves duplicates, and never advances a claude head", () => {
    const cfg = parseCoreConfigV2ToUniversal({});
    cfg.models.main = {
      model: "openai/head",
      fallback: ["claude-code/sonnet", "openai/backup", "openai/backup"],
    };
    const plan = resolveAgentRunModel({ cfg, runProfile: "primary" });
    const skipped: string[] = [];

    const first = selectNextNativeModelFallback({
      plan,
      activeIndex: 0,
      onSkipClaudeCode: (candidate) => skipped.push(candidate.spec),
    });
    const second = selectNextNativeModelFallback({
      plan,
      activeIndex: first?.index ?? 0,
    });

    expect(skipped).toEqual(["claude-code/sonnet"]);
    expect(first).toMatchObject({
      index: 2,
      candidate: { spec: "openai/backup" },
    });
    expect(second).toMatchObject({
      index: 3,
      candidate: { spec: "openai/backup" },
    });

    cfg.models.main = {
      model: "claude-code/sonnet",
      fallback: ["openai/backup"],
    };
    expect(
      selectNextNativeModelFallback({
        plan: resolveAgentRunModel({ cfg, runProfile: "primary" }),
        activeIndex: 0,
      }),
    ).toBeNull();
  });

  it("keeps active model and effort immutable for steering compatibility", () => {
    const requested = {
      spec: "claude-code/sonnet",
      provider: "claude-code",
      modelId: "sonnet",
      model: new MockLanguageModelV4({ modelId: "sonnet" }),
      reasoning: "high" as const,
    };
    expect(
      isActiveRuntimeModelCompatible({
        activeSpec: requested.spec,
        activeReasoning: "high",
        activeFamily: "claude-code",
        requested,
      }),
    ).toBe(true);
    expect(
      isActiveRuntimeModelCompatible({
        activeSpec: requested.spec,
        activeReasoning: "low",
        activeFamily: "claude-code",
        requested,
      }),
    ).toBe(false);
    expect(
      isActiveRuntimeModelCompatible({
        activeSpec: "openai/gpt-5",
        activeReasoning: "high",
        activeFamily: "ai-sdk",
        requested,
      }),
    ).toBe(false);
    expect(
      shouldQueueIncompatibleActiveRuntimeModel({
        activeSpec: "openai/gpt-5",
        activeReasoning: "high",
        activeFamily: "ai-sdk",
        requested,
      }),
    ).toBe(true);
  });

  it("validates workflow reasoning against the operation request, not resolved defaults", () => {
    const policy = {
      runId: "run-1",
      operationId: "operation-1",
      dispatchEpoch: "dispatch-epoch-0001",
      profile: "general" as const,
      model: null,
      reasoning: null,
      resolvedModelRequest: {
        spec: "provider/default-model",
        provider: "provider",
        modelId: "default-model",
        reasoning: "high" as const,
        reasoningDisplay: "simple" as const,
      },
      cwd: "/workspace",
      originSession: {
        requestId: null,
        sessionId: null,
        client: null,
        userId: null,
      },
    };

    expect(assertWorkflowDispatchPolicy(policy, { profile: "general", depth: 1 }).status).toBe(
      "ok",
    );
    const mismatch = assertWorkflowDispatchPolicy(
      { ...policy, reasoning: "medium" },
      { profile: "general", depth: 1, reasoning: "low" },
    );
    expect(mismatch.status).toBe("error");
    if (mismatch.status === "error") {
      expect(mismatch.error.message).toContain(
        "reasoning does not match the approved operation policy",
      );
    }
  });

  it("accepts only the exact durable stable-named identity", () => {
    const policy = {
      runId: "run-1",
      operationId: "operation-1",
      dispatchEpoch: "dispatch-epoch-0001",
      profile: "general" as const,
      model: null,
      reasoning: null,
      resolvedModelRequest: {
        spec: "claude-code/sonnet",
        provider: "claude-code",
        modelId: "sonnet",
        reasoningDisplay: "simple" as const,
      },
      cwd: "/workspace",
      originSession: {
        requestId: "parent",
        sessionId: "channel",
        client: "discord" as const,
        userId: "user",
      },
      stableNamedContinuation: {
        sessionId: "sub:channel:named:audit",
        requestClient: "discord" as const,
      },
    };

    const exact = resolveCoreStableNamedContinuation({
      runProfile: "general",
      sessionId: "sub:channel:named:audit",
      workflowPolicy: policy,
    });
    expect(exact.status).toBe("ok");
    if (exact.status === "ok") expect(exact.value).toEqual(policy.stableNamedContinuation);
    const absent = resolveCoreStableNamedContinuation({
      runProfile: "general",
      sessionId: "sub:channel:named:generated",
      workflowPolicy: { ...policy, stableNamedContinuation: undefined },
    });
    expect(absent.status).toBe("ok");
    if (absent.status === "ok") expect(absent.value).toBeNull();
    const mismatchedSession = resolveCoreStableNamedContinuation({
      runProfile: "general",
      sessionId: "sub:channel:named:other",
      workflowPolicy: policy,
    });
    expect(mismatchedSession.status).toBe("error");
    if (mismatchedSession.status === "error") {
      expect(mismatchedSession.error.message).toContain("does not match the child session");
    }
    const primary = resolveCoreStableNamedContinuation({
      runProfile: "primary",
      sessionId: "sub:channel:named:audit",
      workflowPolicy: policy,
    });
    expect(primary.status).toBe("error");
    if (primary.status === "error") {
      expect(primary.error.message).toContain("cannot authorize a primary run");
    }
  });
});

describe("agent run activity", () => {
  it("fails idle retry when the inner backoff Result is aborted", () => {
    expect(
      toIdleRetryDecision(
        Result.err(
          new RetryBackoffAborted({
            cause: new Error("aborted"),
            message: "Retry backoff was aborted",
          }),
        ),
      ),
    ).toEqual({ status: "fail", reason: "aborted" });
  });

  it("fails idle retry when the inner backoff Result exhausts its budget", () => {
    expect(toIdleRetryDecision(Result.ok(null))).toEqual({
      status: "fail",
      reason: "exhausted",
    });
  });

  it("extends the idle deadline when activity continues", async () => {
    let timeoutCount = 0;
    const watchdog = createAgentRunIdleWatchdog({
      idleTimeoutMs: 45,
      onTimeout: () => {
        timeoutCount += 1;
      },
    });

    jest.useFakeTimers({ now: 0 });
    try {
      watchdog.start();
      jest.advanceTimersByTime(30);
      watchdog.reset();

      // test-wait-justification: schedules the watched operation on Bun's fake clock
      const operation = new Promise<string>((resolve) => {
        setTimeout(() => resolve("resolved"), 30);
      });
      const watched = watchdog.waitFor(operation);
      jest.advanceTimersByTime(30);

      await expect(watched).resolves.toBe("resolved");
      watchdog.stop();
      jest.advanceTimersByTime(20);
      expect(timeoutCount).toBe(0);
    } finally {
      watchdog.stop();
      jest.useRealTimers();
    }
  });

  it("publishes throttled activity on the request output topic", async () => {
    const bus = createLilacBus(createInMemoryRawBus());
    const requestId = "activity-request";
    const sources: string[] = [];
    const subResult = await bus.subscribeTopic(
      outReqTopic(requestId),
      { mode: "tail", offset: { type: "begin" } },
      async (msg) => {
        if (msg.type === lilacEventTypes.EvtAgentOutputActivity) {
          sources.push(msg.data.source);
        }
        return Result.ok(undefined);
      },
      () => "dead-letter",
    );
    if (subResult.status === "error") throw subResult.error;
    const sub = subResult.value;
    const firstPublished = Promise.withResolvers<void>();
    const secondPublished = Promise.withResolvers<void>();
    let publishCount = 0;
    const publishActivity = createAgentOutputActivityPublisher({
      publish: async (source) => {
        await bus.publish(
          lilacEventTypes.EvtAgentOutputActivity,
          { source },
          { headers: { request_id: requestId } },
        );
        publishCount += 1;
        if (publishCount === 1) firstPublished.resolve();
        if (publishCount === 2) secondPublished.resolve();
      },
      intervalMs: 25,
    });

    jest.useFakeTimers({ now: 0 });
    try {
      publishActivity("model");
      publishActivity("tool");
      await firstPublished.promise;
      jest.advanceTimersByTime(25);
      publishActivity("subagent");
      await secondPublished.promise;

      expect(sources).toEqual(["model", "subagent"]);
      const stopped = await sub.stop();
      if (stopped.status === "error") throw stopped.error;
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("workflow request claim pacing", () => {
  it("refreshes at one third of the engine's 30s stale-owner threshold", () => {
    expect(WORKFLOW_REQUEST_CLAIM_HEARTBEAT_MS).toBe(10_000);
  });
});

describe("selectPersistedTranscriptMessages", () => {
  const finalMessages = [
    { role: "user", content: "compacted summary" },
    { role: "assistant", content: "retained response" },
    { role: "tool", content: [] },
    { role: "assistant", content: "final response" },
  ] satisfies ModelMessage[];

  it("persists repaired history as a full snapshot", () => {
    expect(
      selectPersistedTranscriptMessages({
        finalMessages,
        responseStartIndex: 3,
        isPrimary: true,
        didCompact: false,
        didRepairHistory: true,
        native: { requestId: "native:repair", requestMessages: [finalMessages[0]!] },
      }),
    ).toEqual(finalMessages);
  });

  it("persists response-only messages for ordinary primary runs", () => {
    expect(
      selectPersistedTranscriptMessages({
        finalMessages,
        responseStartIndex: 3,
        isPrimary: true,
        didCompact: false,
      }),
    ).toEqual([finalMessages[3]!]);
  });

  it("persists the full final canonical transcript after compaction despite a stale index", () => {
    expect(
      selectPersistedTranscriptMessages({
        finalMessages,
        responseStartIndex: 99,
        isPrimary: true,
        didCompact: true,
      }),
    ).toEqual(finalMessages);
  });

  it("persists a native primary run from its own input through the response", () => {
    const opening = {
      role: "user",
      content: [
        {
          type: "text",
          text: '<LILAC_META:v1>{"platform":"native","thread_id":"t1","message_id":"m2"}</LILAC_META:v1>\nsecond',
        },
      ],
    } satisfies ModelMessage;
    const history = [
      { role: "user", content: "first" },
      { role: "assistant", content: "answer one" },
    ] satisfies ModelMessage[];
    const own = [opening, { role: "assistant", content: "answer two" }] satisfies ModelMessage[];
    const select = (overrides: { didCompact?: boolean; requestId?: string }) =>
      selectPersistedTranscriptMessages({
        finalMessages: [...history, ...own],
        responseStartIndex: 3,
        isPrimary: true,
        didCompact: overrides.didCompact ?? false,
        native: {
          requestId: overrides.requestId ?? "native:t1:m2",
          requestMessages: [...history, opening],
        },
      });
    expect(select({})).toEqual(own);
    expect(select({ didCompact: true })).toEqual([...history, ...own]);
    expect(select({ requestId: "native:t1:other" })).toEqual([...history, ...own]);
  });

  it("persists full native context when a recovered checkpoint holds a new compaction summary", () => {
    const opening = {
      role: "user",
      content:
        '<LILAC_META:v1>{"platform":"native","thread_id":"t1","message_id":"m3"}</LILAC_META:v1>\nthird',
    } satisfies ModelMessage;
    const summary = (text: string) =>
      ({
        role: "user",
        content: `<context-compaction>\n${text}\n</context-compaction>`,
      }) satisfies ModelMessage;
    const answer = { role: "assistant", content: "answer three" } satisfies ModelMessage;
    const select = (finalMessages: ModelMessage[], requestMessages: ModelMessage[]) =>
      selectPersistedTranscriptMessages({
        finalMessages,
        responseStartIndex: 0,
        isPrimary: true,
        didCompact: false,
        native: { requestId: "native:t1:m3", requestMessages },
      });
    const earlier = [
      { role: "user", content: "first" },
      { role: "assistant", content: "answer one" },
    ] satisfies ModelMessage[];
    expect(select([summary("new"), opening, answer], [...earlier, opening])).toEqual([
      summary("new"),
      opening,
      answer,
    ]);
    expect(select([summary("old"), opening, answer], [summary("old"), opening])).toEqual([
      opening,
      answer,
    ]);
    expect(select([summary("newer"), opening, answer], [summary("old"), opening])).toEqual([
      summary("newer"),
      opening,
      answer,
    ]);
  });

  it("keeps non-primary full-transcript persistence unchanged", () => {
    expect(
      selectPersistedTranscriptMessages({
        finalMessages,
        responseStartIndex: 3,
        isPrimary: false,
        didCompact: false,
      }),
    ).toEqual(finalMessages);
  });

  it("creates one checkpoint marker after one or many completed compactions", () => {
    for (const completedCompactionCount of [1, 3]) {
      expect(
        resolveCompactionCheckpointMeta({
          runSucceeded: true,
          isPrimary: true,
          isCancelled: false,
          shouldSkipSurfaceReply: false,
          completedCompactionCount,
        }),
      ).toEqual({ type: "compaction", formatVersion: 1 });
    }
  });

  it("does not mark failed, cancelled, skipped, uncompacted, or non-primary runs", () => {
    const base = {
      runSucceeded: true,
      isPrimary: true,
      isCancelled: false,
      shouldSkipSurfaceReply: false,
      completedCompactionCount: 1,
    };
    expect(resolveCompactionCheckpointMeta({ ...base, runSucceeded: false })).toBeUndefined();
    expect(resolveCompactionCheckpointMeta({ ...base, isCancelled: true })).toBeUndefined();
    expect(
      resolveCompactionCheckpointMeta({
        ...base,
        shouldSkipSurfaceReply: true,
      }),
    ).toBeUndefined();
    expect(
      resolveCompactionCheckpointMeta({ ...base, completedCompactionCount: 0 }),
    ).toBeUndefined();
    expect(resolveCompactionCheckpointMeta({ ...base, isPrimary: false })).toBeUndefined();
  });

  it("detects compaction checkpoint ancestry in complete primary lineage", () => {
    const messages = [{ role: "assistant", content: "compacted history" }] satisfies ModelMessage[];
    const lineage = buildCoreLineageManifestV2([
      {
        atoms: [
          {
            kind: "checkpoint",
            requestId: "discord:channel:checkpoint",
            transcriptDigest: "0".repeat(64),
          },
        ],
        canonicalMessages: messages,
      },
    ]);

    expect(corePrimaryLineageHasCompactionCheckpoint(lineage)).toBe(true);
    expect(
      corePrimaryLineageHasCompactionCheckpoint(
        degradeCorePrimaryLineageForMutation("test", messages.length),
      ),
    ).toBe(false);
    expect(corePrimaryLineageHasCompactionCheckpoint(undefined)).toBe(false);
  });
});

describe("bus agent runner delivery policy", () => {
  it("dead-letters missing required request headers", () => {
    const error = new BusAgentRunnerRequestHeadersInvalid({
      missing: ["session_id"],
      message: "missing session id",
    });

    expect(busAgentRunnerDeliveryDisposition(error)).toBe("dead-letter");
  });

  it("dead-letters a redelivered queue attempt with a conflicting route", () => {
    const error = new BusAgentRunnerQueueAttemptRouteInvalid({
      eventId: "pel-route-mismatch",
      message: "route mismatch",
    });
    expect(busAgentRunnerDeliveryDisposition(error)).toBe("dead-letter");
  });

  it("parks expected intake failures", () => {
    const error = new BusAgentRunnerIntakeFailed({
      cause: new Error("lifecycle publish unavailable"),
      message: "request intake failed",
    });

    expect(busAgentRunnerDeliveryDisposition(error)).toBe("park-pending");
  });

  it("uploads and reserves provider file bytes before transcript persistence", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "lilac-runner-provider-file-"));
    const transcriptStore = new SqliteTranscriptStore(
      migratedTranscriptDb(path.join(directory, "transcripts.db")),
    );
    const blobStore = transcriptResultValue(await createMemoryBlobStore());
    const base64 = Buffer.from("local read output").toString("base64");
    const providerMessages = [
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "read-local",
            toolName: "read",
            output: {
              type: "content",
              value: [
                {
                  type: "file",
                  data: { type: "data", data: base64 },
                  mediaType: "text/plain",
                  filename: "local.txt",
                },
              ],
            },
          },
        ],
      },
    ] satisfies ModelMessage[];

    const stored = await projectTranscriptMessagesForPersistence({
      identityProjection: createStoredMessageIdentityProjectionV1(),
      providerMessages: structuredClone(providerMessages) as ModelMessage[],
      blobStore,
      transcriptStore,
    });
    expect(stored[0]?.content[0]).toMatchObject({
      type: "tool-result",
      output: {
        type: "content",
        value: [{ type: "blob", filename: "local.txt" }],
      },
    });
    const blobPart =
      typeof stored[0]?.content === "string"
        ? undefined
        : stored[0]?.content[0]?.type === "tool-result" &&
            stored[0].content[0].output.type === "content"
          ? stored[0].content[0].output.value[0]
          : undefined;
    if (blobPart?.type !== "blob") throw new Error("expected stored provider file blob");
    expect(transcriptStore.getCoreOwnedBlob({ ownerId: blobPart.blob.objectId }).status).toBe("ok");

    transcriptStore.close();
    transcriptResultValue(await blobStore.close({ deadlineAtMs: Date.now() + 1_000 }));
    await rm(directory, { recursive: true, force: true });
  });
});

describe("bus agent runner terminal cleanup", () => {
  const synchronousLabels = [
    "workflow-claim-timer-clear",
    "control-capability-expire",
    "workflow-request-expire",
    "run-idle-watchdog-stop",
    "agent-unsubscribe",
    "compaction-unsubscribe",
    "output-publisher-drain",
  ] as const satisfies readonly BusAgentRunnerTerminalCleanup["label"][];

  for (const failingLabel of synchronousLabels) {
    it.each([
      ["an ordinary Error", () => new Error(`${failingLabel} failed`)],
      ["a Panic", () => new Panic({ message: `${failingLabel} invariant failed` })],
    ] as const)(
      `captures ${failingLabel} throwing %s without preventing cleanup`,
      async (_, cause) => {
        const failure = cause();
        const originalPanic = new Panic({
          message: "custom command invariant failed",
        });
        const started: BusAgentRunnerTerminalCleanup["label"][] = [];
        let nextQueueStarts = 0;
        let operations: ReturnType<typeof startBusAgentRunnerTerminalCleanup>["operations"] = [];
        const terminalOperation = (async () => {
          try {
            throw originalPanic;
          } finally {
            operations = startBusAgentRunnerTerminalCleanup(
              synchronousLabels.map((label) => ({
                label,
                run: () => {
                  started.push(label);
                  if (label === failingLabel) throw failure;
                },
              })),
            ).operations;
          }
        })();
        const drainOperation = terminalOperation.then(() => {
          nextQueueStarts += 1;
        });
        const drainRejection = drainOperation.then(
          () => null,
          (error: unknown) => error,
        );
        const observed = operations.map(({ operation }) =>
          operation.then(
            () => null,
            (error: unknown) => error,
          ),
        );

        expect(started).toEqual([...synchronousLabels]);
        expect(await drainRejection).toBe(originalPanic);
        expect(await Promise.all(observed)).toEqual(
          synchronousLabels.map((label) => (label === failingLabel ? failure : null)),
        );
        expect(nextQueueStarts).toBe(0);
      },
    );
  }

  it.each([
    ["ordinary errors", () => new Error("cleanup failed")],
    ["Panics", () => new Panic({ message: "cleanup invariant failed" })],
  ] as const)("supervises retire, dispose, and live-close %s independently", async (_, cause) => {
    const labels = [
      "core-named-retire",
      "core-primary-retire",
      "claude-dispose",
      "live-close",
    ] as const;
    const started: BusAgentRunnerTerminalCleanup["label"][] = [];
    const failures = labels.map(cause);
    const cleanupGates = labels.map(() => deferred<void>());
    const cleanupBatch = startBusAgentRunnerTerminalCleanup(
      labels.map((label, index) => ({
        label,
        run: () => {
          started.push(label);
          return cleanupGates[index]?.promise;
        },
      })),
    );
    const operations = cleanupBatch.operations;
    const observed = operations.map(({ operation }) =>
      operation.then(
        () => null,
        (error: unknown) => error,
      ),
    );

    expect(operations.map(({ label }) => label)).toEqual([...labels]);
    expect(started).toEqual([...labels]);
    for (const [index, gate] of cleanupGates.entries()) gate.reject(failures[index]);
    expect(await Promise.all(observed)).toEqual(failures);
    await expect(cleanupBatch.completion).resolves.toBeUndefined();
  });
});

describe("formatAutoCompactionToolDisplay", () => {
  it("keeps start and successful end displays compact", () => {
    expect(
      formatAutoCompactionToolDisplay({
        phase: "start",
        messageCountBefore: 42,
      }),
    ).toBe("compact context (42 msgs)");

    expect(
      formatAutoCompactionToolDisplay({
        phase: "end",
        ok: true,
        messageCountBefore: 42,
        messageCountAfter: 9,
      }),
    ).toBe("compact context (42->9 msgs)");
  });

  it("keeps failed end display compact", () => {
    expect(
      formatAutoCompactionToolDisplay({
        phase: "end",
        ok: false,
        messageCountBefore: 42,
      }),
    ).toBe("compact context failed");
  });
});

describe("custom command failures", () => {
  it.each([
    new CustomCommandImportError({
      commandName: "fixture",
      entrypointPath: "/fixture/index.ts",
      cause: new Error("import cause"),
      message: "safe import failure",
    }),
    new CustomCommandExecuteMissingError({
      commandName: "fixture",
      entrypointPath: "/fixture/index.ts",
      message: "safe missing execute failure",
    }),
    new CustomCommandExecuteThrownError({
      commandName: "fixture",
      entrypointPath: "/fixture/index.ts",
      cause: new Error("throw cause"),
      message: "safe synchronous failure",
    }),
    new CustomCommandExecuteRejectedError({
      commandName: "fixture",
      entrypointPath: "/fixture/index.ts",
      cause: new Error("rejection cause"),
      message: "safe rejection failure",
    }),
    new CustomCommandResultInvalidError({
      commandName: "fixture",
      entrypointPath: "/fixture/index.ts",
      message: "safe malformed result failure",
    }),
  ] satisfies readonly CustomCommandExecutionError[])(
    "maps $._tag to its compatibility error text",
    (error) => {
      expect(customCommandExecutionErrorText(error)).toBe(error.message);
    },
  );

  it("builds persisted finalText from the bounded normalized error", () => {
    const finalText = buildCustomCommandFailureFinalText({
      commandText: "/fixture",
      normalizedOutput: {
        type: "error-text",
        value: "bounded error [tool result truncated: 100 characters omitted]",
      },
    });

    expect(finalText).toBe(
      "Error running /fixture: bounded error [tool result truncated: 100 characters omitted]",
    );
  });
});

it("persists heartbeat handoff before deferred messages have surface references", () => {
  const store = new TemporaryTranscriptStore();
  try {
    persistHeartbeatSurfaceHandoffs({
      logger: createLogger({}),
      transcriptStore: store,
      requestId: "heartbeat:deferred",
      requestClient: "unknown",
      sessionId: "__heartbeat__",
      modelLabel: "test",
      responseMessages: [
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "send",
              toolName: "surface.messages.send",
              input: { client: "native", sessionId: "dm", text: "Forecast changed" },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "send",
              toolName: "surface.messages.send",
              output: { type: "json", value: { status: "queued" } },
            },
          ],
        },
        { role: "assistant", content: "HEARTBEAT_OK" },
      ],
    });
    const transcript = store
      .getRequestTranscript({ requestId: "heartbeat:deferred:heartbeat-handoff:deferred" })
      .unwrap();
    expect(transcript?.finalText).toBe("Forecast changed");
    expect(JSON.stringify(transcript?.messages)).toContain("Forecast changed");
    expect(
      store.listSurfaceMessagesForRequest({
        requestId: "heartbeat:deferred:heartbeat-handoff:deferred",
      }),
    ).toEqual([]);
  } finally {
    store.close();
  }
});
