import type { ModelScript } from "./bus-agent-runner-test-support";
import { executeAiSdkModelCall } from "@stanley2058/lilac-agent/adapters/ai-sdk/model-call";
import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  buildCoreLineageManifestV2,
  createLilacBus,
  lilacEventTypes,
  type CmdRequestMessageData,
  type CoreLineageManifestV2,
  type CorePrimaryLineageV2,
} from "@stanley2058/lilac-event-bus";
import { ModelCapability, parseCoreConfigV2ToUniversal } from "@stanley2058/lilac-utils";
import { type ModelMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { Result } from "better-result";
import { buildJobEventMessage } from "@stanley2058/lilac-execution/jobs/job-events";
import type { JobEvent } from "@stanley2058/lilac-execution/jobs/job-domain";
import type { JobEventReader } from "@stanley2058/lilac-execution/jobs/job-service";
import { AiSdkPiAgent, attachAutoCompaction } from "@stanley2058/lilac-agent";
import {
  ClaudeCodeRunExternalFailure,
  materializeClaudeCodeRunResult,
  type ClaudeNativeAttemptObservation,
  type ClaudeNativeSessionStart,
  type MaterializedClaudeCodeRun,
} from "@stanley2058/lilac-claude-code-bridge";
import { migratedTranscriptDb } from "../../../../../packages/transcript/tests/helpers/migrated-transcript-db";
import {
  degradeCorePrimaryLineageForMutation,
  mapCorePrimaryCompactionCurrentCanonicalStart,
} from "../../../src/surface/bridge/bus-agent-runner/lineage";
import { resolveCoreClaudeCompactionSummaryModel } from "../../../src/agent/claude-composition";
import { resolveCorePrimaryLoadedCatalogIds } from "../../../src/surface/bridge/bus-agent-runner/lineage-tool-authority";
import {
  computeCorePrimaryClaudeTerminalHead,
  SqliteTranscriptStore,
} from "@stanley2058/lilac-transcript/transcript-store";
import { projectStoredMessagesV1 } from "@stanley2058/lilac-transcript/stored-message-materialization";
import { hashCanonicalStoredMessagesV2 } from "@stanley2058/lilac-transcript/transcript-persistence-codec";
import {
  adaptDiscordRequestRouterStartOutcomeToHost,
  startDiscordRequestRouter,
} from "@stanley2058/lilac-surface-discord/discord-request-router";
import { DiscordRequestDeliveryFailed } from "@stanley2058/lilac-surface-discord/discord-request-router/publish";
import { bridgeAdapterToBus } from "../../../src/surface/bridge/publish-to-bus";
import { bridgeBusToAdapter } from "../../../src/surface/bridge/subscribe-from-bus";
import { createDiscordRelayPolicy } from "@stanley2058/lilac-surface-discord/discord-runtime-descriptor";
import { getTestBlobStore } from "../../../../../packages/blob-storage/tests/helpers/blob-store";
import { createTestResourceRegistry } from "../../../../../packages/transcript/tests/helpers/resource-registry";
import type { ResourceAccess } from "@stanley2058/lilac-transcript/resource/service";
import { formatSurfaceMetadataLine } from "@stanley2058/lilac-surface-contracts/surface-metadata";
import type { MsgRef } from "@stanley2058/lilac-surface-contracts/types";
import { inertClaudeControl } from "../../agent/claude-continuation-test-support";
import { createCorePrimaryClaudeRuntime } from "../../../src/agent/core-primary-continuation";
import {
  startScriptedRunner,
  temporaryTranscriptStore,
  startBusAgentRunner,
  level1TestToolset,
  level1TextStep,
  level1ToolCallStep,
  level1OfferedToolNames,
  autoInjectPlanForQuery,
  createInMemoryRawBus,
  ProductionPathDiscordAdapter,
  observeRequestLifecycle,
  observeResponseAfterOutputRelay,
  publishRunnerRequest,
  corePrimaryTestPluginManager,
  admitPrimarySurface,
  extendPrimaryManifest,
  claudeRun,
} from "./bus-agent-runner-test-support";
import { useTestBlobStore } from "./bus-agent-runner-test-support";
import { withMessages } from "../../../../../packages/surface-discord/tests/helpers/request-delivery";

useTestBlobStore();

async function completeLineageRequest(
  harness: Awaited<ReturnType<typeof startScriptedRunner>>,
  input: {
    requestId: string;
    sessionId: string;
    text: string;
    corePrimaryLineage: CoreLineageManifestV2;
  },
) {
  const lifecycle = await harness.observe(input.requestId);
  await harness.publish({
    ...input,
    requestClient: "discord",
    messages: input.corePrimaryLineage.segments.flatMap((segment) => segment.canonicalMessages),
  });
  await expect(lifecycle.terminal).resolves.toBe("resolved");
}

describe("startBusAgentRunner prefix-lineage tool authority", () => {
  it("keeps loaded tools on descendants and excludes them from earlier forks and new threads", async () => {
    await using transcripts = await temporaryTranscriptStore();
    const { store } = transcripts;
    const pluginManager = corePrimaryTestPluginManager();
    pluginManager.buildLevel1ToolsetResult = async (input) =>
      Result.ok(
        level1TestToolset({
          searchExecute: () => {
            input.onSelectCatalogIds?.(["catalog-id"]);
            return "selected";
          },
        }),
      );
    const offered: string[][] = [];
    let modelCall = 0;
    await using harness = await startScriptedRunner({
      config: parseCoreConfigV2ToUniversal({}),
      pluginManager,
      transcriptStore: store,
      doStream: async (modelOptions) => {
        offered.push(level1OfferedToolNames(modelOptions));
        modelCall += 1;
        return modelCall === 1
          ? level1ToolCallStep([{ toolCallId: "search", toolName: "find_tools" }])
          : level1TextStep(`done-${modelCall}`);
      },
    });

    const sessionId = "tool-lineage-channel";
    const firstRequestId = "discord:tool-lineage:first";
    const firstMessages = [{ role: "user", content: "load a tool" }] satisfies ModelMessage[];
    const firstManifest = buildCoreLineageManifestV2([
      admitPrimarySurface(store, sessionId, "input-first", firstMessages),
    ]).unwrap();
    await completeLineageRequest(harness, {
      requestId: firstRequestId,
      sessionId,
      text: "load a tool",
      corePrimaryLineage: firstManifest,
    });

    const secondRequestId = "discord:tool-lineage:second";
    const secondMessages = [{ role: "user", content: "continue" }] satisfies ModelMessage[];
    const secondManifest = extendPrimaryManifest({
      store,
      sessionId,
      previous: firstManifest,
      completedRequestId: firstRequestId,
      outputMessageId: "output-first",
      currentMessageId: "input-second",
      currentMessages: secondMessages,
    });
    await completeLineageRequest(harness, {
      requestId: secondRequestId,
      sessionId,
      text: "continue",
      corePrimaryLineage: secondManifest,
    });

    const forkAfterRequestId = "discord:tool-lineage:fork-after";
    const forkAfterMessages = [
      { role: "user", content: "fork after load" },
    ] satisfies ModelMessage[];
    const forkAfterManifest = extendPrimaryManifest({
      store,
      sessionId,
      previous: firstManifest,
      completedRequestId: firstRequestId,
      outputMessageId: "output-first-fork",
      currentMessageId: "input-fork-after",
      currentMessages: forkAfterMessages,
    });
    await completeLineageRequest(harness, {
      requestId: forkAfterRequestId,
      sessionId,
      text: "fork after load",
      corePrimaryLineage: forkAfterManifest,
    });

    const thirdRequestId = "discord:tool-lineage:third";
    const thirdMessages = [{ role: "user", content: "continue again" }] satisfies ModelMessage[];
    const thirdManifest = extendPrimaryManifest({
      store,
      sessionId,
      previous: secondManifest,
      completedRequestId: secondRequestId,
      outputMessageId: "output-second",
      currentMessageId: "input-third",
      currentMessages: thirdMessages,
    });
    await completeLineageRequest(harness, {
      requestId: thirdRequestId,
      sessionId,
      text: "continue again",
      corePrimaryLineage: thirdManifest,
    });

    const forkFromSecondRequestId = "discord:tool-lineage:fork-from-second";
    const forkFromSecondMessages = [
      { role: "user", content: "fork from second response" },
    ] satisfies ModelMessage[];
    const forkFromSecondManifest = extendPrimaryManifest({
      store,
      sessionId,
      previous: secondManifest,
      completedRequestId: secondRequestId,
      outputMessageId: "output-second-fork",
      currentMessageId: "input-fork-from-second",
      currentMessages: forkFromSecondMessages,
    });
    await completeLineageRequest(harness, {
      requestId: forkFromSecondRequestId,
      sessionId,
      text: "fork from second response",
      corePrimaryLineage: forkFromSecondManifest,
    });

    const forkRequestId = "discord:tool-lineage:fork-before";
    const forkMessages = [{ role: "user", content: "fork before load" }] satisfies ModelMessage[];
    const forkManifest = buildCoreLineageManifestV2([
      admitPrimarySurface(store, sessionId, "input-fork", forkMessages),
    ]).unwrap();
    await completeLineageRequest(harness, {
      requestId: forkRequestId,
      sessionId,
      text: "fork before load",
      corePrimaryLineage: forkManifest,
    });

    const freshSessionId = "tool-lineage-new-thread";
    const freshRequestId = "discord:tool-lineage:fresh";
    const freshMessages = [{ role: "user", content: "new thread" }] satisfies ModelMessage[];
    const freshManifest = buildCoreLineageManifestV2([
      admitPrimarySurface(store, freshSessionId, "input-fresh", freshMessages),
    ]).unwrap();
    await completeLineageRequest(harness, {
      requestId: freshRequestId,
      sessionId: freshSessionId,
      text: "new thread",
      corePrimaryLineage: freshManifest,
    });

    expect(offered).toEqual([
      ["builtin", "find_tools"],
      ["builtin", "find_tools", "deferred_tool"],
      ["builtin", "find_tools", "deferred_tool"],
      ["builtin", "find_tools", "deferred_tool"],
      ["builtin", "find_tools", "deferred_tool"],
      ["builtin", "find_tools", "deferred_tool"],
      ["builtin", "find_tools"],
      ["builtin", "find_tools"],
    ]);
    expect(
      store.getRequestTranscript({ requestId: firstRequestId }).unwrap()?.loadedCatalogIds,
    ).toEqual(["catalog-id"]);
    expect(
      store.getRequestTranscript({ requestId: secondRequestId }).unwrap()?.loadedCatalogIds,
    ).toEqual(["catalog-id"]);
    expect(
      store.getRequestTranscript({ requestId: forkAfterRequestId }).unwrap()?.loadedCatalogIds,
    ).toEqual(["catalog-id"]);
    expect(
      store.getRequestTranscript({ requestId: thirdRequestId }).unwrap()?.loadedCatalogIds,
    ).toEqual(["catalog-id"]);
    expect(
      store.getRequestTranscript({ requestId: forkFromSecondRequestId }).unwrap()?.loadedCatalogIds,
    ).toEqual(["catalog-id"]);
    expect(
      store.getRequestTranscript({ requestId: forkRequestId }).unwrap()?.loadedCatalogIds,
    ).toEqual([]);
    expect(
      store.getRequestTranscript({ requestId: freshRequestId }).unwrap()?.loadedCatalogIds,
    ).toEqual([]);
  });

  it("carries loaded tools through a real compaction checkpoint into its descendant", async () => {
    await using transcripts = await temporaryTranscriptStore();
    const { store } = transcripts;
    const pluginManager = corePrimaryTestPluginManager();
    pluginManager.buildLevel1ToolsetResult = async () => Result.ok(level1TestToolset());
    const config = parseCoreConfigV2ToUniversal({
      models: {
        main: { model: "openrouter/openai/gpt-4o" },
        fast: { model: "openrouter/openai/gpt-4o" },
        def: {},
        capability: {
          forceUnknownProviders: ["openrouter"],
          overrides: {
            "openrouter/openai/gpt-4o": {
              limit: { context: 4_000, output: 1_000 },
            },
          },
        },
      },
    });
    const modelCalls: Array<{ prompt: string; tools: string[] }> = [];
    const model = new MockLanguageModelV4({
      modelId: "tool-authority-compaction",
      doStream: async (modelOptions) => {
        const tools = level1OfferedToolNames(modelOptions);
        modelCalls.push({ prompt: JSON.stringify(modelOptions.prompt), tools });
        return tools.length === 0
          ? level1TextStep("## Objective\n- Preserve the loaded tool authority.")
          : level1TextStep("compacted response");
      },
    });
    await using harness = await startScriptedRunner({
      config,
      pluginManager,
      transcriptStore: store,
      createAgent: (options) => new AiSdkPiAgent({ ...options, model }),
    });

    const sessionId = "tool-compaction-channel";
    const seedRequestId = "discord:tool-compaction:seed";
    const historicalMessages = Array.from({ length: 120 }, (_, index) =>
      index % 2 === 0
        ? ({ role: "user", content: `historical question ${index} ${"x".repeat(10_000)}` } as const)
        : ({ role: "assistant", content: `historical answer ${index}` } as const),
    ) satisfies ModelMessage[];
    const seedLineage = buildCoreLineageManifestV2([
      admitPrimarySurface(store, sessionId, "seed-input", historicalMessages),
    ]).unwrap();
    store
      .saveRequestTranscript({
        requestId: seedRequestId,
        sessionId,
        requestClient: "discord",
        messages: [{ role: "assistant", content: "seed response" }],
        providerState: {
          lastFamily: "ai-sdk",
          containsCrossFamilyTurns: false,
        },
        loadedCatalogIds: ["catalog-id"],
        corePrimaryLineage: seedLineage,
      })
      .unwrap();

    const compactingRequestId = "discord:tool-compaction:compacting";
    const compactingMessages = [
      {
        role: "user",
        content: `${formatSurfaceMetadataLine({ platform: "discord", message_id: "102" })}\ncompact this prefix`,
      },
    ] satisfies ModelMessage[];
    const compactingLineage = extendPrimaryManifest({
      store,
      sessionId,
      previous: seedLineage,
      completedRequestId: seedRequestId,
      outputMessageId: "seed-output",
      currentMessageId: "compacting-input",
      currentMessages: compactingMessages,
    });
    const compactingLifecycle = await harness.observe(compactingRequestId);

    await harness.publish({
      requestId: compactingRequestId,
      sessionId,
      requestClient: "discord",
      text: "compact this prefix",
      messages: compactingLineage.segments.flatMap((segment) => segment.canonicalMessages),
      corePrimaryLineage: compactingLineage,
      raw: { promptMessageIds: ["100", "101"] },
    });
    const compactingTerminal = await compactingLifecycle.terminal;
    if (compactingTerminal !== "resolved") {
      throw new Error(
        `compaction request ${compactingTerminal}: ${compactingLifecycle.details.join(" | ")}`,
      );
    }
    await compactingLifecycle.stop();

    const checkpoint = store.getRequestTranscript({ requestId: compactingRequestId }).unwrap();
    expect(checkpoint?.contextMeta).toEqual({ type: "compaction", formatVersion: 1 });
    expect(checkpoint?.loadedCatalogIds).toEqual(["catalog-id"]);
    expect(checkpoint?.promptMessageIds).toEqual(["100", "101", "102"]);
    if (!checkpoint?.transcriptDigest) throw new Error("compaction checkpoint missing");
    store.linkSurfaceMessagesToRequest({
      requestId: compactingRequestId,
      created: [
        {
          platform: "discord",
          channelId: sessionId,
          messageId: "compacting-output",
        },
      ],
      last: {
        platform: "discord",
        channelId: sessionId,
        messageId: "compacting-output",
      },
    });

    const descendantMessages = [
      { role: "user", content: "continue after compaction" },
    ] satisfies ModelMessage[];
    const descendantLineage = buildCoreLineageManifestV2([
      {
        atoms: [
          {
            kind: "checkpoint",
            requestId: compactingRequestId,
            transcriptDigest: checkpoint.transcriptDigest,
          },
        ],
        canonicalMessages: checkpoint.messages,
      },
      admitPrimarySurface(store, sessionId, "post-compaction-input", descendantMessages),
    ]).unwrap();
    const descendantRequestId = "discord:tool-compaction:descendant";
    expect(
      store
        .validateCorePrimaryLineageReferences({
          manifest: descendantLineage,
          requestClient: "discord",
          sessionId,
          surfaceId: `discord:${sessionId}`,
        })
        .unwrap(),
    ).toBeNull();
    expect(
      resolveCorePrimaryLoadedCatalogIds({ lineage: descendantLineage, transcriptStore: store }),
    ).toEqual(["catalog-id"]);
    await completeLineageRequest(harness, {
      requestId: descendantRequestId,
      sessionId,
      text: "continue after compaction",
      corePrimaryLineage: descendantLineage,
    });

    expect(modelCalls.filter((call) => call.tools.length > 0).map((call) => call.tools)).toEqual([
      ["builtin", "find_tools", "deferred_tool"],
      ["builtin", "find_tools", "deferred_tool"],
    ]);
  });
});

describe("startBusAgentRunner reply-chain attachments", () => {
  it.each(["heartbeat", "recall"] as const)(
    "sends an earlier message's image when %s context is added",
    async (generated) => {
      await using transcripts = await temporaryTranscriptStore();
      const { store } = transcripts;
      const model = "openrouter/openai/gpt-4o";
      const config = parseCoreConfigV2ToUniversal({
        models: {
          main: { model },
          fast: { model },
          def: {},
          capability: {
            forceUnknownProviders: ["openrouter"],
            overrides: {
              [model]: {
                limit: { context: 100_000, output: 1_000 },
                attachment: true,
                modalities: { input: ["text", "image"], output: ["text"] },
              },
            },
          },
        },
      });
      config.surface.heartbeat.enabled = generated === "heartbeat";
      config.conversation.thread.autoInject = {
        ...config.conversation.thread.autoInject,
        enabled: generated === "recall",
        minTextUnits: 1,
      };

      const sessionId = "reply-image";
      const requestId = `discord:${sessionId}:reply`;
      const resourceId = "r1_00000000000000000000000000000001";
      const uri = `resource://${resourceId}` as const;
      const image = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
      store
        .registerOrGet({
          candidateResourceId: resourceId,
          origin: {
            version: 1,
            kind: "discord-attachment",
            channelId: sessionId,
            messageId: "earlier",
            ordinal: 0,
          },
          declaredMediaType: "image/png",
          createdAt: 1,
        })
        .unwrap();
      const manifest = buildCoreLineageManifestV2(
        [
          admitPrimarySurface(store, sessionId, "earlier", [
            {
              role: "user",
              content: [
                { type: "text", text: "look at this" },
                { type: "resource", uri, mediaType: "image/png" },
              ],
            },
          ]),
          admitPrimarySurface(store, sessionId, "reply", [
            { role: "user", content: "what is in the image?" },
          ]),
        ],
        { currentSegmentIndex: 1 },
      ).unwrap();
      const resourceAccess: Pick<ResourceAccess, "describe" | "open"> = {
        describe: () => Result.ok({ uri, detectedMediaType: "image/png" }),
        open: async () => {
          const blob = {
            version: 1 as const,
            objectId: "b1_00000000000000000000000000000001" as const,
            sha256: createHash("sha256").update(image).digest("hex"),
            byteLength: image.byteLength,
          };
          return Result.ok({
            descriptor: { uri, detectedMediaType: "image/png" },
            classification: { kind: "image" as const, mediaType: "image/png" },
            blob,
            stream: new Blob([image]).stream(),
            completion: Promise.resolve(Result.ok(blob)),
          });
        },
      };
      const prompts: string[][] = [];
      await using harness = await startScriptedRunner({
        resolveDiscordSessionContext: () => ({ parentChannelId: null, guildId: null }),
        config,
        resourceAccess,
        transcriptStore: store,
        conversationThreads: {
          planAutoInjectSearch: async () => autoInjectPlanForQuery("image", "Find the image."),
          search: async () => ({
            meta: {
              query: "image",
              limit: 1,
              mode: "hybrid",
              minScore: 0.1,
              count: 1,
              vectorAvailable: false,
            },
            results: [
              {
                surface: "discord" as const,
                threadId: "recalled",
                title: "Recalled thread",
                brief: "An earlier picture.",
                score: 0.9,
              },
            ],
          }),
          metadata: async () => {
            throw new Error("not used");
          },
          read: async () => {
            throw new Error("not used");
          },
          runSummarization: async () => {
            throw new Error("not used");
          },
        },
        doStream: async (call) => {
          prompts.push(
            call.prompt.flatMap((message) =>
              message.role === "user"
                ? message.content.map((part) => (part.type === "file" ? part.mediaType : part.text))
                : [],
            ),
          );
          return level1TextStep("a picture");
        },
      });
      const lifecycle = await harness.observe(requestId);
      await harness.publish({
        requestId,
        sessionId,
        requestClient: "discord",
        text: "what is in the image?",
        messages: manifest.segments.flatMap((segment) => segment.canonicalMessages),
        corePrimaryLineage: manifest,
      });
      await expect(lifecycle.terminal).resolves.toBe("resolved");
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("image/png");
      expect(prompts[0]?.join("\n")).not.toContain("[Conversation handoff]");
      expect(
        store.getCorePrimaryLineageManifest({ requestId }).unwrap()?.segments.at(-1)?.atoms,
      ).toEqual([
        expect.objectContaining({
          kind: "synthetic",
          source:
            generated === "heartbeat" ? "heartbeat-context" : "conversation-thread-auto-inject",
        }),
      ]);
    },
  );
});

describe("startBusAgentRunner Core-primary Claude production path", () => {
  it("promotes an auto-injected heartbeat turn and forks the exact linked reply with suffix-only input", async () => {
    const config = parseCoreConfigV2ToUniversal({});
    config.models.main = { model: "claude-code/sonnet" };
    config.surface.heartbeat.enabled = true;
    config.agent.retry = { enabled: false, maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 };
    config.conversation.thread.autoInject = {
      ...config.conversation.thread.autoInject,
      enabled: true,
      minTextUnits: 20,
      followUpMinTextUnits: 20,
      limit: 1,
      minScore: 0.1,
      expansionMinConfidence: 0.57,
      mode: "hybrid",
      filterCurrentParticipants: false,
    };
    const dataDir = await mkdtemp(path.join(tmpdir(), "lilac-runner-primary-auto-inject-"));
    const store = new SqliteTranscriptStore(
      migratedTranscriptDb(path.join(dataDir, "transcripts.db")),
    );
    const bus = createLilacBus(createInMemoryRawBus());
    const adapter = new ProductionPathDiscordAdapter();
    const sessionId = "primary-auto-inject-session";
    const starts: ClaudeNativeSessionStart[] = [];
    const modelPrompts: ModelMessage[][] = [];
    let plannedSearches = 0;
    const routedRequests: Array<{
      readonly headers?: Readonly<Record<string, string>>;
      readonly data: CmdRequestMessageData;
    }> = [];
    const routedSubResult = await bus.subscribeTopic(
      "cmd.request",
      { mode: "tail", offset: { type: "now" } },
      async (message) => {
        if (message.type === lilacEventTypes.CmdRequestMessage) {
          routedRequests.push(message);
        }
        return Result.ok(undefined);
      },
      () => "dead-letter",
    );
    if (routedSubResult.status === "error") throw routedSubResult.error;
    const routedSub = routedSubResult.value;
    const outputCreated = Promise.withResolvers<MsgRef>();
    const outputCreatedSubResult = await bus.subscribeTopic(
      "evt.surface",
      { mode: "tail", offset: { type: "now" } },
      async (message) => {
        if (
          message.type === lilacEventTypes.EvtSurfaceOutputMessageCreated &&
          message.headers?.request_id === `discord:${sessionId}:input-1`
        ) {
          const msgRef = message.data.msgRef;
          if (msgRef.platform === "discord") {
            outputCreated.resolve({
              platform: "discord",
              channelId: msgRef.channelId,
              messageId: msgRef.messageId,
            });
          }
        }
        return Result.ok(undefined);
      },
      () => "dead-letter",
    );
    if (outputCreatedSubResult.status === "error") throw outputCreatedSubResult.error;
    const outputCreatedSub = outputCreatedSubResult.value;
    const routedOutputUpdates: string[] = [];
    const outputUpdatedSubResult = await bus.subscribeTopic(
      "evt.adapter",
      { mode: "tail", offset: { type: "now" } },
      async (message) => {
        if (
          message.type === lilacEventTypes.EvtAdapterMessageUpdated &&
          message.data.platform === "discord"
        ) {
          routedOutputUpdates.push(message.data.messageId);
        }
        return Result.ok(undefined);
      },
      () => "dead-letter",
    );
    if (outputUpdatedSubResult.status === "error") throw outputUpdatedSubResult.error;
    const outputUpdatedSub = outputUpdatedSubResult.value;
    const adapterIngress = await bridgeAdapterToBus({
      eventSource: adapter,
      platform: "discord",
      bus,
      transcriptStore: store,
    });
    const requestBlobStore = await getTestBlobStore();
    const router = adaptDiscordRequestRouterStartOutcomeToHost(
      await startDiscordRequestRouter({
        adapter,
        bus,
        blobStore: requestBlobStore,
        resourceRegistry: createTestResourceRegistry(),
        requestDelivery: withMessages({
          async prepareAndPublish({ envelope }) {
            return (
              await bus.publish(lilacEventTypes.CmdRequestMessage, envelope.data, {
                headers: envelope.headers,
              })
            )
              .map(() => undefined)
              .mapError(
                (cause) =>
                  new DiscordRequestDeliveryFailed({
                    cause,
                    message: "Test request publication failed",
                  }),
              );
          },
        }),
        subscriptionId: "production-primary-auto-inject-router",
        config,
        transcriptStore: store,
        routerGate: async () => ({
          forward: true,
          reason: "deterministic integration route",
        }),
      }),
      () => {},
      () => {},
    );
    const outputRelay = await bridgeBusToAdapter({
      adapter,
      blobStore: requestBlobStore,
      bus,
      platform: "discord",
      policy: createDiscordRelayPolicy(adapter),
      subscriptionId: "production-primary-auto-inject-relay",
      reportFatalError: (error) => {
        throw error;
      },
      transcriptStore: store,
    });
    const runner = await startBusAgentRunner({
      resolveDiscordSessionContext: () => ({ parentChannelId: null, guildId: null }),
      bus,
      subscriptionId: "production-primary-auto-inject",
      reportFatalPanic: () => undefined,
      config,
      pluginManager: corePrimaryTestPluginManager(),
      cwd: dataDir,
      transcriptStore: store,
      issueControlCapability: () => ({ capability: "test-capability", principal: null }),
      conversationThreads: {
        planAutoInjectSearch: async () => {
          plannedSearches += 1;
          return autoInjectPlanForQuery("native continuation", "Find continuation context.");
        },
        search: async () => ({
          meta: {
            query: "native continuation",
            limit: 1,
            mode: "hybrid",
            minScore: 0.1,
            count: 1,
            vectorAvailable: false,
          },
          results: [
            {
              surface: "discord" as const,
              threadId: "related-thread",
              title: "Relevant native continuation context",
              brief: "A deterministic auto-injected result.",
              score: 0.9,
            },
          ],
        }),
        metadata: async () => {
          throw new Error("not used");
        },
        read: async () => {
          throw new Error("not used");
        },
        runSummarization: async () => {
          throw new Error("not used");
        },
      },
      materializeClaudeCodeRun: async (options) => {
        const start = options.nativeSession;
        if (!start || start.mode === "ephemeral")
          throw new Error("expected persistent Claude start");
        const runIndex = starts.length;
        starts.push(start);
        return claudeRun({
          options,
          start,
          runIndex,
          contextTokens: () => 100 + runIndex,
          doStream: async (call) => {
            modelPrompts.push([...call.prompt]);
            return level1TextStep(`auto-inject response ${runIndex + 1}`);
          },
        });
      },
    });

    const firstRequestId = `discord:${sessionId}:input-1`;
    const firstText = Array.from({ length: 40 }, (_, index) => `detail-${index}`).join(" ");
    const firstLifecycle = await observeRequestLifecycle(bus, firstRequestId);
    const firstRelayedResponse = await observeResponseAfterOutputRelay(bus, firstRequestId);
    await adapter.emitCreated({
      ref: { platform: "discord", channelId: sessionId, messageId: "input-1" },
      session: { platform: "discord", channelId: sessionId },
      userId: "user-1",
      userName: "User One",
      text: `<@bot> ${firstText}`,
      ts: Date.now() - 19_000,
      raw: {
        reference: {},
        discord: {
          isChat: true,
          isDMBased: false,
          mentionsBot: true,
          replyToBot: false,
          botUserId: "bot",
        },
      },
    });
    await expect(firstLifecycle.terminal).resolves.toBe("resolved");
    await firstRelayedResponse.relayed;
    expect(await outputCreated.promise).toEqual({
      platform: "discord",
      channelId: sessionId,
      messageId: "output-1",
    });

    const firstRouted = routedRequests.find(
      (request) => request.headers?.request_id === firstRequestId,
    );
    if (!firstRouted || firstRouted.data.corePrimaryLineage?.state !== "complete") {
      throw new Error("first request did not route with complete Stage 6 lineage");
    }
    const firstInputManifest = firstRouted.data.corePrimaryLineage;
    const persistedFirstManifest = store
      .getCorePrimaryLineageManifest({
        requestId: firstRequestId,
      })
      .unwrap();
    if (!persistedFirstManifest) throw new Error("auto-injected manifest was not persisted");
    expect(persistedFirstManifest.currentCanonicalStart).toBe(
      firstInputManifest.currentCanonicalStart,
    );
    expect(firstInputManifest.segments).toEqual(persistedFirstManifest.segments.slice(0, -2));
    expect(persistedFirstManifest.segments.at(-2)?.atoms).toEqual([
      expect.objectContaining({
        kind: "synthetic",
        source: "conversation-thread-auto-inject",
      }),
    ]);
    expect(
      persistedFirstManifest.segments.at(-1)?.canonicalMessages.map((message) => message.role),
    ).toEqual(["user"]);
    expect(persistedFirstManifest.segments.at(-1)?.atoms).toEqual([
      expect.objectContaining({ kind: "synthetic", source: "heartbeat-context" }),
    ]);
    const firstOutput = adapter.outputs[0];
    if (!firstOutput) throw new Error("first output stream was not created");
    expect(
      firstOutput.parts
        .filter((part) => part.type === "tool.status")
        .map((part) => part.update.status),
    ).toEqual(["start", "end"]);
    expect(firstOutput.parts[0]).toMatchObject({
      type: "tool.status",
      update: {
        status: "start",
        display: "conversation_thread_search auto-injected metadata",
      },
    });
    expect(
      adapter.updatedOutputMessageIds.filter((id) => id === firstOutput.messageId).length,
    ).toBe(firstOutput.parts.length);
    expect(routedOutputUpdates.filter((id) => id === firstOutput.messageId).length).toBe(
      firstOutput.parts.length,
    );
    expect(adapter.messages.get(firstOutput.messageId)?.text).toBe("auto-inject response 1");
    expect(
      store
        .getTranscriptBySurfaceMessage({
          platform: "discord",
          channelId: sessionId,
          messageId: firstOutput.messageId,
        })
        .unwrap()?.requestId,
    ).toBe(firstRequestId);
    const firstBinding = store
      .getCorePrimaryClaudeSessionBinding({
        providerId: "claude-code",
        requestClient: "discord",
        lilacSessionId: sessionId,
      })
      .unwrap();
    const firstTranscript = store
      .getRequestTranscript({
        requestId: firstRequestId,
      })
      .unwrap();
    if (!firstBinding || !firstTranscript?.transcriptDigest || !firstTranscript.providerState) {
      throw new Error("auto-injected first turn did not promote");
    }
    expect(firstBinding).toMatchObject(
      computeCorePrimaryClaudeTerminalHead({
        manifest: persistedFirstManifest,
        requestId: firstRequestId,
        transcriptDigest: firstTranscript.transcriptDigest,
        responseMessageCount: firstTranscript.messages.length,
        providerState: firstTranscript.providerState,
      }).unwrap(),
    );

    const secondRequestId = `discord:${sessionId}:input-2`;
    const secondLifecycle = await observeRequestLifecycle(bus, secondRequestId);
    const secondRelayedResponse = await observeResponseAfterOutputRelay(bus, secondRequestId);
    await adapter.emitCreated({
      ref: { platform: "discord", channelId: sessionId, messageId: "input-2" },
      session: { platform: "discord", channelId: sessionId },
      userId: "user-1",
      userName: "User One",
      text: "next",
      ts: Date.now(),
      raw: {
        reference: { messageId: firstOutput.messageId, channelId: sessionId },
        discord: {
          isChat: true,
          isDMBased: false,
          mentionsBot: false,
          replyToBot: true,
          botUserId: "bot",
        },
      },
    });
    await expect(secondLifecycle.terminal).resolves.toBe("resolved");
    await secondRelayedResponse.relayed;

    const secondRouted = routedRequests.find(
      (request) => request.headers?.request_id === secondRequestId,
    );
    if (!secondRouted || secondRouted.data.corePrimaryLineage?.state !== "complete") {
      throw new Error("second request did not route with complete Stage 6 lineage");
    }
    const secondManifest = secondRouted.data.corePrimaryLineage;
    expect(secondManifest.segments.map((segment) => segment.atoms[0]?.kind)).toEqual([
      "surface",
      "synthetic",
      "synthetic",
      "request",
      "surface",
    ]);
    expect(secondManifest.segments[3]?.requestSource?.aliases).toEqual([
      {
        requestClient: "discord",
        surfaceId: `discord:${sessionId}`,
        sessionId,
        messageId: firstOutput.messageId,
      },
    ]);
    expect(secondManifest.segments[1]?.canonicalMessages).toEqual(
      persistedFirstManifest.segments.at(-2)?.canonicalMessages,
    );
    const secondCurrentSegment = secondManifest.segments.at(-1);
    if (!secondCurrentSegment) throw new Error("second current segment is missing");
    expect(secondManifest.currentCanonicalStart).toBe(secondCurrentSegment.canonicalStart);

    expect(plannedSearches).toBe(1);
    expect(starts[0]).toMatchObject({
      mode: "fresh",
      sessionId: firstBinding.claudeSessionId,
    });
    expect(starts[1]).toMatchObject({
      mode: "fork",
      baseSessionId: firstBinding.claudeSessionId,
    });
    expect(modelPrompts).toHaveLength(2);
    expect(JSON.stringify(modelPrompts[0])).toContain("related-thread");
    expect(JSON.stringify(modelPrompts[1])).toContain("next");
    expect(JSON.stringify(modelPrompts[1])).not.toContain("detail-0");
    expect(JSON.stringify(modelPrompts[1])).not.toContain("related-thread");
    expect(
      store
        .getCorePrimaryClaudeSessionBinding({
          providerId: "claude-code",
          requestClient: "discord",
          lilacSessionId: sessionId,
        })
        .unwrap()?.revision,
    ).toBe(2);

    await Promise.all([
      firstLifecycle.stop(),
      secondLifecycle.stop(),
      firstRelayedResponse.stop(),
      secondRelayedResponse.stop(),
    ]);
    await runner.stop();
    await outputRelay.stop();
    await router.stop();
    await adapterIngress.stop();
    const routedStopped = await routedSub.stop();
    if (routedStopped.status === "error") throw routedStopped.error;
    const outputCreatedStopped = await outputCreatedSub.stop();
    if (outputCreatedStopped.status === "error") throw outputCreatedStopped.error;
    const outputUpdatedStopped = await outputUpdatedSub.stop();
    if (outputUpdatedStopped.status === "error") throw outputUpdatedStopped.error;
    store.close();
    await bus.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  it("promotes fresh and exact-fork tool-loop turns, then fences cancellation and CAS loss", async () => {
    const config = parseCoreConfigV2ToUniversal({});
    config.models.main = {
      model: "claude-code/sonnet",
      fallback: ["openai/must-not-run"],
    };
    config.agent.retry = { enabled: false, maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 };
    const dataDir = await mkdtemp(path.join(tmpdir(), "lilac-runner-primary-claude-"));
    const store = new SqliteTranscriptStore(
      migratedTranscriptDb(path.join(dataDir, "transcripts.db")),
    );
    const bus = createLilacBus(createInMemoryRawBus());
    const sessionId = "primary-claude-session";
    const starts: ClaudeNativeSessionStart[] = [];
    const modelPrompts: ModelMessage[][][] = [];
    const finalizationStarted = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const releaseFinalization = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const switchedModels: Array<string | undefined> = [];
    const materialize = async (
      options: Parameters<typeof materializeClaudeCodeRunResult>[0],
    ): Promise<MaterializedClaudeCodeRun> => {
      const start = options.nativeSession;
      if (!start || start.mode === "ephemeral") throw new Error("expected persistent Claude start");
      const runIndex = starts.length;
      starts.push(start);
      modelPrompts.push([]);
      let modelCalls = 0;
      let contextTokens = 100 + runIndex * 100;
      return claudeRun({
        options,
        start,
        runIndex,
        contextTokens: () => contextTokens,
        doStream: async (call) => {
          modelPrompts[runIndex]!.push([...call.prompt]);
          modelCalls += 1;
          if (runIndex === 1 && modelCalls === 1) {
            return level1ToolCallStep([{ toolCallId: "native-tool", toolName: "builtin" }]);
          }
          return level1TextStep(`native response ${runIndex + 1}`);
        },
        beforeObservation: () => {
          contextTokens += 25;
        },
        beforeFinalize: async () => {
          if (runIndex !== 2 && runIndex !== 3) return;
          const gateIndex = runIndex - 2;
          finalizationStarted[gateIndex]!.resolve(undefined);
          await releaseFinalization[gateIndex]!.promise;
        },
      });
    };
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "production-primary-claude",
      reportFatalPanic: () => undefined,
      config,
      pluginManager: corePrimaryTestPluginManager(),
      cwd: dataDir,
      transcriptStore: store,
      issueControlCapability: () => ({ capability: "test-capability", principal: null }),
      materializeClaudeCodeRun: materialize,
      createAgent: (options) => {
        const agent = new AiSdkPiAgent(options);
        const setModel = agent.setModel.bind(agent);
        agent.setModel = (model, providerOptions, modelSpecifier, reasoning) => {
          switchedModels.push(modelSpecifier);
          setModel(model, providerOptions, modelSpecifier, reasoning);
        };
        return agent;
      },
    });

    const firstRequestId = "discord:primary-claude-session:input-1";
    const firstMessages = [{ role: "user", content: "first current" }] satisfies ModelMessage[];
    const firstManifest = buildCoreLineageManifestV2([
      admitPrimarySurface(store, sessionId, "input-1", firstMessages),
    ]).unwrap();
    const firstLifecycle = await observeRequestLifecycle(bus, firstRequestId);
    await publishRunnerRequest({
      bus,
      requestId: firstRequestId,
      sessionId,
      requestClient: "discord",
      text: "first current",
      corePrimaryLineage: firstManifest,
    });
    await expect(firstLifecycle.terminal).resolves.toBe("resolved");
    await runner.waitForIdle();
    const firstBinding = store
      .getCorePrimaryClaudeSessionBinding({
        providerId: "claude-code",
        requestClient: "discord",
        lilacSessionId: sessionId,
      })
      .unwrap();
    if (!firstBinding) throw new Error("first binding was not promoted");
    const firstTranscript = store
      .getRequestTranscript({
        requestId: firstRequestId,
      })
      .unwrap();
    if (!firstTranscript?.transcriptDigest) throw new Error("first transcript digest is missing");
    const firstHead = computeCorePrimaryClaudeTerminalHead({
      manifest: firstManifest,
      requestId: firstRequestId,
      transcriptDigest: firstTranscript.transcriptDigest,
      responseMessageCount: firstTranscript.messages.length,
      providerState: {
        lastFamily: "claude-code",
        containsCrossFamilyTurns: false,
      },
    }).unwrap();
    expect(starts[0]).toMatchObject({
      mode: "fresh",
      sessionId: firstBinding.claudeSessionId,
    });
    expect(firstBinding).toMatchObject(firstHead);

    const secondRequestId = "discord:primary-claude-session:input-2";
    const secondMessages = [{ role: "user", content: "second current" }] satisfies ModelMessage[];
    const secondManifest = extendPrimaryManifest({
      store,
      sessionId,
      previous: firstManifest,
      completedRequestId: firstRequestId,
      outputMessageId: "output-1",
      currentMessageId: "input-2",
      currentMessages: secondMessages,
    });
    const secondLifecycle = await observeRequestLifecycle(bus, secondRequestId);
    await publishRunnerRequest({
      bus,
      requestId: secondRequestId,
      sessionId,
      requestClient: "discord",
      text: "second current",
      messages: secondManifest.segments.flatMap((segment) => segment.canonicalMessages),
      corePrimaryLineage: secondManifest,
    });
    expect({
      terminal: await secondLifecycle.terminal,
      details: secondLifecycle.details,
    }).toEqual({
      terminal: "resolved",
      details: [undefined, undefined],
    });
    const secondBinding = store
      .getCorePrimaryClaudeSessionBinding({
        providerId: "claude-code",
        requestClient: "discord",
        lilacSessionId: sessionId,
      })
      .unwrap();
    if (!secondBinding) throw new Error("second binding was not promoted");
    const secondTranscript = store
      .getRequestTranscript({
        requestId: secondRequestId,
      })
      .unwrap();
    if (!secondTranscript?.transcriptDigest) throw new Error("second transcript digest is missing");
    const secondHead = computeCorePrimaryClaudeTerminalHead({
      manifest: secondManifest,
      requestId: secondRequestId,
      transcriptDigest: secondTranscript.transcriptDigest,
      responseMessageCount: secondTranscript.messages.length,
      providerState: {
        lastFamily: "claude-code",
        containsCrossFamilyTurns: false,
      },
    }).unwrap();
    expect(starts[1]).toMatchObject({
      mode: "fork",
      baseSessionId: firstBinding.claudeSessionId,
      sessionId: secondBinding.claudeSessionId,
    });
    expect(modelPrompts[1]).toHaveLength(2);
    expect(JSON.stringify(modelPrompts[1]?.[0])).not.toContain("first current");
    expect(JSON.stringify(modelPrompts[1]?.[0])).toContain("second current");
    expect(JSON.stringify(modelPrompts[1]?.[1])).toContain(
      "Continue after the completed tool call.",
    );
    expect(
      JSON.stringify(store.getRequestTranscript({ requestId: secondRequestId }).unwrap()?.messages),
    ).toContain("native-tool");
    expect(secondBinding.canonicalMessageCount).toBe(
      secondManifest.segments.at(-1)!.canonicalEnd +
        store.getRequestTranscript({ requestId: secondRequestId }).unwrap()!.messages.length,
    );
    expect(secondBinding).toMatchObject(secondHead);
    expect(secondBinding.nativeContextTokens).toBeGreaterThan(firstBinding.nativeContextTokens);

    const cancellationRequestId = "discord:primary-claude-session:input-cancel";
    const cancellationMessages = [
      { role: "user", content: "cancel during finalize" },
    ] satisfies ModelMessage[];
    const cancellationManifest = extendPrimaryManifest({
      store,
      sessionId,
      previous: secondManifest,
      completedRequestId: secondRequestId,
      outputMessageId: "output-2",
      currentMessageId: "input-cancel",
      currentMessages: cancellationMessages,
    });
    const cancellationLifecycle = await observeRequestLifecycle(bus, cancellationRequestId);
    await publishRunnerRequest({
      bus,
      requestId: cancellationRequestId,
      sessionId,
      requestClient: "discord",
      text: "cancel during finalize",
      messages: cancellationManifest.segments.flatMap((segment) => segment.canonicalMessages),
      corePrimaryLineage: cancellationManifest,
    });
    await finalizationStarted[0]!.promise;
    await publishRunnerRequest({
      bus,
      requestId: cancellationRequestId,
      sessionId,
      requestClient: "discord",
      queue: "interrupt",
      text: "cancel",
      raw: { cancel: true },
    });
    releaseFinalization[0]!.resolve(undefined);
    await expect(cancellationLifecycle.terminal).resolves.toBe("cancelled");
    expect(starts[2]).toMatchObject({
      mode: "fork",
      baseSessionId: secondBinding.claudeSessionId,
    });
    expect(
      store.getCorePrimaryClaudeSessionAttempt({
        providerId: "claude-code",
        requestClient: "discord",
        lilacSessionId: sessionId,
        requestId: cancellationRequestId,
        attemptIndex: 0,
      }),
    ).toMatchObject({
      candidateSessionId:
        starts[2]?.mode === "fresh" || starts[2]?.mode === "fork" ? starts[2].sessionId : null,
      sourceSessionId: secondBinding.claudeSessionId,
      state: "cancelled",
    });
    expect(
      store
        .getCorePrimaryClaudeSessionBinding({
          providerId: "claude-code",
          requestClient: "discord",
          lilacSessionId: sessionId,
        })
        .unwrap(),
    ).toEqual(secondBinding);

    const raceRequestId = "discord:primary-claude-session:input-race";
    const raceMessages = [{ role: "user", content: "race finalize" }] satisfies ModelMessage[];
    const raceManifest = extendPrimaryManifest({
      store,
      sessionId,
      previous: secondManifest,
      completedRequestId: secondRequestId,
      outputMessageId: "output-2-race",
      currentMessageId: "input-race",
      currentMessages: raceMessages,
    });
    const raceLifecycle = await observeRequestLifecycle(bus, raceRequestId);
    await publishRunnerRequest({
      bus,
      requestId: raceRequestId,
      sessionId,
      requestClient: "discord",
      text: "race finalize",
      messages: raceManifest.segments.flatMap((segment) => segment.canonicalMessages),
      corePrimaryLineage: raceManifest,
    });
    await finalizationStarted[1]!.promise;
    expect(starts[3]).toMatchObject({
      mode: "fork",
      baseSessionId: secondBinding.claudeSessionId,
    });

    const competitorRequestId = "primary-competitor";
    const competitorSessionId = crypto.randomUUID();
    store
      .reserveCorePrimaryClaudeSessionAttempt({
        providerId: "claude-code",
        requestClient: "discord",
        lilacSessionId: sessionId,
        executionScopeHashVersion: 1,
        executionScopeHash: secondBinding.executionScopeHash,
        requestId: competitorRequestId,
        attemptIndex: 0,
        candidateSessionId: competitorSessionId,
        sourceSessionId: secondBinding.claudeSessionId,
        expectedBindingRevision: secondBinding.revision,
      })
      .unwrap();
    store.saveRequestTranscript({
      requestId: competitorRequestId,
      sessionId,
      requestClient: "discord",
      messages: [{ role: "assistant", content: "competitor response" }],
      corePrimaryLineage: raceManifest,
    });
    const competitorTranscript = store
      .getRequestTranscript({
        requestId: competitorRequestId,
      })
      .unwrap();
    if (!competitorTranscript?.transcriptDigest)
      throw new Error("competitor transcript is missing");
    const competitorHead = computeCorePrimaryClaudeTerminalHead({
      manifest: raceManifest,
      requestId: competitorRequestId,
      transcriptDigest: competitorTranscript.transcriptDigest,
      responseMessageCount: competitorTranscript.messages.length,
      providerState: {
        lastFamily: "claude-code",
        containsCrossFamilyTurns: false,
      },
    }).unwrap();
    store.publishCorePrimaryClaudeSuccess({
      providerId: "claude-code",
      requestClient: "discord",
      lilacSessionId: sessionId,
      requestId: competitorRequestId,
      attemptIndex: 0,
      terminalRequestId: competitorRequestId,
      terminalLineageVersion: 2,
      terminalAtomCount: competitorHead.atomCount,
      terminalPrefixDigest: competitorHead.prefixDigest,
      terminalCanonicalMessageCount: competitorHead.canonicalMessageCount,
      providerState: {
        lastFamily: "claude-code",
        containsCrossFamilyTurns: false,
      },
      nativeCwd: dataDir,
      nativeLastModified: 9_999,
      nativeContextTokens: 999,
      nativeContextMaxTokens: 4_000,
      lastModelSpecifier: "claude-code/sonnet",
      lastReasoning: "provider-default",
    });
    expect(
      store
        .promoteCorePrimaryClaudeSessionBinding({
          providerId: "claude-code",
          requestClient: "discord",
          lilacSessionId: sessionId,
          requestId: competitorRequestId,
          attemptIndex: 0,
        })
        .unwrap(),
    ).toBe(true);
    releaseFinalization[1]!.resolve(undefined);
    await expect(raceLifecycle.terminal).resolves.toBe("resolved");
    expect(
      store
        .getCorePrimaryClaudeSessionBinding({
          providerId: "claude-code",
          requestClient: "discord",
          lilacSessionId: sessionId,
        })
        .unwrap(),
    ).toMatchObject({
      claudeSessionId: competitorSessionId,
      atomCount: competitorHead.atomCount,
      prefixDigest: competitorHead.prefixDigest,
      canonicalMessageCount: competitorHead.canonicalMessageCount,
    });
    expect(
      store.getCorePrimaryClaudeSessionAttempt({
        providerId: "claude-code",
        requestClient: "discord",
        lilacSessionId: sessionId,
        requestId: raceRequestId,
        attemptIndex: 0,
      })?.state,
    ).toBe("failed");
    expect(
      store.getCorePrimaryClaudeSessionAttempt({
        providerId: "claude-code",
        requestClient: "discord",
        lilacSessionId: sessionId,
        requestId: raceRequestId,
        attemptIndex: 0,
      }),
    ).toMatchObject({
      candidateSessionId:
        starts[3]?.mode === "fresh" || starts[3]?.mode === "fork" ? starts[3].sessionId : null,
      sourceSessionId: secondBinding.claudeSessionId,
    });
    expect(switchedModels).toEqual([]);

    await Promise.all([
      firstLifecycle.stop(),
      secondLifecycle.stop(),
      cancellationLifecycle.stop(),
      raceLifecycle.stop(),
    ]);
    await runner.stop();
    store.close();
    await bus.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  it("does not invoke a configured cross-family fallback after a Claude failure", async () => {
    const config = parseCoreConfigV2ToUniversal({});
    config.models.main = { model: "claude-code/sonnet", fallback: ["openai/must-not-run"] };
    config.agent.retry = { enabled: false, maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 };
    await using temporary = await temporaryTranscriptStore();
    const { dataDir, store } = temporary;
    const sessionId = "primary-no-fallback";
    let materializations = 0;
    const switchedModels: Array<string | undefined> = [];
    await using harness = await startScriptedRunner({
      config,
      cwd: dataDir,
      transcriptStore: store,
      materializeClaudeCodeRun: async (options) => {
        materializations += 1;
        const start = options.nativeSession;
        if (!start || start.mode === "ephemeral")
          throw new Error("expected persistent Claude start");
        return claudeRun({
          options,
          start,
          runIndex: 0,
          contextTokens: () => 100,
          doStream: async () => {
            throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
          },
        });
      },
      createAgent: (options) => {
        const agent = new AiSdkPiAgent(options);
        const setModel = agent.setModel.bind(agent);
        agent.setModel = (model, providerOptions, modelSpecifier, reasoning) => {
          switchedModels.push(modelSpecifier);
          setModel(model, providerOptions, modelSpecifier, reasoning);
        };
        return agent;
      },
    });
    const requestId = "discord:primary-no-fallback:input";
    const lifecycle = await harness.observe(requestId);
    await harness.publish({
      requestId,
      sessionId,
      requestClient: "discord",
      text: "fail without fallback",
      corePrimaryLineage: buildCoreLineageManifestV2([
        admitPrimarySurface(store, sessionId, "input", [
          { role: "user", content: "fail without fallback" },
        ]),
      ]).unwrap(),
    });

    await expect(lifecycle.terminal).resolves.toBe("failed");
    expect(materializations).toBe(1);
    expect(switchedModels).toEqual([]);
    expect(
      store
        .getCorePrimaryClaudeSessionBinding({
          providerId: "claude-code",
          requestClient: "discord",
          lilacSessionId: sessionId,
        })
        .unwrap(),
    ).toBeNull();
  });
});

describe("Core-primary lineage that loses its checkpoint during the run", () => {
  it.each([
    { outcome: "resolved" as const, finalText: "The finished answer" },
    { outcome: "failed" as const, finalText: "Error: provider unavailable" },
  ])("saves the transcript of a run that $outcome", async ({ outcome, finalText }) => {
    await using transcripts = await temporaryTranscriptStore();
    const { store } = transcripts;
    const sessionId = "deleted-checkpoint-channel";
    const seed = [{ role: "user", content: "seed" }] satisfies ModelMessage[];
    store
      .saveRequestTranscript({
        requestId: "discord:seed",
        sessionId,
        requestClient: "discord",
        messages: [...seed, { role: "assistant", content: "seed response" }],
        providerState: { lastFamily: "ai-sdk", containsCrossFamilyTurns: false },
        contextMeta: { type: "compaction", formatVersion: 1 },
        corePrimaryLineage: buildCoreLineageManifestV2([
          admitPrimarySurface(store, sessionId, "seed-input", seed),
        ]).unwrap(),
      })
      .unwrap();
    const reply = { platform: "discord", channelId: sessionId, messageId: "seed-output" } as const;
    store.linkSurfaceMessagesToRequest({
      requestId: "discord:seed",
      created: [reply],
      last: reply,
    });
    const checkpoint = store.getRequestTranscript({ requestId: "discord:seed" }).unwrap();
    if (!checkpoint?.transcriptDigest) throw new Error("compaction checkpoint missing");
    const lineage = buildCoreLineageManifestV2([
      {
        atoms: [
          {
            kind: "checkpoint",
            requestId: "discord:seed",
            transcriptDigest: checkpoint.transcriptDigest,
          },
        ],
        canonicalMessages: checkpoint.messages,
      },
      admitPrimarySurface(store, sessionId, "next-input", [{ role: "user", content: "continue" }]),
    ]).unwrap();

    const bus = createLilacBus(createInMemoryRawBus());
    await using harness = await startScriptedRunner({
      bus,
      transcriptStore: store,
      doStream: async () => {
        store.unlinkSurfaceMessage(reply).unwrap();
        if (outcome === "failed") throw new Error("provider unavailable");
        return level1TextStep(finalText);
      },
    });
    const lifecycle = await harness.observe("discord:next");
    await harness.publish({
      requestId: "discord:next",
      sessionId,
      requestClient: "discord",
      text: "continue",
      messages: lineage.segments.flatMap((segment) => segment.canonicalMessages),
      corePrimaryLineage: lineage,
    });

    expect(await lifecycle.terminal).toBe(outcome);
    expect(store.getRequestTranscript({ requestId: "discord:seed" }).unwrap()).toBeNull();
    expect(store.getRequestTranscript({ requestId: "discord:next" }).unwrap()?.finalText).toBe(
      finalText,
    );
  });
});

describe("Core-primary input that arrives during a run", () => {
  const LONG_REQUEST = `Compare the two designs. ${"requirement ".repeat(60)}end-of-request`;
  const LONG_RESULT = `${"finding ".repeat(60)}end-of-result`;
  const MIDRUN_INPUT = "also check the price";

  /** A runner whose first model call waits for `releaseFirstCall` and then calls a tool. */
  async function startGatedRun(
    store: SqliteTranscriptStore,
    sessionId: string,
    params: { claude?: boolean; jobs?: Parameters<typeof startScriptedRunner>[0]["jobs"] } = {},
  ) {
    const pluginManager = corePrimaryTestPluginManager();
    pluginManager.buildLevel1ToolsetResult = async () =>
      Result.ok(level1TestToolset({ builtinExecute: () => LONG_RESULT }));
    const firstCallStarted = Promise.withResolvers<void>();
    const releaseFirstCall = Promise.withResolvers<void>();
    const prompts: string[] = [];
    const doStream: ModelScript = async ({ prompt }) => {
      prompts.push(JSON.stringify(prompt));
      if (prompts.length > 1) return level1TextStep(`answer ${prompts.length}`);
      firstCallStarted.resolve(undefined);
      await releaseFirstCall.promise;
      return level1ToolCallStep([{ toolCallId: "lookup", toolName: "builtin" }]);
    };
    const claudeStarts: Exclude<ClaudeNativeSessionStart, { mode: "ephemeral" }>[] = [];
    const config = parseCoreConfigV2ToUniversal({});
    if (params.claude) {
      config.models.main = { model: "claude-code/sonnet", fallback: [] };
      config.agent.retry = { enabled: false, maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 };
    }
    const harness = await startScriptedRunner({
      config,
      pluginManager,
      transcriptStore: store,
      ...(params.jobs ? { jobs: params.jobs } : {}),
      ...(params.claude
        ? {
            materializeClaudeCodeRun: async (options) => {
              const start = options.nativeSession;
              if (!start || start.mode === "ephemeral") {
                throw new Error("expected persistent Claude start");
              }
              claudeStarts.push(start);
              return claudeRun({
                options,
                start,
                runIndex: claudeStarts.length - 1,
                contextTokens: () => 100,
                doStream,
              });
            },
          }
        : { doStream }),
    });
    const input = (messageId: string, text: string) =>
      admitPrimarySurface(store, sessionId, messageId, [{ role: "user", content: text }]);
    const manifest = buildCoreLineageManifestV2([input("input-first", LONG_REQUEST)]).unwrap();
    const requestId = `discord:${sessionId}:first`;
    const lifecycle = await harness.observe(requestId);
    const publish = (
      queue: "prompt" | "steer" | "followUp",
      text: string,
      lineage: CoreLineageManifestV2,
    ) =>
      harness.publish({
        requestId,
        sessionId,
        requestClient: "discord",
        queue,
        text,
        corePrimaryLineage: lineage,
      });
    return {
      harness,
      claudeStarts,
      prompts,
      firstCallStarted: firstCallStarted.promise,
      start: () => publish("prompt", LONG_REQUEST, manifest),
      sendMidRun: (queue: "steer" | "followUp") =>
        publish(
          queue,
          MIDRUN_INPUT,
          buildCoreLineageManifestV2([input("input-midrun", MIDRUN_INPUT)]).unwrap(),
        ),
      finish: async () => {
        releaseFirstCall.resolve(undefined);
        await expect(lifecycle.terminal).resolves.toBe("resolved");
      },
      askNext: async () => {
        await completeLineageRequest(harness, {
          requestId: `discord:${sessionId}:next`,
          sessionId,
          text: "next request",
          corePrimaryLineage: extendPrimaryManifest({
            store,
            sessionId,
            previous: manifest,
            completedRequestId: requestId,
            outputMessageId: "output-first",
            currentMessageId: "input-next",
            currentMessages: [{ role: "user", content: "next request" }],
          }),
        });
        return prompts.at(-1)!;
      },
      [Symbol.asyncDispose]: async () => {
        releaseFirstCall.resolve(undefined);
        await harness.close();
      },
    };
  }

  function expectFullHistory(prompt: string) {
    expect(prompt).toContain(LONG_REQUEST);
    expect(prompt).toContain(LONG_RESULT);
  }

  it.each(["steer", "followUp"] as const)(
    "keeps the run's full history after a %s, and hands it to the next request",
    async (queue) => {
      await using transcripts = await temporaryTranscriptStore();
      await using run = await startGatedRun(transcripts.store, `midrun-${queue}`);
      await run.start();
      await run.firstCallStarted;
      await run.sendMidRun(queue);
      await run.finish();

      expect(run.prompts.at(-1)).toContain(MIDRUN_INPUT);
      expectFullHistory(run.prompts.at(-1)!);

      const nextPrompt = await run.askNext();
      expect(nextPrompt).toContain("next request");
      expect(nextPrompt).toContain(MIDRUN_INPUT);
      expectFullHistory(nextPrompt);
    },
  );

  it.each(["steer", "followUp"] as const)(
    "keeps the Claude session after a %s, and continues it in the next request",
    async (queue) => {
      await using transcripts = await temporaryTranscriptStore();
      await using run = await startGatedRun(transcripts.store, `midrun-claude-${queue}`, {
        claude: true,
      });
      await run.start();
      await run.firstCallStarted;
      await run.sendMidRun(queue);
      await run.finish();

      expect(run.claudeStarts).toMatchObject([{ mode: "fresh" }]);
      const sent = run.prompts.join("\n");
      // Claude Code keeps its own tool results, so only the text crosses to it.
      expect(sent).toContain(LONG_REQUEST);
      expect(sent).toContain(MIDRUN_INPUT);
      expect(sent).not.toContain("[Conversation handoff]");

      const nextPrompt = await run.askNext();
      expect(run.claudeStarts[1]).toMatchObject({
        mode: "fork",
        baseSessionId: run.claudeStarts[0]!.sessionId,
      });
      expect(nextPrompt).toContain("next request");
      expect(nextPrompt).not.toContain("[Conversation handoff]");
    },
  );

  it("keeps the earlier conversation when queued messages of one request run together", async () => {
    await using transcripts = await temporaryTranscriptStore();
    const { store } = transcripts;
    const sessionId = "midrun-coalesced";
    await using run = await startGatedRun(store, sessionId);
    await run.start();
    await run.firstCallStarted;
    const input = (messageId: string, text: string) =>
      admitPrimarySurface(store, sessionId, messageId, [{ role: "user", content: text }]);
    const earlier = `An earlier message. ${"detail ".repeat(60)}end-of-earlier`;
    const requestId = `discord:${sessionId}:queued`;
    const queued = [
      buildCoreLineageManifestV2([input("earlier", earlier), input("queued-1", "one")]).unwrap(),
      buildCoreLineageManifestV2([input("queued-2", "two")]).unwrap(),
    ];
    for (const corePrimaryLineage of queued) {
      await run.harness.publish({
        requestId,
        sessionId,
        requestClient: "discord",
        text: "queued",
        messages: corePrimaryLineage.segments.flatMap((segment) => segment.canonicalMessages),
        corePrimaryLineage,
      });
    }
    await run.finish();
    await run.harness.runner.waitForIdle();

    expect(run.prompts).toHaveLength(3);
    expect(run.prompts[2]).toContain(earlier);
    expect(run.prompts[2]).toContain("two");
    expect(store.getCorePrimaryLineageManifest({ requestId }).unwrap()).toMatchObject({
      currentCanonicalStart: 1,
      segments: [
        { atoms: [{ messageId: "earlier" }] },
        { atoms: [{ messageId: "queued-1" }] },
        { atoms: [{ messageId: "queued-2" }] },
      ],
    });
  });

  it("tells of a job again when the run that read of it was cancelled and its history is summarized", async () => {
    await using transcripts = await temporaryTranscriptStore();
    const { store } = transcripts;
    const sessionId = "cancelled-news";
    const outputTail = `${"step ".repeat(60)}end-of-job`;
    const event = {
      job: { jobId: "job-1", label: "build", status: "exited", exitCode: 0 },
      outputTail,
      outputTailTruncated: false,
    } as unknown as JobEvent;
    const prompts: string[] = [];
    const readWhenAcknowledged: boolean[] = [];
    await using harness = await startScriptedRunner({
      transcriptStore: store,
      jobs: {
        subscribe: () => () => undefined,
        noteUserInput: () => undefined,
        hasPendingEvents: (_sessionId: string, reader: JobEventReader) => !reader.read.has("job-1"),
        pendingEvents: async () => [event],
        acknowledgeEvents: (jobIds: readonly string[]) => {
          if (jobIds.length > 0)
            readWhenAcknowledged.push(prompts.some((prompt) => prompt.includes("end-of-job")));
          return true;
        },
        hasActiveAwait: () => false,
        stopAwaitJobs: async () => undefined,
        onRunSettled: async () => undefined,
      } as unknown as NonNullable<Parameters<typeof startScriptedRunner>[0]["jobs"]>,
      doStream: async ({ prompt }) => {
        prompts.push(JSON.stringify(prompt));
        if (prompts.length > 3) throw new Error("the run does not end");
        return level1TextStep(`answer ${prompts.length}`);
      },
    });
    const corePrimaryLineage = buildCoreLineageManifestV2([
      admitPrimarySurface(store, sessionId, "cancelled", [
        { role: "user", content: "start the build" },
        // Core summarizes a history that has the tool calls of the other provider family.
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "build",
              toolName: "bash",
              input: {},
              providerExecuted: true,
            },
            {
              type: "tool-result",
              toolCallId: "build",
              toolName: "bash",
              output: { type: "text", value: "started" },
            },
          ],
        },
        buildJobEventMessage(event),
        { role: "assistant", content: "Cancelled." },
      ]),
      admitPrimarySurface(store, sessionId, "next", [{ role: "user", content: "go on" }]),
    ]).unwrap();
    await completeLineageRequest(harness, {
      requestId: `discord:${sessionId}:next`,
      sessionId,
      text: "go on",
      corePrimaryLineage,
    });
    await harness.runner.waitForIdle();

    expect(prompts[0]).toContain("[Conversation handoff]");
    expect(prompts[0]).not.toContain("end-of-job");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("end-of-job");
    expect(readWhenAcknowledged).toEqual([true]);
  });

  it.each(["before the first turn", "during the run"])(
    "keeps the full history when a job ends %s",
    async (moment) => {
      await using transcripts = await temporaryTranscriptStore();
      let pending = moment === "before the first turn";
      const jobs = {
        subscribe: () => () => undefined,
        noteUserInput: () => undefined,
        hasPendingEvents: () => pending,
        pendingEvents: async () => [{ job: { jobId: "job-1", status: "exited", exitCode: 0 } }],
        acknowledgeEvents: (jobIds: readonly string[]) => {
          if (jobIds.length > 0) pending = false;
        },
        hasActiveAwait: () => false,
        stopAwaitJobs: async () => undefined,
        onRunSettled: async () => undefined,
      } as unknown as NonNullable<Parameters<typeof startScriptedRunner>[0]["jobs"]>;
      await using run = await startGatedRun(transcripts.store, "midrun-job", { jobs });
      await run.start();
      await run.firstCallStarted;
      if (moment === "during the run") pending = true;
      await run.finish();

      expect(run.prompts.at(-1)).toContain("job-1");
      expectFullHistory(run.prompts.at(-1)!);
      const nextPrompt = await run.askNext();
      expect(nextPrompt).toContain("job-1");
      expectFullHistory(nextPrompt);
    },
  );
});

