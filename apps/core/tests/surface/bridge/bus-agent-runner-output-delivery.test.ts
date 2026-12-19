import { migratedTranscriptDb } from "../../helpers/migrated-native-dbs";
import { discordSkippedReply, skipReplyTool } from "../../../src/tools/skip-reply";
import {
  AgentRunJournalSqliteFailure,
  type AgentRunCheckpointV1,
} from "../../../src/surface/bridge/agent-run-journal";
import { projectAssistantTextHistory } from "../../../src/surface/bridge/request-composition/normalization";
import { buildGeneratedMessage } from "@stanley2058/lilac-agent";
import { createCorePrimaryLineageFreshOnlyV2 } from "@stanley2058/lilac-event-bus";
import { generatedMessageMetadata } from "@stanley2058/lilac-agent";
import { describe, expect, it, spyOn } from "bun:test";
import { Logger } from "@stanley2058/simple-module-logger";
import path from "node:path";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  createLilacBus,
  lilacEventTypes,
  outReqTopic,
  type Message,
} from "@stanley2058/lilac-event-bus";
import { parseCoreConfigV2ToUniversal } from "@stanley2058/lilac-utils";
import { APICallError, jsonSchema, tool, type ModelMessage, type ToolSet } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { Result } from "better-result";
import { createMemoryBlobStore, type BlobStore } from "@stanley2058/lilac-blob-storage";
import { AiSdkPiAgent } from "@stanley2058/lilac-agent";
import { projectTranscriptMessagesForPersistence } from "../../../src/surface/bridge/bus-agent-runner";
import { CustomCommandManager } from "../../../src/custom-commands/manager";
import { createCoreToolPluginManager } from "../../../src/plugins";
import { SqliteTranscriptStore } from "../../../src/transcript/transcript-store";
import { createStoredMessageIdentityProjectionV1 } from "../../../src/transcript/stored-message-materialization";
import {
  FICTIONAL_OPENAI_MODELS,
  startBusAgentRunner,
  transcriptResultValue,
  getRequestTranscript,
  level1TestToolset,
  level1TextStep,
  level1PhasedTextStep,
  level1ToolCallStep,
  level1TextAndToolCallStep,
  createInMemoryRawBus,
  deferred,
  observeRequestLifecycle,
  publishRunnerRequest,
  acceptedRunnerDelivery,
  corePrimaryTestPluginManager,
} from "./bus-agent-runner-test-support";
import { useTestBlobStore } from "./bus-agent-runner-test-support";

useTestBlobStore();

function skipReplyPluginManager() {
  const toolset = level1TestToolset();
  return corePrimaryTestPluginManager(undefined, {
    ...toolset,
    tools: { ...toolset.tools, skip_reply: skipReplyTool },
    directToolNames: new Set(["skip_reply"]),
  });
}