describe("Core-primary local compaction replacement", () => {
  it("falls back from an owned utility-model failure", () => {
    const fallbackModel = new MockLanguageModelV4({ modelId: "fallback" });
    const reported: ClaudeCodeRunExternalFailure[] = [];
    const failure = new ClaudeCodeRunExternalFailure({
      operation: "Claude utility model construction",
      cause: new Error("construction failed"),
      message: "Claude utility model construction failed",
    });
    const run = {
      createUtilityModelResult: () => Result.err(failure),
    };

    const model = resolveCoreClaudeCompactionSummaryModel({
      run,
      fallback: () => fallbackModel,
      onFailure: (error) => reported.push(error),
    });

    expect(model).toBe(fallbackModel);
    expect(reported).toEqual([failure]);
  });

  it.each([0, 2])(
    "maps current segment %i and prepares retained mixed history in the fresh payload",
    async (currentSegmentIndex) => {
      const dataDir = await mkdtemp(path.join(tmpdir(), "lilac-primary-compaction-"));
      const store = new SqliteTranscriptStore(
        migratedTranscriptDb(path.join(dataDir, "transcripts.db")),
      );
      const oldPrefix = [
        { role: "user", content: `old question ${"x".repeat(20_000)}` },
        { role: "assistant", content: "old answer" },
      ] satisfies ModelMessage[];
      const retainedHistorical = [
        { role: "user", content: "retained historical question" },
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "old-tool",
              toolName: "builtin",
              input: {},
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "old-tool",
              toolName: "builtin",
              output: { type: "text", value: "historical tool output" },
            },
          ],
        },
        { role: "assistant", content: "retained historical answer" },
      ] satisfies ModelMessage[];
      const current = [
        {
          role: "user",
          content: [
            { type: "text", text: "current question" },
            {
              type: "file",
              data: new Uint8Array([1, 2, 3]),
              mediaType: "image/png",
            },
          ],
        },
      ] satisfies ModelMessage[];
      const oldPrefixStored = projectStoredMessagesV1(oldPrefix).unwrap();
      const retainedHistoricalStored = projectStoredMessagesV1(retainedHistorical).unwrap();
      const currentStored = projectStoredMessagesV1([
        {
          role: "user",
          content: [
            { type: "text", text: "current question" },
            {
              type: "blob",
              blob: {
                version: 1,
                objectId: `b1_${"11".repeat(16)}`,
                sha256: "22".repeat(32),
                byteLength: 3,
              },
              mediaType: "image/png",
            },
          ],
        },
      ]).unwrap();
      const originalMessages = [...oldPrefix, ...retainedHistorical, ...current];
      let lineage: CorePrimaryLineageV2 = buildCoreLineageManifestV2(
        [
          {
            atoms: [
              {
                kind: "synthetic",
                source: "old-prefix",
                messageDigest: hashCanonicalStoredMessagesV2(oldPrefixStored).unwrap().hash,
              },
            ],
            canonicalMessages: oldPrefixStored,
          },
          {
            atoms: [
              {
                kind: "synthetic",
                source: "retained-history",
                messageDigest:
                  hashCanonicalStoredMessagesV2(retainedHistoricalStored).unwrap().hash,
              },
            ],
            canonicalMessages: retainedHistoricalStored,
          },
          {
            atoms: [
              {
                kind: "synthetic",
                source: "current-media",
                messageDigest: hashCanonicalStoredMessagesV2(currentStored).unwrap().hash,
              },
            ],
            canonicalMessages: currentStored,
          },
        ],
        { currentSegmentIndex },
      ).unwrap();
      const mainPayloads: ModelMessage[][] = [];
      const mainModel = new MockLanguageModelV4({
        modelId: "sonnet",
        doStream: async (call) => {
          mainPayloads.push([...call.prompt]);
          return level1TextStep("fresh response");
        },
      });
      const summaryModel = new MockLanguageModelV4({
        modelId: "summary",
        doStream: async () => level1TextStep("## Objective\n- Preserve current input."),
      });
      const materializedStarts: ClaudeNativeSessionStart[] = [];
      const disposedSessionIds: string[] = [];
      const observation: ClaudeNativeAttemptObservation = {
        requestedSessionId: null,
        sourceSessionId: null,
        initSessionId: null,
        resultSessionId: null,
        contextTokens: null,
        contextMaxTokens: null,
        requiredObservabilityError: null,
      };
      const runtime = createCorePrimaryClaudeRuntime({
        store,
        sessionId: "compaction-session",
        requestId: "compaction-request",
        providerId: "claude-code",
        modelSpecifier: "claude-code/sonnet",
        reasoning: "provider-default",
        executionScopeHash: "scope",
        executionCwd: dataDir,
        getLineage: () => lineage,
        materialize: async (start) => {
          materializedStarts.push(start);
          return {
            agentModel: mainModel,
            executeCall: executeAiSdkModelCall,
            continuationModel: mainModel,
            createUtilityModelResult: () => Result.ok(summaryModel),
            control: inertClaudeControl,
            nativeSession: {
              getObservation: () => ({
                ...observation,
                requestedSessionId: start.mode === "ephemeral" ? null : start.sessionId,
                initSessionId: start.mode === "ephemeral" ? null : start.sessionId,
                resultSessionId: start.mode === "ephemeral" ? null : start.sessionId,
              }),
              waitForObservation: async () => observation,
              finalizeResult: async () =>
                Result.ok({
                  status: "unpromotable" as const,
                  issues: [
                    {
                      code: "candidate-missing" as const,
                      message: "not finalized in this test",
                    },
                  ],
                  observations: observation,
                  candidate: null,
                }),
            },
            dispose: async () => {
              if (start.mode !== "ephemeral") disposedSessionIds.push(start.sessionId);
            },
            async disposeResult() {
              if (start.mode !== "ephemeral") disposedSessionIds.push(start.sessionId);
              return Result.ok();
            },
          };
        },
      }).unwrap();
      await runtime.prepareModelCall({
        canonicalMessages: originalMessages,
        fullBudgetView: originalMessages,
        runtime: {
          model: mainModel,
          modelSpecifier: "claude-code/sonnet",
          executionMode: "provider-tools",
        },
        payload: { mode: "full" },
        transformContext: { system: "test", tools: level1TestToolset().tools },
      });
      const agent = new AiSdkPiAgent({
        system: "test",
        model: mainModel,
        modelSpecifier: "claude-code/sonnet",
        messages: originalMessages,
        tools: level1TestToolset().tools,
        sendToolsToModel: false,
        prepareModelCall: runtime.prepareModelCall,
      });
      let replacement:
        | {
            originalSuffixStart: number;
            replacementSuffixStart: number;
            replacementMessageCount: number;
          }
        | undefined;
      const detach = await attachAutoCompaction(agent, {
        model: "claude-code/sonnet",
        modelCapability: new ModelCapability(),
        summaryModel,
        resolveContextLimit: async () => ({ context: 2_000, output: 200 }),
        inputEstimateFloor: () => (replacement === undefined ? 2_000 : null),
        thresholdInputSource: "transcript-estimate",
        keepRecentTurns: 2,
        keepRecentTokens: 1_000,
        prepareFullModelView: (messages) => runtime.prepareHistoryView(messages),
        prepareFullBudgetView: (messages, context) =>
          runtime.prepareFullBudgetView(messages, context.canonicalStartIndex),
        onCompactionEnd: (event) => {
          if (event.status !== "completed" || !event.canonicalReplacement) return;
          replacement = event.canonicalReplacement;
          lineage = degradeCorePrimaryLineageForMutation(
            "compaction-checkpoint-transform",
            mapCorePrimaryCompactionCurrentCanonicalStart({
              previousCurrentCanonicalStart: lineage.currentCanonicalStart,
              replacement: event.canonicalReplacement,
            }),
          );
        },
      });

      try {
        await agent.continue();
      } finally {
        detach();
        await runtime.retireAtRunEnd();
      }

      expect(replacement).toMatchObject({
        originalSuffixStart: 3,
        replacementSuffixStart: 1,
        replacementMessageCount: 5,
      });
      expect(String(lineage.state)).toBe("fresh-only");
      expect(lineage.currentCanonicalStart).toBe(currentSegmentIndex === 0 ? 0 : 4);
      expect("reason" in lineage ? lineage.reason : null).toBe("compaction-checkpoint-transform");
      expect(materializedStarts).toHaveLength(2);
      expect(materializedStarts[0]).toMatchObject({ mode: "fresh" });
      expect(materializedStarts[1]).toMatchObject({ mode: "fresh" });
      const firstStart = materializedStarts[0];
      const replacementStart = materializedStarts[1];
      if (
        !firstStart ||
        !replacementStart ||
        firstStart.mode === "ephemeral" ||
        replacementStart.mode === "ephemeral"
      ) {
        throw new Error("expected persisted compaction candidates");
      }
      expect(replacementStart.sessionId).not.toBe(firstStart.sessionId);
      expect(disposedSessionIds).toContain(firstStart.sessionId);
      expect(agent.state.messages.slice(1, 5)).toEqual([
        ...retainedHistorical.slice(1),
        ...current,
      ]);
      expect(mainPayloads).toHaveLength(1);
      const actualPayload = mainPayloads[0]!;
      const serializedPayload = JSON.stringify(actualPayload);
      expect(serializedPayload.includes('"type":"tool-call"')).toBe(currentSegmentIndex === 0);
      expect(serializedPayload.includes('"type":"tool-result"')).toBe(currentSegmentIndex === 0);
      expect(serializedPayload).toContain("historical tool output");
      const payloadCurrent = actualPayload.find(
        (message) =>
          message.role === "user" &&
          Array.isArray(message.content) &&
          message.content.some((part) => part.type === "file"),
      );
      if (!payloadCurrent || !Array.isArray(payloadCurrent.content)) {
        throw new Error("current media payload is missing");
      }
      expect(
        payloadCurrent.content.some(
          (part) => part.type === "text" && part.text === "current question",
        ),
      ).toBe(true);
      expect(
        payloadCurrent.content.some(
          (part) => part.type === "file" && part.mediaType === "image/png",
        ),
      ).toBe(true);

      store.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  );
});