describe("startBusAgentRunner production path", () => {
  it("keeps a follow-up sender admitted while fallback attachments materialize", async () => {
    const config = parseCoreConfigV2ToUniversal({});
    config.models.main = { model: "openai/primary", fallback: ["openai/fallback"] };
    config.models.capability = FICTIONAL_OPENAI_MODELS;
    config.agent.retry = { enabled: false, maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 };
    const fallbackReadStarted = deferred<void>();
    const releaseFallbackRead = deferred<void>();
    const followUpApplied = deferred<void>();
    const bindingContexts: unknown[] = [];
    const toolContexts: unknown[] = [];
    const baseBlobStore = transcriptResultValue(await createMemoryBlobStore());
    const upload = transcriptResultValue(
      await baseBlobStore.startUpload({
        source: new TextEncoder().encode("fallback attachment"),
        retention: { kind: "durable" },
      }),
    );
    const attachment = transcriptResultValue(await upload.completion);
    let fallbackReadPaused = false;
    const blobStore: BlobStore = {
      startUpload: (input) => baseBlobStore.startUpload(input),
      startStagedUpload: (input) => baseBlobStore.startStagedUpload(input),
      adopt: (handle) => baseBlobStore.adopt(handle),
      resolve: (handle, options) => baseBlobStore.resolve(handle, options),
      open: async (ref) => {
        if (bindingContexts.length === 2 && !fallbackReadPaused) {
          fallbackReadPaused = true;
          fallbackReadStarted.resolve(undefined);
          await releaseFallbackRead.promise;
        }
        return baseBlobStore.open(ref);
      },
      delete: (target) => baseBlobStore.delete(target),
      maintain: (input) => baseBlobStore.maintain(input),
      close: (input) => baseBlobStore.close(input),
    };
    const toolset = level1TestToolset();
    toolset.tools.builtin = tool({
      inputSchema: jsonSchema<Record<string, never>>({ type: "object", properties: {} }),
      execute: (_input, options) => {
        toolContexts.push(options.context);
        return "ok";
      },
    });
    const pluginManager = corePrimaryTestPluginManager((context) => {
      bindingContexts.push(context);
    }, toolset);
    const bus = createLilacBus(createInMemoryRawBus());
    let fallbackCalls = 0;
    const fallbackModel = new MockLanguageModelV4({
      modelId: "fallback",
      doStream: async () => {
        fallbackCalls += 1;
        return fallbackCalls === 1
          ? level1ToolCallStep([{ toolCallId: "fallback-sender", toolName: "builtin" }])
          : level1TextStep("done");
      },
    });
    const runner = await startBusAgentRunner({
      bus,
      blobStore,
      config,
      pluginManager,
      subscriptionId: "fallback-concurrent-follow-up",
      reportFatalPanic: () => undefined,
      resolveDiscordSessionContext: () => ({ parentChannelId: null, guildId: null }),
      issueControlCapability: (input) => ({
        capability: "test-capability",
        principal: input.authenticatedOrigin
          ? {
              platform: input.authenticatedOrigin.platform,
              userId: input.authenticatedOrigin.userId,
            }
          : null,
        authenticatedOrigin: input.authenticatedOrigin ?? null,
        safetyMode: input.safetyMode,
      }),
      createAgent: (options) => {
        const agent = new AiSdkPiAgent({
          ...options,
          model: new MockLanguageModelV4({
            modelId: "primary",
            doStream: async () => {
              throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
            },
          }),
        });
        const setModel = agent.setModel.bind(agent);
        spyOn(agent, "setModel").mockImplementation((_model, options, spec, reasoning) => {
          setModel(fallbackModel, options, spec, reasoning);
        });
        const followUp = agent.followUp.bind(agent);
        spyOn(agent, "followUp").mockImplementation((message) => {
          const id = followUp(message);
          followUpApplied.resolve(undefined);
          return id;
        });
        return agent;
      },
    });
    const sessionId = "fallback-concurrent-follow-up";
    const requestId = `discord:${sessionId}:first`;
    const origin = (userId: string, messageId: string) => ({
      authenticatedOrigin: {
        platform: "discord",
        userId,
        messageRef: { platform: "discord", channelId: sessionId, messageId },
      },
    });
    const lifecycle = await observeRequestLifecycle(bus, requestId);
    try {
      transcriptResultValue(
        await runner.resumeAcceptedDelivery(
          acceptedRunnerDelivery({
            requestDeliveryId: crypto.randomUUID(),
            requestId,
            sessionId,
            requestClient: "discord",
            queue: "prompt",
            raw: origin("user-a", "first"),
            messages: [
              {
                role: "user",
                content: [
                  { type: "text", text: "first" },
                  {
                    type: "blob",
                    blob: attachment,
                    mediaType: "text/plain",
                    filename: "context.txt",
                  },
                ],
              },
            ],
          }),
        ),
      );
      expect(
        await Promise.race([
          fallbackReadStarted.promise.then(() => "fallback-read"),
          lifecycle.terminal,
        ]),
      ).toBe("fallback-read");
      await publishRunnerRequest({
        bus,
        requestId,
        sessionId,
        requestClient: "discord",
        queue: "followUp",
        text: "second",
        raw: origin("user-b", "second"),
      });
      expect(
        await Promise.race([followUpApplied.promise.then(() => "follow-up"), lifecycle.terminal]),
      ).toBe("follow-up");
      releaseFallbackRead.resolve(undefined);
      await expect(lifecycle.terminal).resolves.toBe("resolved");
      expect(bindingContexts).toHaveLength(2);
      expect(toolContexts).toHaveLength(1);
      expect(toolContexts[0]).toBe(bindingContexts[1]);
      expect(toolContexts[0]).toMatchObject({
        requestInitiator: { platform: "discord", userId: "user-a" },
        currentTurnUserId: "user-b",
        currentTurnMessageRef: { platform: "discord", channelId: sessionId, messageId: "second" },
        safetyMode: "trusted",
        metadata: { controlCapability: "test-capability", onActivity: expect.any(Function) },
      });
    } finally {
      releaseFallbackRead.resolve(undefined);
      await lifecycle.stop();
      await runner.stop();
      await pluginManager.destroy();
      await bus.close();
      transcriptResultValue(await blobStore.close({ deadlineAtMs: Date.now() + 1_000 }));
    }
  });

  it("publishes OpenAI phases and honors a final-answer NO_REPLY", async () => {
    const config = parseCoreConfigV2ToUniversal({});
    config.models.main = { model: "openai/phased" };
    config.models.capability = FICTIONAL_OPENAI_MODELS;
    const dataDir = await mkdtemp(path.join(tmpdir(), "lilac-runner-phased-output-"));
    const pluginManager = createCoreToolPluginManager({
      runtime: { config },
      dataDir,
    });
    const bus = createLilacBus(createInMemoryRawBus());
    let createdAgents = 0;
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "production-phased-output",
      reportFatalPanic: () => undefined,
      config,
      pluginManager,
      issueControlCapability: () => ({
        capability: "test-capability",
        principal: null,
      }),
      createAgent: (options) => {
        createdAgents += 1;
        return new AiSdkPiAgent({
          ...options,
          model: new MockLanguageModelV4({
            modelId: "phased",
            doStream: level1PhasedTextStep(createdAgents === 1 ? "Final answer." : "NO_REPLY"),
          }),
        });
      },
    });
    const requestId = "github:phased-output:request";
    const lifecycle = await observeRequestLifecycle(bus, requestId);
    const responsePublished = deferred<void>();
    const textDeltas: Array<{
      delta: string;
      phase?: "commentary" | "final_answer";
      phaseBoundaryPrefixChars?: number;
    }> = [];
    const outputSubscriptionResult = await bus.subscribeTopic(
      outReqTopic(requestId),
      { mode: "tail", offset: { type: "now" } },
      async (message) => {
        if (message.type === lilacEventTypes.EvtAgentOutputDeltaText) {
          textDeltas.push(message.data);
        }
        if (message.type === lilacEventTypes.EvtAgentOutputResponseText) {
          responsePublished.resolve(undefined);
        }
        return Result.ok(undefined);
      },
      () => "dead-letter",
    );
    if (outputSubscriptionResult.status === "error") throw outputSubscriptionResult.error;
    const outputSubscription = outputSubscriptionResult.value;

    await publishRunnerRequest({
      bus,
      requestId,
      sessionId: "phased-output",
      text: "show both phases",
    });

    await expect(lifecycle.terminal).resolves.toBe("resolved");
    await responsePublished.promise;
    expect(textDeltas).toEqual([
      { delta: "Commentary.", phase: "commentary" },
      {
        delta: "\n\nFinal answer.",
        phase: "final_answer",
        phaseBoundaryPrefixChars: 2,
      },
    ]);

    const skippedRequestId = "github:phased-output:skip";
    const skippedLifecycle = await observeRequestLifecycle(bus, skippedRequestId);
    const skippedDeltas: typeof textDeltas = [];
    const skippedResets: string[] = [];
    const skippedResponse = deferred<{
      finalText: string;
      delivery?: "reply" | "skip";
    }>();
    const skippedOutputSubscriptionResult = await bus.subscribeTopic(
      outReqTopic(skippedRequestId),
      { mode: "tail", offset: { type: "now" } },
      async (message) => {
        if (message.type === lilacEventTypes.EvtAgentOutputDeltaText) {
          skippedDeltas.push(message.data);
        }
        if (message.type === lilacEventTypes.EvtAgentOutputTextReset) {
          skippedResets.push(message.data.text);
        }
        if (message.type === lilacEventTypes.EvtAgentOutputResponseText) {
          skippedResponse.resolve(message.data);
        }
        return Result.ok(undefined);
      },
      () => "dead-letter",
    );
    if (skippedOutputSubscriptionResult.status === "error") {
      throw skippedOutputSubscriptionResult.error;
    }
    const skippedOutputSubscription = skippedOutputSubscriptionResult.value;
    await publishRunnerRequest({
      bus,
      requestId: skippedRequestId,
      sessionId: "phased-output-skip",
      text: "skip the final response",
    });

    await expect(skippedLifecycle.terminal).resolves.toBe("resolved");
    await expect(skippedResponse.promise).resolves.toMatchObject({
      finalText: "",
      delivery: "skip",
    });
    expect(skippedDeltas).toEqual([{ delta: "Commentary.", phase: "commentary" }]);
    expect(skippedResets).toEqual([""]);

    const skippedOutputStopped = await skippedOutputSubscription.stop();
    if (skippedOutputStopped.status === "error") throw skippedOutputStopped.error;
    await skippedLifecycle.stop();
    const outputStopped = await outputSubscription.stop();
    if (outputStopped.status === "error") throw outputStopped.error;
    await lifecycle.stop();
    await runner.stop();
    await pluginManager.destroy();
    await bus.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  it.each([
    "standalone",
    "mixed",
    "invalid",
    "skip-first",
    "skip-follow-up",
    "job-event",
    "recovered-control",
    "recovered-skip",
    "recovered-skip-follow-up",
    "after-work",
    "batched",
  ] as const)("keeps Discord skip history and output consistent for a %s call", async (mode) => {
    const dir = await mkdtemp(path.join(tmpdir(), "discord-skip-"));
    const store = new SqliteTranscriptStore(migratedTranscriptDb(path.join(dir, "transcripts.db")));
    const info = spyOn(Logger.prototype, "info");
    const warn = spyOn(Logger.prototype, "warn");
    const logged = (spy: typeof info, message: string) =>
      spy.mock.calls.filter((call) => call[0] === message).length;
    const outputs: string[] = [];
    const bus = createLilacBus(createInMemoryRawBus({ onPublish: (type) => outputs.push(type) }));
    const pluginManager = skipReplyPluginManager();
    const config = parseCoreConfigV2ToUniversal({});
    config.models.main = { model: "openai/skip-test" };
    config.models.capability = FICTIONAL_OPENAI_MODELS;
    const requestId = "discord:channel:101";
    const reason = "The discussion is between other participants.";
    const lifecycle = await observeRequestLifecycle(bus, requestId);
    const concurrent = mode === "skip-first" || mode === "skip-follow-up";
    const firstStarted = deferred<void>();
    const followUpApplied = deferred<void>();
    const releaseFirst = deferred<void>();
    const inputMessage = (messageId: string) => ({
      text: `<LILAC_META:v1>{"platform":"discord","message_id":"${messageId}"}</LILAC_META:v1>
Alex, can you check?`,
      raw: {
        authenticatedOrigin: {
          platform: "discord",
          userId: "user",
          messageRef: { platform: "discord", channelId: "channel", messageId },
        },
      },
    });
    let calls = 0;
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "test-discord-skip",
      startPaused: mode === "recovered-skip-follow-up",
      config,
      pluginManager,
      transcriptStore: store,
      blobStore: transcriptResultValue(await createMemoryBlobStore()),
      issueControlCapability: () => ({ capability: "test", principal: null }),
      reportFatalPanic: (panic) => {
        throw panic;
      },
      createAgent: (options) => {
        const agent = new AiSdkPiAgent({
          ...options,
          model: new MockLanguageModelV4({
            modelId: "skip-test",
            doStream: async () => {
              calls++;
              if (concurrent && calls === 1) {
                firstStarted.resolve(undefined);
                await releaseFirst.promise;
              }
              const call = {
                toolName: "skip_reply",
                toolCallId: "skip",
                input: JSON.stringify({ reason: mode === "invalid" ? "" : reason }),
              };
              if (calls === 1 && (mode === "mixed" || mode === "invalid"))
                return level1TextAndToolCallStep("Already visible.", call);
              if (mode === "recovered-skip-follow-up") return level1TextStep("Normal reply.");
              if (mode === "after-work" && calls === 1)
                return level1ToolCallStep([{ toolName: "builtin", toolCallId: "work" }]);
              if (mode === "batched" && calls === 1)
                return level1ToolCallStep([
                  { ...call, toolCallId: "batched-skip" },
                  { toolName: "builtin", toolCallId: "work" },
                ]);
              const skipOn =
                mode === "skip-follow-up" || mode === "after-work" || mode === "batched" ? 2 : 1;
              return calls === skipOn
                ? level1ToolCallStep([call], "Private reasoning.")
                : level1TextStep("Normal reply.");
            },
          }),
        });
        const followUp = agent.followUp.bind(agent);
        spyOn(agent, "followUp").mockImplementation((message) => {
          const id = followUp(message);
          followUpApplied.resolve(undefined);
          return id;
        });
        return agent;
      },
    });
    try {
      const root = inputMessage("101");
      const rootMessages = [{ role: "user" as const, content: root.text }];
      const lineage = transcriptResultValue(
        createCorePrimaryLineageFreshOnlyV2("empty-selection", 0),
      );
      if (
        mode === "recovered-control" ||
        mode === "recovered-skip" ||
        mode === "recovered-skip-follow-up"
      ) {
        const requestDeliveryId = crypto.randomUUID();
        const accepted = acceptedRunnerDelivery({
          requestDeliveryId,
          requestId,
          sessionId: "channel",
          requestClient: "discord",
          queue: "prompt",
          raw: root.raw,
          messages: rootMessages,
          corePrimaryLineage: lineage,
        });
        transcriptResultValue(
          await runner.resumeAcceptedDelivery(accepted, {
            state: "active",
            createdAt: 1,
            updatedAt: 2,
            handle: { runId: requestDeliveryId, requestId, sessionId: "channel", sequence: 2 },
            checkpoint: {
              version: 1,
              messages:
                mode === "recovered-control"
                  ? [...rootMessages, { role: "user", content: inputMessage("102").text }]
                  : [
                      ...rootMessages,
                      {
                        role: "assistant",
                        content: [
                          { type: "tool-call", toolCallId: "work", toolName: "builtin", input: {} },
                        ],
                      },
                      {
                        role: "tool",
                        content: [
                          {
                            type: "tool-result",
                            toolCallId: "work",
                            toolName: "builtin",
                            output: { type: "text", value: "builtin" },
                          },
                        ],
                      },
                      {
                        role: "assistant",
                        content: [
                          {
                            type: "tool-call",
                            toolCallId: "skip",
                            toolName: "skip_reply",
                            input: { reason },
                          },
                        ],
                      },
                      {
                        role: "tool",
                        content: [
                          {
                            type: "tool-result",
                            toolCallId: "skip",
                            toolName: "skip_reply",
                            output: { type: "text", value: "Reply skipped." },
                          },
                        ],
                      },
                    ],
              currentTurnUserId: "user",
              loadedCatalogIds: [],
              retainedRequestDeliveries: [],
            },
          }),
        );
        if (mode === "recovered-skip-follow-up") {
          const follow = inputMessage("102");
          transcriptResultValue(
            await runner.resumeAcceptedDelivery(
              acceptedRunnerDelivery({
                requestId,
                requestDeliveryId: crypto.randomUUID(),
                sessionId: "channel",
                requestClient: "discord",
                queue: "followUp",
                raw: follow.raw,
                messages: [{ role: "user", content: follow.text }],
              }),
            ),
          );
          runner.activate();
        }
      } else {
        await publishRunnerRequest({
          bus,
          requestId,
          sessionId: "channel",
          requestClient: "discord",
          ...root,
          corePrimaryLineage: lineage,
          ...(mode === "job-event"
            ? {
                messages: [
                  ...rootMessages,
                  buildGeneratedMessage({
                    kind: "job_event",
                    id: "completed-job",
                    content: "No action needed.",
                  }),
                ],
              }
            : {}),
        });
      }
      if (concurrent) {
        expect(
          await Promise.race([firstStarted.promise.then(() => "started"), lifecycle.terminal]),
        ).toBe("started");
        await publishRunnerRequest({
          bus,
          requestId,
          sessionId: "channel",
          requestClient: "discord",
          queue: "followUp",
          ...inputMessage("102"),
        });
        expect(
          await Promise.race([followUpApplied.promise.then(() => "queued"), lifecycle.terminal]),
        ).toBe("queued");
        releaseFirst.resolve(undefined);
      }
      expect(await lifecycle.terminal).toBe("resolved");
      if (mode === "recovered-skip" || mode === "recovered-skip-follow-up") {
        const reset = outputs.indexOf(lilacEventTypes.EvtAgentOutputTextReset);
        expect(reset).toBeGreaterThan(outputs.indexOf(lilacEventTypes.EvtRequestReply));
        if (mode === "recovered-skip-follow-up")
          expect(reset).toBeLessThan(outputs.indexOf(lilacEventTypes.EvtAgentOutputDeltaText));
      }
      if (mode === "standalone")
        expect(outputs.indexOf(lilacEventTypes.EvtAgentOutputDeltaReasoning)).toBeLessThan(
          outputs.indexOf(lilacEventTypes.EvtAgentOutputTextReset),
        );
      if (mode === "mixed") {
        expect(outputs).toContain(lilacEventTypes.EvtAgentOutputDeltaText);
        expect(outputs.indexOf(lilacEventTypes.EvtAgentOutputDeltaText)).toBeLessThan(
          outputs.indexOf(lilacEventTypes.EvtAgentOutputTextReset),
        );
      }
      const accepted =
        mode === "standalone" ||
        mode === "skip-first" ||
        mode === "job-event" ||
        mode === "mixed" ||
        mode === "recovered-skip" ||
        mode === "recovered-skip-follow-up" ||
        mode === "after-work" ||
        mode === "batched";
      expect(calls).toBe(
        mode === "recovered-skip"
          ? 0
          : concurrent || mode === "invalid" || mode === "after-work" || mode === "batched"
            ? 2
            : 1,
      );
      expect(discordSkippedReply(store, "channel", "101")?.reason).toBe(
        accepted ? reason : undefined,
      );
      if (mode === "invalid")
        expect(getRequestTranscript(store, { requestId })?.finalText).toContain("Already visible.");
      if (concurrent || mode === "recovered-skip-follow-up")
        expect(getRequestTranscript(store, { requestId })?.finalText).toBe("Normal reply.");
      expect(discordSkippedReply(store, "channel", "102")?.reason).toBe(
        mode === "skip-follow-up" || mode === "recovered-control" ? reason : undefined,
      );
      if (
        mode === "standalone" ||
        mode === "mixed" ||
        mode === "job-event" ||
        mode === "recovered-skip" ||
        mode === "after-work" ||
        mode === "batched"
      ) {
        const saved = getRequestTranscript(store, { requestId });
        expect(saved?.finalText).toBe("");
        expect(discordSkippedReply(store, "channel", "101")?.messages).toEqual(saved?.messages);
      }
      // Schema-invalid input emits no tool execution events, and recovered skips ran before restart.
      const toolSkips =
        mode === "invalid" || mode === "recovered-skip" || mode === "recovered-skip-follow-up"
          ? 0
          : 1;
      expect(logged(info, "reply skipped")).toBe(toolSkips);
      expect(logged(info, "agent requested skip reply")).toBe(0);
      expect(logged(warn, "skip_reply rejected")).toBe(mode === "batched" ? 1 : 0);
      if (mode === "after-work" || mode === "recovered-skip")
        expect(
          discordSkippedReply(store, "channel", "101")?.messages.flatMap((message) =>
            typeof message.content === "string"
              ? []
              : message.content.flatMap((part) =>
                  part.type === "tool-call" || part.type === "tool-result"
                    ? [`${part.type}:${part.toolCallId}`]
                    : [],
                ),
          ),
        ).toEqual(["tool-call:work", "tool-result:work", "tool-call:skip", "tool-result:skip"]);
    } finally {
      info.mockRestore();
      warn.mockRestore();
      releaseFirst.resolve(undefined);
      await lifecycle.stop();
      await runner.stop();
      await pluginManager.destroy();
      await bus.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("silences an intermediate NO_REPLY turn while preserving its tool exchange", async () => {
    const config = parseCoreConfigV2ToUniversal({});
    config.models.main = { model: "openai/silent-turn" };
    config.models.capability = FICTIONAL_OPENAI_MODELS;
    config.agent.retry = {
      enabled: false,
      maxRetries: 0,
      baseDelayMs: 0,
      maxDelayMs: 0,
    };
    const dataDir = await mkdtemp(path.join(tmpdir(), "lilac-runner-silent-turn-"));
    const store = new SqliteTranscriptStore(
      migratedTranscriptDb(path.join(dataDir, "transcripts.db")),
    );
    const bus = createLilacBus(createInMemoryRawBus());
    const pluginManager = corePrimaryTestPluginManager();
    const modelPrompts: ModelMessage[][] = [];
    let modelCalls = 0;
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "production-silent-turn",
      reportFatalPanic: () => undefined,
      config,
      pluginManager,
      transcriptStore: store,
      issueControlCapability: () => ({
        capability: "test-capability",
        principal: null,
      }),
      createAgent: (options) =>
        new AiSdkPiAgent({
          ...options,
          model: new MockLanguageModelV4({
            modelId: "silent-turn",
            doStream: async (call) => {
              modelPrompts.push([...call.prompt]);
              modelCalls += 1;
              return modelCalls === 1
                ? level1TextAndToolCallStep("NO_REPLY", {
                    toolCallId: "call-silent",
                    toolName: "builtin",
                  })
                : level1TextStep("final answer");
            },
          }),
        }),
    });
    const requestId = "github:silent-turn-session:request";
    const lifecycle = await observeRequestLifecycle(bus, requestId);
    const responsePublished = deferred<void>();
    const outputEvents: Array<Message<unknown>> = [];
    const outputSubscriptionResult = await bus.subscribeTopic(
      outReqTopic(requestId),
      { mode: "tail", offset: { type: "now" } },
      async (message) => {
        outputEvents.push(message);
        if (message.type === lilacEventTypes.EvtAgentOutputResponseText) {
          responsePublished.resolve(undefined);
        }
        return Result.ok(undefined);
      },
      () => "dead-letter",
    );
    if (outputSubscriptionResult.status === "error") throw outputSubscriptionResult.error;
    const outputSubscription = outputSubscriptionResult.value;

    await publishRunnerRequest({
      bus,
      requestId,
      sessionId: "silent-turn-session",
      text: "wait for the work",
    });

    await expect(lifecycle.terminal).resolves.toBe("resolved");
    await responsePublished.promise;
    expect(modelCalls).toBe(2);
    expect(JSON.stringify(outputEvents)).not.toContain("NO_REPLY");
    expect(
      outputEvents.find((message) => message.type === lilacEventTypes.EvtAgentOutputResponseText)
        ?.data,
    ).toMatchObject({ finalText: "final answer", delivery: "reply" });
    const secondTurnAssistantMessages = modelPrompts[1]?.filter(
      (message) => message.role === "assistant",
    );
    expect(JSON.stringify(secondTurnAssistantMessages)).not.toContain("NO_REPLY");
    expect(JSON.stringify(secondTurnAssistantMessages)).toContain("call-silent");
    const transcript = getRequestTranscript(store, { requestId });
    expect(transcript?.finalText).toBe("final answer");
    expect(JSON.stringify(transcript?.messages)).not.toContain("NO_REPLY");
    expect(JSON.stringify(transcript?.messages)).toContain("call-silent");

    const outputStopped = await outputSubscription.stop();
    if (outputStopped.status === "error") throw outputStopped.error;
    await lifecycle.stop();
    await runner.stop();
    await pluginManager.destroy();
    store.close();
    await bus.close();
    await rm(dataDir, { recursive: true, force: true });
  });
});

it.each([
  [false, false, "ordinary"],
  [true, false, "ordinary"],
  [false, true, "ordinary"],
  [true, true, "ordinary"],
  [false, true, "compacted"],
  [true, true, "compacted"],
  [true, true, "setup-failure"],
  [true, true, "compacted-repaired"],
  [true, false, "checkpoint-write-failure"],
  [false, true, "heartbeat"],
  [false, false, "post-input-thinking"],
  [false, false, "non-durable"],
  [false, true, "missing-discarded-attachment"],
] as const)(
  "repairs Anthropic thinking once and appends heartbeat context (retry fails: %s, resume: %s, checkpoint: %s)",
  async (retryFails, resume, checkpointKind) => {
    const compacted = checkpointKind === "compacted";
    const repairedCompaction = checkpointKind === "compacted-repaired";
    const setupFailure = checkpointKind === "setup-failure";
    const writeFailure = checkpointKind === "checkpoint-write-failure";
    const nonDurable = checkpointKind === "non-durable";
    const heartbeat = checkpointKind === "heartbeat";
    const postInputThinking = checkpointKind === "post-input-thinking";
    const sessionId = heartbeat ? "__heartbeat__" : "native:thinking-recovery";
    const requestClient = postInputThinking || heartbeat ? "github" : "native";
    const expectedCalls = setupFailure
      ? 0
      : postInputThinking
        ? 2
        : writeFailure || (resume && !compacted)
          ? 1
          : 2;
    const config = parseCoreConfigV2ToUniversal({});
    config.models.main = { model: "anthropic/claude-opus-5-5" };
    config.surface.heartbeat.enabled = true;
    config.agent.retry = { enabled: false, maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 };
    const dataDir = await mkdtemp(path.join(tmpdir(), "thinking-recovery-"));
    const pluginManager = createCoreToolPluginManager({ runtime: { config }, dataDir });
    const bus = createLilacBus(createInMemoryRawBus());
    const store = new SqliteTranscriptStore(
      migratedTranscriptDb(path.join(dataDir, "transcripts.db")),
    );
    const blobStore = transcriptResultValue(await createMemoryBlobStore());
    const checkpoints: AgentRunCheckpointV1[] = [];
    const journal: NonNullable<Parameters<typeof startBusAgentRunner>[0]["agentRunJournal"]> = {
      openRun: (owner) => Result.ok({ ...owner, runId: owner.requestDeliveryId, sequence: 1 }),
      writeCheckpoint: (handle, checkpoint) => {
        if (writeFailure && checkpoint.anthropicThinkingRepaired)
          return Result.err(
            new AgentRunJournalSqliteFailure({
              operation: "write",
              code: "SQLITE_IOERR",
              message: "checkpoint write failed",
            }),
          );
        checkpoints.push(checkpoint);
        return Result.ok({ ...handle, sequence: handle.sequence + 1 });
      },
      markTerminal: (handle) => Result.ok({ ...handle, sequence: handle.sequence + 1 }),
      resetRun: () => Result.ok(undefined),
      removeReconciled: () => Result.ok(undefined),
    };
    let calls = 0;
    let liveAgent: AiSdkPiAgent<ToolSet> | undefined;
    const prompts: unknown[] = [];
    const runner = await startBusAgentRunner({
      bus,
      config,
      pluginManager,
      subscriptionId: "thinking-recovery",
      transcriptStore: store,
      blobStore,
      ...(!resume ? { agentRunJournal: journal } : {}),
      nativeExecution: {
        validate: () => Result.ok({ safetyMode: "restricted" }),
        settled: async () => Result.ok(undefined),
      },
      issueHeartbeatCapability: () => "test-heartbeat-capability",
      issueControlCapability: () => ({ capability: "test-capability", principal: null }),
      reportFatalPanic: () => undefined,
      createAgent: (options) => {
        if (setupFailure) throw new Error("model setup failed");
        expect(JSON.stringify(options.system)).not.toContain("Heartbeat Context");
        liveAgent = new AiSdkPiAgent({
          ...options,
          model: new MockLanguageModelV4({
            provider: "anthropic.messages",
            modelId: "claude-opus-5-5",
            doStream: async (call) => {
              prompts.push(call.prompt);
              calls += 1;
              if (postInputThinking && calls === 1)
                liveAgent!.appendMessages([
                  {
                    role: "assistant",
                    content: [
                      {
                        type: "reasoning",
                        text: "thinking",
                        providerOptions: { anthropic: { signature: "generated-signature" } },
                      },
                    ],
                  },
                  { role: "user", content: "Continue the response" },
                ]);
              if (!resume && !postInputThinking && !nonDurable && calls === 2) {
                const checkpoint = checkpoints.at(-1);
                expect(checkpoint?.anthropicThinkingRepaired).toBe(true);
                expect(JSON.stringify(checkpoint?.messages)).not.toContain("old-signature");
                expect(JSON.stringify(checkpoint?.messages)).not.toContain("retained.txt");
              }
              if (((!resume || compacted) && calls === 1) || retryFails)
                throw new APICallError({
                  message:
                    "messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. The `system` prompt differs from the one this block was created with.",
                  url: "https://api.anthropic.com/v1/messages",
                  requestBodyValues: {},
                  statusCode: 400,
                  isRetryable: false,
                });
              return level1TextStep("recovered");
            },
          }),
        });
        return liveAgent;
      },
    });
    const requestId = "native:thinking-recovery:request";
    const requestDeliveryId = crypto.randomUUID();
    const lifecycle = await observeRequestLifecycle(bus, requestId);
    try {
      const raw = {
        native: {
          requestId,
          requestDeliveryId,
          threadId: "thinking-recovery",
          authorUserId: "starter",
          starterUserId: "starter",
          turnId: "turn",
          inputId: "input",
          historyGeneration: 0,
        },
        authenticatedActor: { platform: "native", userId: "starter" },
        authenticatedOrigin: {
          platform: "native",
          userId: "starter",
          messageRef: {
            platform: "native",
            channelId: "thinking-recovery",
            messageId: "request",
          },
        },
      };
      const messages: ModelMessage[] = [
        { role: "user", content: "first" },
        {
          role: "assistant",
          content: [
            {
              type: "reasoning",
              text: "",
              providerOptions: { anthropic: { signature: "old-signature" } },
            },
            { type: "text", text: "first answer" },
            {
              type: "file",
              data: new Uint8Array([65, 66]),
              mediaType: "text/plain",
              filename: "retained.txt",
            },
          ],
        },
        {
          role: "user",
          content:
            '<LILAC_META:v1>{"platform":"native","thread_id":"thinking-recovery","message_id":"request"}</LILAC_META:v1>\nnext',
        },
      ];
      if (nonDurable)
        for (const message of messages) {
          if (message.role !== "assistant" || typeof message.content === "string") continue;
          message.content = message.content.filter((part) => part.type !== "file");
        }
      if (compacted || repairedCompaction)
        messages.unshift(
          { role: "user", content: "older turn" },
          {
            role: "assistant",
            content: [
              {
                type: "reasoning",
                text: "",
                providerOptions: { anthropic: { signature: "compacted-signature" } },
              },
              { type: "text", text: "older answer" },
            ],
          },
        );
      const persistMessages = (providerMessages: readonly ModelMessage[]) =>
        projectTranscriptMessagesForPersistence({
          identityProjection: createStoredMessageIdentityProjectionV1(),
          providerMessages,
          blobStore,
          transcriptStore: store,
        });
      const storedMessages = await persistMessages(messages);
      if (checkpointKind === "missing-discarded-attachment")
        for (const message of storedMessages) {
          if (message.role !== "assistant" || typeof message.content === "string") continue;
          for (const part of message.content) {
            if (part.type !== "blob") continue;
            transcriptResultValue(await blobStore.delete(part.blob));
          }
        }
      if (resume) {
        const accepted = acceptedRunnerDelivery({
          requestDeliveryId,
          requestId,
          sessionId,
          requestClient,
          queue: "prompt",
          messages: storedMessages,
          raw,
        });
        const restored: ModelMessage[] =
          compacted || repairedCompaction
            ? [
                { role: "user", content: "<context-compaction>summary</context-compaction>" },
                ...messages.slice(2),
              ]
            : projectAssistantTextHistory(messages);
        if (repairedCompaction) {
          restored.splice(0, restored.length, ...projectAssistantTextHistory(restored));
          restored.push({
            role: "assistant",
            content: [
              {
                type: "reasoning",
                text: "",
                providerOptions: { anthropic: { signature: "fresh-signature" } },
              },
              { type: "text", text: "continued after repair" },
            ],
          });
        }
        const checkpointMessages = [
          ...restored,
          buildGeneratedMessage({
            kind: "heartbeat_context",
            id: `${requestId}:heartbeat-context`,
            content: `Original heartbeat sourceRequestId='${requestId}'`,
          }),
        ];
        transcriptResultValue(
          await runner.resumeAcceptedDelivery(accepted, {
            handle: {
              runId: requestDeliveryId,
              requestId,
              sessionId,
              sequence: 2,
            },
            state: "active",
            createdAt: 1,
            updatedAt: 2,
            checkpoint: {
              version: 1,
              messages: await persistMessages(checkpointMessages),
              anthropicThinkingRepaired: !compacted,
              loadedCatalogIds: [],
              retainedRequestDeliveries: [],
            },
          }),
        );
        runner.activate();
      } else if (nonDurable) {
        await publishRunnerRequest({
          bus,
          requestId,
          requestDeliveryId,
          sessionId,
          requestClient,
          text: "next",
          messages,
          raw,
        });
      } else {
        transcriptResultValue(
          await runner.resumeAcceptedDelivery(
            acceptedRunnerDelivery({
              requestId,
              requestDeliveryId,
              sessionId,
              requestClient,
              queue: "prompt",
              raw,
              messages: storedMessages,
            }),
          ),
        );
        runner.activate();
      }
      expect({
        terminal: await lifecycle.terminal,
        calls,
        details: lifecycle.details,
      }).toMatchObject({ terminal: retryFails ? "failed" : "resolved", calls: expectedCalls });
      expect(calls).toBe(expectedCalls);
      const saved = getRequestTranscript(store, { requestId });
      if (postInputThinking) {
        expect(JSON.stringify(saved?.messages)).not.toContain("Heartbeat Context");
        expect(JSON.stringify(saved?.messages)).not.toContain("first answer");
        expect(JSON.stringify(saved?.messages)).toContain("recovered");
        return;
      }
      if (heartbeat) {
        expect(JSON.stringify(prompts[0])).not.toContain("Original heartbeat");
        expect(
          liveAgent!.state.messages.filter(
            (message) => generatedMessageMetadata(message)?.kind === "heartbeat_context",
          ),
        ).toHaveLength(1);
        return;
      }
      expect(saved?.messages[0]).toMatchObject({ role: "user" });
      expect(JSON.stringify(saved?.messages)).toContain("first answer");
      expect(JSON.stringify(saved?.messages)).not.toContain("old-signature");
      expect(JSON.stringify(saved?.messages)).not.toContain("retained.txt");
      if (setupFailure || writeFailure) return;
      if (!resume) expect(JSON.stringify(prompts[0])).toContain("old-signature");
      expect(JSON.stringify(prompts.at(-1))).not.toContain("old-signature");
      expect(JSON.stringify(prompts.at(-1))).toContain("first answer");
      expect(JSON.stringify(prompts.at(-1))).toContain(`sourceRequestId='${requestId}'`);
      expect(JSON.stringify(liveAgent!.state.messages)).not.toContain("old-signature");
      const generated = liveAgent!.state.messages.filter(
        (message) => generatedMessageMetadata(message)?.kind === "heartbeat_context",
      );
      expect(generated).toHaveLength(1);
    } finally {
      await lifecycle.stop();
      await runner.stop();
      await pluginManager.destroy();
      await bus.close();
      store.close();
      transcriptResultValue(await blobStore.close({ deadlineAtMs: Date.now() + 1_000 }));
      await rm(dataDir, { recursive: true, force: true });
    }
  },
);

it("keeps the custom command result in response-only transcripts with heartbeat enabled", async () => {
  const config = parseCoreConfigV2ToUniversal({});
  config.surface.heartbeat.enabled = true;
  const dataDir = await mkdtemp(path.join(tmpdir(), "heartbeat-command-"));
  const commandDir = path.join(dataDir, "cmds", "fixture");
  await mkdir(commandDir, { recursive: true });
  await writeFile(
    path.join(commandDir, "def.json"),
    JSON.stringify({ name: "fixture", description: "test command" }),
  );
  await writeFile(
    path.join(commandDir, "index.ts"),
    "export async function execute() { return { type: 'text', value: 'command result' }; }",
  );
  const customCommands = new CustomCommandManager(dataDir);
  const initialized = await customCommands.init();
  if (initialized.status === "error") throw initialized.error;
  const pluginManager = corePrimaryTestPluginManager();
  const bus = createLilacBus(createInMemoryRawBus());
  const store = new SqliteTranscriptStore(
    migratedTranscriptDb(path.join(dataDir, "transcripts.db")),
  );
  const runner = await startBusAgentRunner({
    bus,
    config,
    pluginManager,
    customCommands,
    transcriptStore: store,
    subscriptionId: "heartbeat-command",
    reportFatalPanic: () => undefined,
    issueControlCapability: () => ({ capability: "test", principal: null }),
    createAgent: (options) =>
      new AiSdkPiAgent({
        ...options,
        model: new MockLanguageModelV4({
          modelId: "test",
          doStream: async () => level1TextStep("answer"),
        }),
      }),
  });
  const requestId = "discord:heartbeat-command:input";
  const lifecycle = await observeRequestLifecycle(bus, requestId);
  try {
    await publishRunnerRequest({
      bus,
      requestId,
      sessionId: "heartbeat-command",
      requestClient: "discord",
      text: "/lilac:fixture",
      raw: { customCommand: { name: "fixture", args: [], text: "/lilac:fixture", source: "text" } },
    });
    expect(await lifecycle.terminal).toBe("resolved");
    const saved = getRequestTranscript(store, { requestId });
    expect(JSON.stringify(saved?.messages)).toContain("command result");
    expect(JSON.stringify(saved?.messages)).not.toContain("heartbeat_context");
  } finally {
    await lifecycle.stop();
    await runner.stop();
    await pluginManager.destroy();
    await bus.close();
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
