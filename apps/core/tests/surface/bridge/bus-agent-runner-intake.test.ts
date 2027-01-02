import { migratedWorkflowDb } from "../../../../../packages/workflow/tests/helpers/migrated-workflow-db";
import {
  createNativeOutputPublisher,
  NativeOutputPublishFailed,
} from "@stanley2058/lilac-surface-native/output";
import {
  DurableWorkflowSqliteDriverFailure,
  DurableWorkflowStore,
} from "@stanley2058/lilac-workflow/durable-workflow-store";
import { WorkflowLiveParentBridge } from "@stanley2058/lilac-workflow/workflow-live-parent-bridge";
import { WorkflowSubagentDispatcher } from "@stanley2058/lilac-workflow/workflow-subagent-dispatcher";
import {
  captureWorkflowIdleCancellationPublication,
  WorkflowEngine,
} from "@stanley2058/lilac-workflow/workflow-engine";
import { createTestAnswers } from "../../../../../packages/request-delivery/tests/helpers/answer-store";
import { AnswerStoreFailed } from "@stanley2058/lilac-request-delivery/answer-store";
import { createTargetFixture } from "../../tools/agent-target-fixture";
import { subagentTools } from "../../../src/tools/subagent";
import { describe, expect, it, jest, spyOn } from "bun:test";
import path from "node:path";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  createLilacBus,
  repeatPublications,
  EventDeliveryTransportFailed,
  EventPublishTransportFailed,
  type EventDeliveryDoneError,
  lilacEventTypes,
  outReqTopic,
  type NativeOutputEvent,
} from "@stanley2058/lilac-event-bus";
import { CorruptPersistedFields, parseCoreConfigV2ToUniversal } from "@stanley2058/lilac-utils";
import { APICallError, jsonSchema, tool, type ModelMessage, type ToolSet } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { Result, type Result as ResultType } from "better-result";
import {
  RequestDeliveryCodecFailure,
  RequestDeliverySqliteFailure,
  coreAcceptedRequestWorkSchema,
  type CoreAcceptedRequestWork,
} from "@stanley2058/lilac-request-delivery";
import { AiSdkPiAgent } from "@stanley2058/lilac-agent";
import { createToolResultArtifactStore } from "@stanley2058/lilac-tool-results/core-artifact-store";
import type { CoreToolPluginManager } from "../../../src/plugins";
import type { ResourceAccess } from "@stanley2058/lilac-transcript/resource/service";
import { createRequestMessageCache } from "../../../src/tool-server/request-message-cache";
import {
  startResultForTest,
  testDeliveriesRemainOpenOnPolicyStop,
} from "../../../../../packages/event-bus/tests/helpers/result-raw-bus";
import type { BusAgentRunnerRequestDelivery } from "../../../src/surface/bridge/bus-agent-runner";
import { nativeFailure } from "@stanley2058/lilac-native-store/errors";
import type { NativeRunnerLifecycle } from "@stanley2058/lilac-surface-native/runner-port";
import {
  acceptedRunnerDelivery,
  fictionalModelConfig,
  nativeRaw,
  originCapability,
  originRaw,
  scriptedModelConfig,
  startScriptedRunner,
  temporaryTranscriptStore,
  throwPanic,
  FICTIONAL_OPENAI_MODELS,
  TEST_BLOB_STORE,
  startBusAgentRunner,
  level1TestToolset,
  level1TextStep,
  level1ToolCallStep,
  level1ZeroUsage,
  createInMemoryRawBus,
  observeRequestLifecycle,
  corePrimaryTestPluginManager,
} from "./bus-agent-runner-test-support";
import { useTestBlobStore } from "./bus-agent-runner-test-support";
import { waitFor } from "../../../../../packages/workflow/tests/helpers/workflow-wait";

useTestBlobStore();

type ModelPrompt = MockLanguageModelV4["doStreamCalls"][number]["prompt"];

describe("startBusAgentRunner production path", () => {
  it.each([
    ["restricted", "deferred"],
    ["full", "sync"],
  ] as const)(
    "delegates heartbeat work with inherited %s authority in %s mode",
    async (profile, mode) => {
      const root = await mkdtemp(path.join(tmpdir(), "heartbeat-delegation-"));
      const config = parseCoreConfigV2ToUniversal({});
      config.models.main = { model: "openai/heartbeat-test" };
      config.models.capability = FICTIONAL_OPENAI_MODELS;
      const bus = createLilacBus(createInMemoryRawBus());
      const store = new DurableWorkflowStore(migratedWorkflowDb(path.join(root, "workflow.db")));
      const bridge = new WorkflowLiveParentBridge({
        bus,
        blobStore: TEST_BLOB_STORE,
        store,
        subscriptionId: "heartbeat-parent",
        unfinishedRequestIds: () => Result.ok([]),
      });
      await bridge.start();
      const dispatcher = WorkflowSubagentDispatcher.create({
        store,
        blobStore: TEST_BLOB_STORE,
        dataDir: root,
      });
      const issuedProfiles: string[] = [];
      let currentContext: Parameters<
        CoreToolPluginManager["buildLevel1ToolsetResult"]
      >[0]["requestContext"];
      const pluginManager = corePrimaryTestPluginManager((context) => {
        currentContext = context;
      });
      let delegated = false;
      let resumed = false;
      const runner = await startBusAgentRunner({
        bus,
        config,
        pluginManager,
        cwd: root,
        subscriptionId: "heartbeat-delegation",
        reportFatalPanic: throwPanic,
        durableWorkflowStore: store,
        workflowLiveParentBridge: bridge,
        workflowSubagentDispatcher: dispatcher,
        issueHeartbeatCapability: ({ profile }) => {
          issuedProfiles.push(profile);
          return `heartbeat-${profile}`;
        },
        issueControlCapability: () => {
          throw new Error("Heartbeat child requested primary authority");
        },
        createAgent: (options) => {
          const context = currentContext!;
          return new AiSdkPiAgent({
            ...options,
            model: new MockLanguageModelV4({
              modelId: "heartbeat-test",
              doStream: async ({ prompt }) => {
                expect(context.requestInitiator).toBeUndefined();
                if (context.sessionId !== "__heartbeat__") {
                  expect(context.metadata?.controlCapability).toBe(`heartbeat-${profile}`);
                  return level1TextStep("child research complete");
                }
                if (delegated) {
                  expect(JSON.stringify(prompt)).toContain("child research complete");
                  resumed = true;
                  return level1TextStep("HEARTBEAT_OK");
                }
                delegated = true;
                const onDelegate = context.metadata?.onSubagentDelegate as NonNullable<
                  Parameters<typeof subagentTools>[0]["onDelegate"]
                >;
                expect(onDelegate).toBeFunction();
                const tool = subagentTools({
                  idleTimeoutMs: 10_000,
                  maxDepth: 2,
                  runProfile: "primary",
                  config,
                  onDelegate,
                }).subagent_delegate;
                const result = await tool.execute!(
                  { task: "Research the watch", permissions: profile, mode },
                  {
                    toolCallId: "heartbeat-delegate",
                    messages: [],
                    context,
                  },
                );
                if (mode === "sync") {
                  expect(result).toMatchObject({
                    status: "resolved",
                    finalText: "child research complete",
                  });
                  resumed = true;
                  return level1TextStep("HEARTBEAT_OK");
                }
                return level1TextStep("NO_REPLY");
              },
            }),
          });
        },
      });
      const engine = new WorkflowEngine({
        bus,
        blobStore: TEST_BLOB_STORE,
        store,
        dataDir: root,
        subscriptionId: "heartbeat-engine",
        pollMs: 5,
        validateAgentSelection: () => ({
          model: "openai/heartbeat-test",
          reasoning: null,
          request: {
            spec: "openai/heartbeat-test",
            provider: "openai",
            modelId: "heartbeat-test",
            reasoningDisplay: "simple",
          },
        }),
      });
      await engine.start();
      const lifecycle = await observeRequestLifecycle(bus, "heartbeat:delegation-test");
      try {
        await bus.publish(
          lilacEventTypes.CmdRequestMessage,
          {
            requestDeliveryId: crypto.randomUUID(),
            queue: "prompt",
            runPolicy: "idle_only_global",
            origin: { kind: "heartbeat", reason: "interval" },
            messages: [{ role: "user", content: "Check the watch" }],
          },
          {
            headers: {
              request_id: "heartbeat:delegation-test",
              session_id: "__heartbeat__",
              request_client: "unknown",
            },
          },
        );
        expect(await lifecycle.terminal, JSON.stringify(lifecycle.details)).toBe("resolved");
        expect(resumed).toBe(true);
        expect(issuedProfiles).toEqual(["primary", profile]);
      } finally {
        await lifecycle.stop();
        await runner.stop();
        await engine.stop();
        await bridge.stop();
        await pluginManager.destroy();
        await bus.close();
        store.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(["discord", "github"] as const)(
    "normalizes native links in %s model input",
    async (requestClient) => {
      const config = fictionalModelConfig("openai/reference-input");
      config.surface.native.publicUrl = "https://chat.example/";
      let modelInput = "";
      await using harness = await startScriptedRunner({
        config,
        doStream: async ({ prompt }) => {
          modelInput = JSON.stringify(prompt);
          return level1TextStep("reference received");
        },
      });
      const requestId = `${requestClient}:reference-session:reference-message`;
      const lifecycle = await harness.observe(requestId);
      await harness.publish({
        requestId,
        sessionId: "reference-session",
        requestClient,
        text: "Read https://chat.example/?ref=native%3Atarget&message=anchor",
      });
      expect(await lifecycle.terminal, JSON.stringify(lifecycle.details)).toBe("resolved");
      expect(modelInput).toContain("Conversation references (coordinates only");
      expect(modelInput).toContain("native:target");
      expect(modelInput).toContain('\\"client\\":\\"native\\"');
      expect(modelInput).toContain('\\"messageId\\":\\"anchor\\"');
    },
  );

  it("counts each summary request and each piece of a summary as activity", async () => {
    const config = scriptedModelConfig();
    config.agent.idleTimeoutMs = 1_000;
    config.agent.retry = { enabled: false, maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 };
    config.models.capability.overrides!["openrouter/openai/gpt-4o"]!.limit = {
      context: 20_000,
      output: 1_000,
    };
    let summaries = 0;
    jest.useFakeTimers();
    try {
      await using harness = await startScriptedRunner({
        config,
        doStream: async ({ prompt }) => {
          if (!JSON.stringify(prompt).includes("anchored")) {
            jest.useRealTimers();
            return level1TextStep("done");
          }
          summaries += 1;
          // Together they take three times the idle limit, and streams read a few of them ahead.
          const deltas = Array.from({ length: 30 }, () => "progress ");
          return {
            stream: new ReadableStream({
              start: (controller) => controller.enqueue({ type: "text-start", id: "text" }),
              pull(controller) {
                jest.advanceTimersByTime(100);
                const delta = deltas.shift();
                if (delta !== undefined) {
                  controller.enqueue({ type: "text-delta", id: "text", delta });
                  return;
                }
                controller.enqueue({ type: "text-end", id: "text" });
                controller.enqueue({
                  type: "finish",
                  finishReason: { unified: "stop", raw: "stop" },
                  usage: level1ZeroUsage(),
                });
                controller.close();
              },
            }),
          };
        },
      });
      const requestId = "github:slow-summary";
      const lifecycle = await harness.observe(requestId);
      await harness.publish({
        requestId,
        sessionId: "slow-summary",
        text: "",
        messages: Array.from({ length: 4 }, (_, index) => [
          { role: "user", content: `question ${index} ${"word ".repeat(9_000)}` },
          { role: "assistant", content: `answer ${index}` },
        ])
          .flat()
          .concat({ role: "user", content: "the last question" }),
      });
      expect(await lifecycle.terminal, JSON.stringify(lifecycle.details)).toBe("resolved");
      expect(summaries).toBeGreaterThan(1);
    } finally {
      jest.useRealTimers();
    }
  });

  describe("a request that is too large", () => {
    const png = (seed: number) =>
      new Uint8Array([
        137,
        80,
        78,
        71,
        13,
        10,
        26,
        10,
        ...Array.from({ length: 3_000 }, () => seed),
      ]);
    const uriOf = (seed: number) => `resource://r1_${String(seed).padStart(32, "0")}` as const;
    const picture = (seed: number) => ({
      type: "resource" as const,
      uri: uriOf(seed),
      mediaType: "image/png",
    });
    const resourceAccess: Pick<ResourceAccess, "describe" | "open"> = {
      describe: (uri) => Result.ok({ uri, detectedMediaType: "image/png" }),
      open: async (uri) => {
        const image = png(Number(uri.slice(-1)));
        const blob = {
          version: 1 as const,
          objectId: `b1_${uri.slice(-32)}` as const,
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
    /** Each image is named by the byte that fills it. */
    const imagesIn = (prompt: ModelPrompt) =>
      prompt.flatMap((message) =>
        message.role === "user"
          ? message.content.flatMap((part) =>
              part.type === "file" && part.data.type === "data"
                ? [Buffer.from(part.data.data as string, "base64").at(-1)!]
                : [],
            )
          : [],
      );

    async function runWithImages(input: {
      messages: unknown[];
      statusCode: number;
      message: string;
      acceptedImages: number;
    }) {
      const requests: { images: number[]; text: string }[] = [];
      let summaries = 0;
      await using harness = await startScriptedRunner({
        config: scriptedModelConfig(),
        resourceAccess,
        doStream: async ({ prompt }) => {
          const text = JSON.stringify(prompt);
          if (text.includes("anchored")) {
            summaries += 1;
            return level1TextStep("summary");
          }
          const images = imagesIn(prompt);
          requests.push({ images, text });
          if (images.length <= input.acceptedImages) return level1TextStep("done");
          throw new APICallError({
            message: input.message,
            url: "https://provider.test",
            requestBodyValues: {},
            statusCode: input.statusCode,
            isRetryable: false,
          });
        },
      });
      const requestId = "github:too-large";
      const lifecycle = await harness.observe(requestId);
      await harness.publish({
        requestId,
        sessionId: "too-large",
        text: "",
        messages: input.messages as ModelMessage[],
      });
      expect(await lifecycle.terminal, JSON.stringify(lifecycle.details)).toBe("resolved");
      return { requests, summaries, images: requests.map((request) => request.images) };
    }

    it("leaves out the oldest attachments after a 413", async () => {
      const { images, summaries, requests } = await runWithImages({
        messages: [{ role: "user", content: [1, 2, 3, 4].map(picture) }],
        statusCode: 413,
        message: "Request Entity Too Large",
        acceptedImages: 1,
      });

      expect(images).toEqual([[1, 2, 3, 4], [3, 4], [4]]);
      expect(summaries).toBe(0);
      expect(requests[2]?.text.split('code=\\"provider_rejected\\"')).toHaveLength(4);
      expect(requests[2]?.text).toContain("Provider error: Request Entity Too Large");
    });

    it.each([
      ["after a compaction that did not help", 1],
      ["when there is nothing to compact", 0],
    ])("leaves out an attachment %s", async (_name, answeredTurns) => {
      const { images, summaries } = await runWithImages({
        messages: [
          ...Array.from({ length: answeredTurns }, () => [
            { role: "user", content: "first question" },
            { role: "assistant", content: "first answer" },
          ]).flat(),
          { role: "user", content: [{ type: "text", text: "look" }, picture(1)] },
        ],
        statusCode: 400,
        message: "This model's maximum context length is 100000 tokens.",
        acceptedImages: 0,
      });

      expect(images).toEqual([...Array.from({ length: answeredTurns + 1 }, () => [1]), []]);
      expect(summaries).toBe(answeredTurns);
    });
  });

  it("carries one projected origin through capability issuance and Level 1 context", async () => {
    const requestMessageCache = createRequestMessageCache();
    let level1RequestContext:
      | Parameters<CoreToolPluginManager["buildLevel1ToolsetResult"]>[0]["requestContext"]
      | undefined;
    const pluginManager = corePrimaryTestPluginManager((requestContext) => {
      level1RequestContext = requestContext;
    });
    let issuedOrigin: Parameters<
      NonNullable<Parameters<typeof startBusAgentRunner>[0]["issueControlCapability"]>
    >[0]["authenticatedOrigin"];
    await using harness = await startScriptedRunner({
      config: fictionalModelConfig("openai/identity-propagation"),
      pluginManager,
      requestMessageCache,
      resolveDiscordSessionContext: () => ({
        parentChannelId: null,
        guildId: null,
      }),
      issueControlCapability: (input) => {
        issuedOrigin = input.authenticatedOrigin;
        return originCapability(input);
      },
      doStream: async () => level1TextStep("identity propagated"),
    });
    const { runner } = harness;
    const requestId = "discord:identity-session:identity-message";
    const lifecycle = await harness.observe(requestId);
    await harness.publish({
      requestId,
      sessionId: "identity-session",
      requestClient: "discord",
      text: "propagate identity",
      raw: originRaw("discord", "identity-user", "identity-session", "identity-message"),
    });
    await expect(lifecycle.terminal).resolves.toBe("resolved");
    expect(issuedOrigin).toEqual({
      platform: "discord",
      userId: "identity-user",
      sessionRef: { platform: "discord", channelId: "identity-session" },
      messageRef: {
        platform: "discord",
        channelId: "identity-session",
        messageId: "identity-message",
      },
    });
    expect(level1RequestContext).toMatchObject({
      requestId,
      sessionId: "identity-session",
      requestClient: "discord",
      requestInitiator: { platform: "discord", userId: "identity-user" },
      requestInitiatorSessionId: "identity-session",
      currentTurnUserId: "identity-user",
    });
    await runner.waitForIdle();
    expect(requestMessageCache.getOrigin(requestId)).toBeUndefined();
  });

  const runRejectedMediaScenario = async (input: {
    readonly name: string;
    readonly rejects: (prompt: string) => boolean;
  }) => {
    const config = parseCoreConfigV2ToUniversal({});
    config.models.main = { model: "openai/rejects-pdf" };
    config.models.capability = {
      ...FICTIONAL_OPENAI_MODELS,
      overrides: {
        "openai/rejects-pdf": {
          attachment: true,
          limit: { context: 128_000, output: 16_384 },
          modalities: { input: ["text", "image", "pdf"], output: ["text"] },
        },
      },
    };
    config.agent.retry = { enabled: false, maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 };
    const pluginManager = corePrimaryTestPluginManager(() => undefined);
    const prompts: string[] = [];
    let activeAgent: AiSdkPiAgent<ToolSet> | undefined;
    await using harness = await startScriptedRunner({
      config,
      pluginManager,
      createAgent: (options) => {
        activeAgent = new AiSdkPiAgent({
          ...options,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "earlier upload" },
                {
                  type: "file",
                  mediaType: "application/pdf",
                  filename: "accepted.pdf",
                  data: { type: "data", data: "JVBERi0xLjQ=" },
                },
              ],
            },
            { role: "assistant", content: "noted" },
            {
              role: "user",
              content: [
                { type: "text", text: "new upload" },
                {
                  type: "file",
                  mediaType: "application/pdf",
                  filename: "bulletin.pdf",
                  data: { type: "data", data: "JVBERi0xLjc=" },
                },
              ],
            },
            ...(options.messages ?? []),
          ],
          model: new MockLanguageModelV4({
            modelId: "rejects-pdf",
            doStream: async (call) => {
              const prompt = JSON.stringify(call.prompt);
              prompts.push(prompt);
              if (input.rejects(prompt))
                throw new APICallError({
                  message: "This file format is not supported for this request.",
                  url: "https://api.openai.com/v1/responses",
                  requestBodyValues: {},
                  statusCode: 400,
                  isRetryable: false,
                });
              return level1TextStep("read without the pdf");
            },
          }),
        });
        return activeAgent;
      },
    });
    const { runner } = harness;
    const requestId = `discord:${input.name}:message`;
    const lifecycle = await harness.observe(requestId);
    await harness.publish({
      requestId,
      sessionId: input.name,
      requestClient: "discord",
      text: "summarize the bulletin",
    });
    const terminal = await lifecycle.terminal;
    await runner.waitForIdle();
    return { terminal, prompts, canonical: JSON.stringify(activeAgent?.state.messages) };
  };

  it("retries without the latest-turn attachments a provider rejects", async () => {
    const result = await runRejectedMediaScenario({
      name: "rejected-input-media",
      rejects: (prompt) => prompt.includes("JVBERi0xLjc="),
    });
    expect(result.terminal).toBe("resolved");
    expect(result.prompts).toHaveLength(2);
    expect(result.prompts[1]).toContain(
      'attachment_omitted filename=\\"bulletin.pdf\\" mime=\\"application/pdf\\" code=\\"provider_rejected\\"',
    );
    expect(result.prompts[1]).toContain("This file format is not supported for this request.");
    expect(result.prompts[1]).toContain("JVBERi0xLjQ=");
    expect(result.canonical).toContain("JVBERi0xLjc=");
    expect(result.canonical).not.toContain("attachment_omitted");
  });

  it("retries a replayed earlier attachment the provider rejects", async () => {
    const result = await runRejectedMediaScenario({
      name: "rejected-replayed-media",
      rejects: (prompt) => prompt.includes("JVBERi0xLjQ="),
    });
    expect(result.terminal).toBe("resolved");
    expect(result.prompts).toHaveLength(3);
    expect(result.prompts[2]).toContain('attachment_omitted filename=\\"accepted.pdf\\"');
    expect(result.canonical).toContain("JVBERi0xLjQ=");
  });

  it("fails once every attachment is omitted and the provider still rejects", async () => {
    const result = await runRejectedMediaScenario({
      name: "rejected-input-unrelated",
      rejects: () => true,
    });
    expect(result.terminal).toBe("failed");
    expect(result.prompts).toHaveLength(3);
    expect(result.prompts[2]).not.toContain('"type":"file"');
  });

  it.each(["followUp", "steer"] as const)(
    "keeps the initiator and updates tool context for different-user %s",
    async (queue) => {
      const requestMessageCache = createRequestMessageCache();
      const firstCallStarted = Promise.withResolvers<void>();
      const releaseFirstCall = Promise.withResolvers<void>();
      const inputApplied = Promise.withResolvers<void>();
      const toolContexts: unknown[] = [];
      let level1RequestContext:
        | Parameters<CoreToolPluginManager["buildLevel1ToolsetResult"]>[0]["requestContext"]
        | undefined;
      const toolset = level1TestToolset();
      toolset.tools.builtin = tool({
        inputSchema: jsonSchema<Record<string, never>>({
          type: "object",
          properties: {},
          additionalProperties: false,
        }),
        execute: (_input, options) => {
          toolContexts.push(options.context);
          const metadata = (
            options.context as {
              readonly metadata?: {
                readonly onActivity?: (source: "tool" | "subagent") => void;
              };
            }
          ).metadata;
          metadata?.onActivity?.("tool");
          return "ok";
        },
      });
      const pluginManager = corePrimaryTestPluginManager((requestContext) => {
        level1RequestContext = requestContext;
      }, toolset);
      let modelCalls = 0;
      await using harness = await startScriptedRunner({
        config: fictionalModelConfig("openai/current-turn-user"),
        pluginManager,
        requestMessageCache,
        resolveDiscordSessionContext: () => ({
          parentChannelId: null,
          guildId: null,
        }),
        issueControlCapability: originCapability,
        createAgent: (options) => {
          const agent = new AiSdkPiAgent({
            ...options,
            model: new MockLanguageModelV4({
              modelId: "current-turn-user",
              doStream: async () => {
                modelCalls += 1;
                if (modelCalls === 1) {
                  firstCallStarted.resolve(undefined);
                  await releaseFirstCall.promise;
                  return level1TextStep("first response");
                }
                return modelCalls === 2
                  ? level1ToolCallStep([{ toolCallId: "current-turn", toolName: "builtin" }])
                  : level1TextStep("done");
              },
            }),
          });
          const enqueue = agent[queue].bind(agent);
          spyOn(agent, queue).mockImplementation((message) => {
            const id = enqueue(message);
            inputApplied.resolve(undefined);
            return id;
          });
          return agent;
        },
      });
      const requestId = "discord:turn-session:first-message";
      const lifecycle = await harness.observe(requestId);
      try {
        await harness.publish({
          requestId,
          sessionId: "turn-session",
          requestClient: "discord",
          text: "first",
          raw: originRaw("discord", "user-a", "turn-session", "first-message"),
        });
        await firstCallStarted.promise;
        await harness.publish({
          requestId,
          sessionId: "turn-session",
          requestClient: "discord",
          queue,
          text: "second",
          raw: originRaw("discord", "user-b", "turn-session", "second-message"),
        });
        expect(requestMessageCache.getOrigin(requestId)?.authenticatedOrigin?.userId).toBe(
          "user-a",
        );
        await inputApplied.promise;
        releaseFirstCall.resolve(undefined);

        await expect(lifecycle.terminal).resolves.toBe("resolved");
        expect(level1RequestContext).toMatchObject({
          requestInitiator: { platform: "discord", userId: "user-a" },
          requestInitiatorSessionId: "turn-session",
          currentTurnUserId: "user-b",
          currentTurnMessageRef: {
            platform: "discord",
            channelId: "turn-session",
            messageId: "second-message",
          },
        });
        expect(toolContexts).toEqual([
          expect.objectContaining({
            requestInitiator: { platform: "discord", userId: "user-a" },
            requestInitiatorSessionId: "turn-session",
            currentTurnUserId: "user-b",
            currentTurnMessageRef: {
              platform: "discord",
              channelId: "turn-session",
              messageId: "second-message",
            },
            metadata: expect.objectContaining({
              onActivity: expect.any(Function),
            }),
          }),
        ]);
      } finally {
        releaseFirstCall.resolve(undefined);
      }
    },
  );

  it("admits the work subscription while paused and releases retained delivery synchronously", async () => {
    const requestMessageCache = createRequestMessageCache();
    let modelCalls = 0;
    await using harness = await startScriptedRunner({
      config: fictionalModelConfig("openai/paused-admission"),
      requestMessageCache,
      startPaused: true,
      doStream: async () => {
        modelCalls += 1;
        return level1TextStep("released");
      },
    });
    const { runner } = harness;
    const requestId = "github:paused-admission:request";
    const publication = harness.publish({
      requestId,
      sessionId: "paused-admission",
      text: "retained",
    });
    await Promise.resolve();
    expect(modelCalls).toBe(0);
    expect(requestMessageCache.get(requestId)).toBeUndefined();

    expect(runner.activate()).toBeUndefined();
    await publication;
    await runner.waitForIdle();
    expect(modelCalls).toBe(1);
  });

  it("releases paused delivery before stopping a host that waits for active callbacks", async () => {
    const deliveryStarted = Promise.withResolvers<void>();
    const rawBus = createInMemoryRawBus({
      waitForActiveHandlersOnStop: true,
      onWorkDeliveryStarted: () => deliveryStarted.resolve(undefined),
    });
    const bus = createLilacBus(rawBus);
    const requestMessageCache = createRequestMessageCache();
    let modelCalls = 0;
    await using harness = await startScriptedRunner({
      bus,
      config: fictionalModelConfig("openai/paused-stop"),
      requestMessageCache,
      startPaused: true,
      createAgent: (agentOptions) =>
        new AiSdkPiAgent({
          ...agentOptions,
          model: new MockLanguageModelV4({
            modelId: "paused-stop",
            doStream: async () => {
              modelCalls += 1;
              return level1TextStep("must not run");
            },
          }),
        }),
    });
    const { runner } = harness;
    const requestId = "github:paused-stop:request";
    const publication = harness.publish({
      requestId,
      sessionId: "paused-stop",
      text: "retained until shutdown",
    });
    await deliveryStarted.promise;

    await runner.stop();
    await publication;

    expect(modelCalls).toBe(0);
    expect(requestMessageCache.get(requestId)).toBeUndefined();
  });

  it("retains identity and cache state across intake redelivery", async () => {
    const rawBus = createInMemoryRawBus();
    testDeliveriesRemainOpenOnPolicyStop.add(rawBus);
    const bus = createLilacBus(rawBus);
    const requestMessageCache = createRequestMessageCache();
    let intakeAttempts = 0;
    await using harness = await startScriptedRunner({
      bus,
      config: fictionalModelConfig("openai/intake-redelivery"),
      requestMessageCache,
      beforeRequestIntake: () => {
        intakeAttempts += 1;
        if (intakeAttempts === 1) throw new Error("transient intake failure");
      },
      doStream: async () => level1TextStep("recovered"),
    });
    const { runner } = harness;
    const requestId = "discord:park-session:park-message";
    await harness.publish({
      requestId,
      sessionId: "park-session",
      requestClient: "discord",
      text: "first attempt",
    });
    expect(requestMessageCache.snapshot(requestId)?.parkedEventIds).toHaveLength(1);
    expect(requestMessageCache.get(requestId)).toHaveLength(1);

    const lifecycle = await harness.observe(requestId);
    await rawBus.redeliverRequest(requestId);
    await expect(lifecycle.terminal).resolves.toBe("resolved");
    await runner.waitForIdle();
    expect(intakeAttempts).toBe(2);
    expect(requestMessageCache.getOrigin(requestId)).toBeUndefined();
  });

  it("rolls back an ordinary queued owner when lifecycle publication fails", async () => {
    const rawBus = createInMemoryRawBus();
    testDeliveriesRemainOpenOnPolicyStop.add(rawBus);
    const bus = createLilacBus(rawBus);
    const requestMessageCache = createRequestMessageCache();
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    let modelCalls = 0;
    await using harness = await startScriptedRunner({
      bus,
      config: fictionalModelConfig("openai/queue-rollback"),
      requestMessageCache,
      resolveDiscordSessionContext: (sessionId) => ({
        parentChannelId: sessionId,
        guildId: null,
      }),
      doStream: async () => {
        modelCalls += 1;
        if (modelCalls === 1) {
          firstStarted.resolve(undefined);
          await releaseFirst.promise;
        } else {
          secondStarted.resolve(undefined);
        }
        return level1TextStep("rollback complete");
      },
    });
    const { runner } = harness;
    const firstRequestId = "discord:rollback-session:first";
    const queuedRequestId = "discord:rollback-session:queued";
    try {
      await harness.publish({
        requestId: firstRequestId,
        sessionId: "rollback-session",
        requestClient: "discord",
        text: "first",
      });
      await firstStarted.promise;
      rawBus.failNextQueuedLifecycle();
      await harness.publish({
        requestId: queuedRequestId,
        sessionId: "rollback-session",
        requestClient: "discord",
        text: "queued",
      });
      expect(requestMessageCache.snapshot(queuedRequestId)).toMatchObject({
        ownerCount: 0,
        parkedEventIds: [expect.any(String)],
      });

      await rawBus.redeliverRequest(queuedRequestId);
      expect(requestMessageCache.snapshot(queuedRequestId)?.ownerCount).toBe(1);
      releaseFirst.resolve(undefined);
      await secondStarted.promise;
      await runner.waitForIdle();
      expect(modelCalls).toBe(2);
    } finally {
      releaseFirst.resolve(undefined);
    }
  });

  it("releases every coalesced buffered-prompt owner", async () => {
    const requestMessageCache = createRequestMessageCache();
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    await using harness = await startScriptedRunner({
      config: fictionalModelConfig("openai/coalesced-owner"),
      requestMessageCache,
      resolveDiscordSessionContext: (sessionId) => ({
        parentChannelId: sessionId,
        guildId: null,
      }),
      doStream: async () => {
        firstStarted.resolve(undefined);
        await releaseFirst.promise;
        return level1TextStep("coalesced complete");
      },
    });
    const activeRequestId = "discord:coalesce-session:active";
    const bufferedRequestIds = [
      "discord:coalesce-session:buffered-1",
      "discord:coalesce-session:buffered-2",
    ];
    try {
      await harness.publish({
        requestId: activeRequestId,
        sessionId: "coalesce-session",
        requestClient: "discord",
        text: "active",
      });
      await firstStarted.promise;
      for (const requestId of bufferedRequestIds) {
        await harness.publish({
          requestId,
          sessionId: "coalesce-session",
          requestClient: "discord",
          text: requestId,
          raw: { bufferedForActiveRequestId: activeRequestId },
        });
        expect(requestMessageCache.snapshot(requestId)?.ownerCount).toBe(1);
      }
      await harness.publish({
        requestId: activeRequestId,
        sessionId: "coalesce-session",
        requestClient: "discord",
        queue: "steer",
        text: "absorb buffered",
      });
      for (const requestId of bufferedRequestIds) {
        expect(requestMessageCache.get(requestId)).toBeUndefined();
      }
    } finally {
      releaseFirst.resolve(undefined);
    }
  });

  it("keeps the tool call paired with its result when steering during tool execution", async () => {
    const requestMessageCache = createRequestMessageCache();
    const toolEntered = Promise.withResolvers<void>();
    const releaseTool = Promise.withResolvers<void>();
    const pluginManager = corePrimaryTestPluginManager(
      undefined,
      level1TestToolset({
        builtinExecute: async () => {
          toolEntered.resolve(undefined);
          await releaseTool.promise;
          return "tool complete";
        },
      }),
    );
    const modelPrompts: ModelMessage[][] = [];
    let modelCalls = 0;
    await using harness = await startScriptedRunner({
      config: fictionalModelConfig("openai/steer-during-tool"),
      pluginManager,
      requestMessageCache,
      doStream: async (call) => {
        modelPrompts.push([...call.prompt]);
        modelCalls += 1;
        return modelCalls === 1
          ? level1ToolCallStep([{ toolCallId: "active-tool", toolName: "builtin" }])
          : level1TextStep("steered response");
      },
    });
    const sessionId = "steer-during-tool";
    const requestId = `discord:${sessionId}:input`;
    const lifecycle = await harness.observe(requestId);
    try {
      await harness.publish({
        requestId,
        sessionId,
        requestClient: "discord",
        text: "run the tool",
      });
      await toolEntered.promise;

      await harness.publish({
        requestId,
        sessionId,
        requestClient: "discord",
        queue: "steer",
        text: "use the result carefully",
      });
      releaseTool.resolve(undefined);

      await expect(lifecycle.terminal).resolves.toBe("resolved");
      expect(modelPrompts).toHaveLength(2);
      const secondPrompt = modelPrompts[1] ?? [];
      const toolCallIndex = secondPrompt.findIndex(
        (message) =>
          message.role === "assistant" &&
          Array.isArray(message.content) &&
          message.content.some(
            (part) => part.type === "tool-call" && part.toolCallId === "active-tool",
          ),
      );
      const toolResultIndex = secondPrompt.findIndex(
        (message) =>
          message.role === "tool" &&
          message.content.some(
            (part) => part.type === "tool-result" && part.toolCallId === "active-tool",
          ),
      );
      const steeringIndex = secondPrompt.findIndex(
        (message) =>
          message.role === "user" &&
          JSON.stringify(message.content).includes("use the result carefully"),
      );
      expect(toolCallIndex).toBeGreaterThanOrEqual(0);
      expect(toolResultIndex).toBeGreaterThan(toolCallIndex);
      expect(steeringIndex).toBeGreaterThan(toolResultIndex);
    } finally {
      releaseTool.resolve(undefined);
    }
  });

  it("keeps the large results of one step together, and says which one it could not keep", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "lilac-step-results-"));
    const toolResultArtifacts = createToolResultArtifactStore(directory, TEST_BLOB_STORE);
    expect((await toolResultArtifacts.init()).isOk()).toBe(true);
    const config = fictionalModelConfig("openai/large-results");
    config.tools.output = { ...config.tools.output, maxPreviewBytes: 100 };
    config.tools.output.artifactMaxBytesPerSession = 250;
    const prompts: ModelMessage[][] = [];
    const steps = [["one", "two", "three"], ["four"]];
    await using harness = await startScriptedRunner({
      config,
      toolResultArtifacts,
      pluginManager: corePrimaryTestPluginManager(undefined, {
        ...level1TestToolset({ builtinExecute: () => "x".repeat(110) }),
        genericOutputNormalizerBypassTools: new Set(),
      }),
      doStream: async (call) => {
        const calls = steps[prompts.length];
        prompts.push([...call.prompt]);
        if (!calls) return level1TextStep("done");
        return level1ToolCallStep(calls.map((toolCallId) => ({ toolCallId, toolName: "builtin" })));
      },
    });
    try {
      const sessionId = "large-results";
      const requestId = `discord:${sessionId}:input`;
      const lifecycle = await harness.observe(requestId);
      await harness.publish({ requestId, sessionId, requestClient: "discord", text: "go" });
      await expect(lifecycle.terminal).resolves.toBe("resolved");

      const outputs = new Map(
        prompts
          .at(-1)!
          .flatMap((message) =>
            message.role === "tool"
              ? message.content.flatMap((part) =>
                  part.type === "tool-result"
                    ? [[part.toolCallId, JSON.stringify(part.output)] as const]
                    : [],
                )
              : [],
          ),
      );
      const uriOf = (id: string) => /resource:\/\/\w+/u.exec(outputs.get(id) ?? "")?.[0];
      const isReadable = async (id: string) =>
        (await toolResultArtifacts.read(uriOf(id) ?? "", sessionId)).isOk();
      const [firstStep, secondStep] = steps as [string[], string[]];
      const kept = firstStep.filter((id) => uriOf(id) !== undefined);
      const refused = firstStep.filter((id) => uriOf(id) === undefined);
      expect([kept.length, refused.length]).toEqual([2, 1]);
      expect(outputs.get(refused[0]!)).toContain("The complete output could not be retained.");
      // The tools of a step run together, so either result can be the older one, which goes first.
      expect((await Promise.all(kept.map(isReadable))).toSorted()).toEqual([false, true]);
      expect(await Promise.all(secondStep.map(isReadable))).toEqual([true]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("shows a steer in native output where the agent reads it", async () => {
    const toolEntered = Promise.withResolvers<void>();
    const releaseTool = Promise.withResolvers<void>();
    const pluginManager = corePrimaryTestPluginManager(
      undefined,
      level1TestToolset({
        builtinExecute: async () => {
          toolEntered.resolve(undefined);
          await releaseTool.promise;
          return "tool complete";
        },
      }),
    );
    const payloads: NativeOutputEvent["payload"][] = [];
    let modelCalls = 0;
    await using harness = await startScriptedRunner({
      config: fictionalModelConfig("openai/steer-native-output"),
      pluginManager,
      createNativeOutput: ({ requestId }) =>
        createNativeOutputPublisher({
          requestId,
          threadId: "thread",
          turnId: "turn",
          generation: 0,
          attemptId: "attempt",
          mode: "complete",
          publish: async (event) => {
            payloads.push(event.payload);
            return Result.ok(undefined);
          },
        }),
      doStream: async () => {
        modelCalls += 1;
        return modelCalls === 1
          ? level1ToolCallStep([{ toolCallId: "active-tool", toolName: "builtin" }])
          : level1TextStep("steered response");
      },
    });
    const sessionId = "steer-native-output";
    const requestId = `github:${sessionId}:input`;
    const lifecycle = await harness.observe(requestId);
    try {
      await harness.publish({ requestId, sessionId, text: "run the tool" });
      await toolEntered.promise;
      await harness.publish({
        requestId,
        sessionId,
        queue: "steer",
        text: "use the result carefully",
      });
      releaseTool.resolve(undefined);

      await expect(lifecycle.terminal).resolves.toBe("resolved");
      const order = payloads.flatMap((payload) => {
        if (payload.type === "activity" && payload.state !== "start") return ["tool"];
        if (payload.type === "input" || payload.type === "text") return [payload.text];
        return [];
      });
      expect(order).toEqual(["tool", "use the result carefully", "steered response"]);
    } finally {
      releaseTool.resolve(undefined);
    }
  });

  it("releases queue-drain coalescing owners after terminal completion", async () => {
    const requestMessageCache = createRequestMessageCache();
    const contexts: Array<
      Parameters<CoreToolPluginManager["buildLevel1ToolsetResult"]>[0]["requestContext"]
    > = [];
    const pluginManager = corePrimaryTestPluginManager((context) => contexts.push(context));
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const coalescedStarted = Promise.withResolvers<void>();
    const releaseCoalesced = Promise.withResolvers<void>();
    const prompts: string[] = [];
    let modelCalls = 0;
    await using harness = await startScriptedRunner({
      config: fictionalModelConfig("openai/drain-coalescing"),
      pluginManager,
      requestMessageCache,
      issueControlCapability: originCapability,
      doStream: async (modelInput) => {
        modelCalls += 1;
        prompts.push(JSON.stringify(modelInput.prompt));
        if (modelCalls === 1) {
          firstStarted.resolve(undefined);
          await releaseFirst.promise;
        } else {
          coalescedStarted.resolve(undefined);
          await releaseCoalesced.promise;
        }
        return level1TextStep("complete");
      },
    });
    const { runner } = harness;
    const activeRequestId = "github:drain-coalescing:active";
    const coalescedRequestId = "discord:drain-coalescing:first-message";
    const lifecycle = await harness.observe(coalescedRequestId);
    try {
      await harness.publish({
        requestId: activeRequestId,
        sessionId: "drain-coalescing",
        text: "active",
      });
      await firstStarted.promise;
      await harness.publish({
        requestId: coalescedRequestId,
        sessionId: "drain-coalescing",
        requestClient: "discord",
        text: "coalesced first",
        raw: originRaw("discord", "user-a", "drain-coalescing", "first-message"),
      });
      await harness.publish({
        requestId: coalescedRequestId,
        sessionId: "drain-coalescing",
        requestClient: "discord",
        text: "coalesced second",
        raw: originRaw("discord", "user-b", "drain-coalescing", "second-message"),
      });
      expect(requestMessageCache.snapshot(coalescedRequestId)?.ownerCount).toBe(2);

      releaseFirst.resolve(undefined);
      await coalescedStarted.promise;
      expect(requestMessageCache.snapshot(coalescedRequestId)?.ownerCount).toBe(1);
      expect(prompts[1]).toContain("coalesced first");
      expect(prompts[1]).toContain("coalesced second");
      expect(contexts[1]).toMatchObject({
        requestInitiator: { platform: "discord", userId: "user-a" },
        currentTurnUserId: "user-b",
        currentTurnMessageRef: {
          platform: "discord",
          channelId: "drain-coalescing",
          messageId: "second-message",
        },
      });
      releaseCoalesced.resolve(undefined);
      await expect(lifecycle.terminal).resolves.toBe("resolved");
      await runner.waitForIdle();
      expect(requestMessageCache.get(coalescedRequestId)).toBeUndefined();
    } finally {
      releaseFirst.resolve(undefined);
      releaseCoalesced.resolve(undefined);
    }
  });
});

describe("storage errors at intake", () => {
  const failureText = "I could not process your message. Please send it again.";

  function failingDelivery(failures: (requestDeliveryId: string, attempt: number) => boolean) {
    const attempts = new Map<string, number>();
    const ended = new Set<string>();
    const outcomes: unknown[] = [];
    const streamIds: (string | undefined)[] = [];
    const accepted = new Map<string, Parameters<typeof acceptedRunnerDelivery>[0]>();
    const requestDelivery = {
      replaceAcceptedWork: () => Result.ok(undefined),
      handleDelivery: async (requestDeliveryId: string, streamId?: string) => {
        streamIds.push(streamId);
        const attempt = (attempts.get(requestDeliveryId) ?? 0) + 1;
        attempts.set(requestDeliveryId, attempt);
        const record = accepted.get(requestDeliveryId);
        if (!record || failures(requestDeliveryId, attempt)) {
          return { disposition: "park", error: new Error("database is locked") };
        }
        return { disposition: "accepted", record: acceptedRunnerDelivery(record) };
      },
      terminalize: async (end: { requestDeliveryId: string; outcome: unknown }) => {
        ended.add(end.requestDeliveryId);
        outcomes.push(end.outcome);
        return Result.ok(undefined);
      },
      hasEnded: (requestDeliveryId: string) => Result.ok(ended.has(requestDeliveryId)),
    } as unknown as BusAgentRunnerRequestDelivery;
    return { accepted, attempts, outcomes, requestDelivery, streamIds };
  }

  async function observeOutput(bus: ReturnType<typeof createLilacBus>, requestId: string) {
    const events: unknown[] = [];
    await startResultForTest(
      bus.subscribeTopic(
        outReqTopic(requestId),
        { mode: "tail", offset: { type: "begin" } },
        async (message) => {
          events.push({ type: message.type, data: message.data });
          return Result.ok(undefined);
        },
        () => "dead-letter",
      ),
    );
    return events;
  }

  it("answers a request whose first storage attempt fails", async () => {
    const storage = failingDelivery((_, attempt) => attempt === 1);
    await using harness = await startScriptedRunner({
      requestDelivery: storage.requestDelivery,
      doStream: async () => level1TextStep("answer"),
    });
    const requestId = "github:storage-retry:input";
    const requestDeliveryId = crypto.randomUUID();
    storage.accepted.set(requestDeliveryId, {
      requestDeliveryId,
      requestId,
      sessionId: "storage-retry",
      queue: "prompt",
      messages: [{ role: "user", content: "question" }],
    });
    const lifecycle = await harness.observe(requestId);
    await harness.publish({
      requestId,
      requestDeliveryId,
      sessionId: "storage-retry",
      text: "question",
    });
    await expect(lifecycle.terminal).resolves.toBe("resolved");
    expect(storage.attempts.get(requestDeliveryId)).toBe(2);
    expect(storage.streamIds).toEqual([expect.any(String), storage.streamIds[0]]);
  });

  it("ends a request as failed with a visible text after the last attempt", async () => {
    const requestMessageCache = createRequestMessageCache();
    const storage = failingDelivery(() => true);
    await using harness = await startScriptedRunner({
      requestDelivery: storage.requestDelivery,
      requestMessageCache,
      doStream: async () => level1TextStep("must not run"),
    });
    const requestId = "discord:storage-failed:input";
    const lifecycle = await harness.observe(requestId);
    const output = await observeOutput(harness.bus, requestId);
    const requestDeliveryId = await harness.publish({
      requestId,
      sessionId: "storage-failed",
      requestClient: "discord",
      text: "question",
    });

    expect(storage.attempts.get(requestDeliveryId)).toBe(5);
    expect(lifecycle.states).toEqual(["failed"]);
    expect(lifecycle.details).toEqual([failureText]);
    expect(output).toEqual([
      {
        type: lilacEventTypes.EvtAgentOutputResponseText,
        data: { finalText: `Error: ${failureText}` },
      },
    ]);
    expect(storage.outcomes).toEqual([{ kind: "failed", code: "intake-failed" }]);
    expect(requestMessageCache.snapshot(requestId)).toBeUndefined();
    expect(harness.runner.isSessionBusy("storage-failed")).toBe(false);
  });

  function deadLetteredRecord(requestId: string, sessionId: string) {
    const requestDeliveryId = crypto.randomUUID();
    return {
      state: "prepared" as const,
      requestDeliveryId,
      requestId,
      envelope: {
        headers: { request_id: requestId, session_id: sessionId, request_client: "discord" },
        data: {
          requestDeliveryId,
          queue: "prompt" as const,
          messages: [{ role: "user" as const, content: "question" }],
        },
      },
      inputHandles: [],
      publication: { streamId: "1-0", recordedAt: 1 },
      createdAt: 1,
    };
  }

  it("ends a dead-lettered request as failed with a visible text once resumed runs are active", async () => {
    const storage = failingDelivery(() => true);
    await using harness = await startScriptedRunner({
      requestDelivery: storage.requestDelivery,
      startPaused: true,
      doStream: async () => level1TextStep("must not run"),
    });
    const requestId = "discord:dead-lettered:input";
    const lifecycle = await harness.observe(requestId);
    const output = await observeOutput(harness.bus, requestId);
    const ending = harness.runner.endDeadLetteredRequest(
      deadLetteredRecord(requestId, "dead-lettered"),
      "1-0",
    );
    expect(storage.outcomes).toEqual([]);
    harness.runner.activate();

    expect((await ending).isOk()).toBe(true);
    await expect(lifecycle.terminal).resolves.toBe("failed");
    expect(output).toEqual([
      {
        type: lilacEventTypes.EvtAgentOutputResponseText,
        data: { finalText: `Error: ${failureText}` },
      },
    ]);
    expect(storage.outcomes).toEqual([{ kind: "failed", code: "intake-failed" }]);
  });

  const storedRequest = (headers: Readonly<Record<string, string>>) =>
    JSON.stringify({ json: { headers, data: { queue: "a mode of another version" } } });

  it("shares a single numbered failure between damaged recovery and the last bus attempt", async () => {
    const storage = failingDelivery(() => true);
    const { answers } = createTestAnswers();
    const record = deadLetteredRecord("discord:channel:question", "channel");
    await using harness = await startScriptedRunner({
      answers,
      requestDelivery: storage.requestDelivery,
      doStream: async () => level1TextStep("must not run"),
    });
    const output = await observeOutput(harness.bus, record.requestId);
    const damaged = harness.runner.endDamagedRequest({
      requestDeliveryId: record.requestDeliveryId,
      requestId: record.requestId,
      storedJson: "{",
      error: new RequestDeliveryCodecFailure({ message: "Synthetic damage" }),
    });
    const last = harness.runner.endDeadLetteredRequest(record, "1-0");
    for (const result of await Promise.all([damaged, last])) result.unwrap();
    expect(answers.get(record.requestId).unwrap()?.run).toBe(1);
    expect(output).toEqual([
      {
        type: lilacEventTypes.EvtAgentOutputResponseText,
        data: { run: 1, finalText: `Error: ${failureText}` },
      },
    ]);
    expect(storage.outcomes).toEqual([{ kind: "failed", code: "record-damaged" }]);
  });

  it("stores the failure's number before publishing even if the first write fails", async () => {
    const storage = failingDelivery(() => true);
    const { answers } = createTestAnswers();
    const record = deadLetteredRecord("discord:channel:question", "channel");
    await using harness = await startScriptedRunner({
      answers,
      requestDelivery: storage.requestDelivery,
      retryClock: { now: () => 0, sleep: async () => undefined },
      doStream: async () => level1TextStep("must not run"),
    });
    const output = await observeOutput(harness.bus, record.requestId);
    spyOn(answers, "beginRun").mockReturnValueOnce(
      Result.err(new AnswerStoreFailed({ code: "SQLITE_FULL", message: "database is full" })),
    );
    (await harness.runner.endDeadLetteredRequest(record, "1-0")).unwrap();
    expect(output).toEqual([
      {
        type: lilacEventTypes.EvtAgentOutputResponseText,
        data: { run: 1, finalText: `Error: ${failureText}` },
      },
    ]);
  });

  it("leaves intake uncommitted during shutdown and retains its notice number on redelivery", async () => {
    const storage = failingDelivery(() => true);
    const { answers } = createTestAnswers();
    const record = deadLetteredRecord("discord:channel:question", "channel");
    const retry = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const params = {
      answers,
      requestDelivery: storage.requestDelivery,
      doStream: async () => level1TextStep("must not run"),
    };
    await using harness = await startScriptedRunner({
      ...params,
      retryClock: {
        now: () => 0,
        sleep: async () => {
          retry.resolve();
          await release.promise;
        },
      },
    });
    spyOn(storage.requestDelivery, "terminalize").mockResolvedValueOnce(
      Result.err(
        new RequestDeliverySqliteFailure({ code: "SQLITE_FULL", message: "database is full" }),
      ),
    );
    const first = harness.runner.endDeadLetteredRequest(record, "1-0");
    await retry.promise;
    const repeated = harness.runner.endDeadLetteredRequest(record, "1-0");
    await harness.runner.stop();
    release.resolve();
    for (const result of await Promise.all([first, repeated])) expect(result.isErr()).toBe(true);
    expect(storage.outcomes).toEqual([]);
    await using restarted = await startScriptedRunner(params);
    (await restarted.runner.endDeadLetteredRequest(record, "1-0")).unwrap();
    expect(answers.get(record.requestId).unwrap()?.run).toBe(1);
    expect(storage.outcomes).toEqual([{ kind: "failed", code: "intake-failed" }]);
  });

  it("keeps a settled failure after a transient answer lookup error", async () => {
    const storage = failingDelivery(() => true);
    const { answers, beginRun } = createTestAnswers();
    const record = deadLetteredRecord("discord:channel:question", "channel");
    const { requestId, requestDeliveryId } = record;
    const { run } = beginRun({ requestId, delivery: requestDeliveryId });
    answers.settle({ requestId, run }).unwrap();
    await using harness = await startScriptedRunner({
      answers,
      requestDelivery: storage.requestDelivery,
      retryClock: { now: () => 0, sleep: async () => undefined },
      doStream: async () => level1TextStep("must not run"),
    });
    const output = await observeOutput(harness.bus, requestId);
    spyOn(answers, "get").mockReturnValueOnce(
      Result.err(new AnswerStoreFailed({ code: "SQLITE_BUSY", message: "database is locked" })),
    );
    (await harness.runner.endDeadLetteredRequest(record, "1-0")).unwrap();
    expect(answers.get(requestId).unwrap()).toMatchObject({ run, settledRun: run });
    expect(output).toEqual([]);
    expect(storage.outcomes).toEqual([{ kind: "failed", code: "intake-failed" }]);
  });

  it("retries a failed end lookup before announcing a request that already ended", async () => {
    const storage = failingDelivery(() => true);
    const record = deadLetteredRecord("discord:channel:question", "channel");
    await using harness = await startScriptedRunner({
      requestDelivery: storage.requestDelivery,
      retryClock: { now: () => 0, sleep: async () => undefined },
      doStream: async () => level1TextStep("must not run"),
    });
    const output = await observeOutput(harness.bus, record.requestId);
    spyOn(storage.requestDelivery, "hasEnded")
      .mockReturnValueOnce(
        Result.err(
          new RequestDeliverySqliteFailure({ code: "SQLITE_BUSY", message: "database is locked" }),
        ),
      )
      .mockReturnValue(Result.ok(true));
    (await harness.runner.endDeadLetteredRequest(record, "1-0")).unwrap();
    expect(output).toEqual([]);
    expect(storage.outcomes).toEqual([]);
  });

  it.each([
    {
      name: "its Discord wake record names",
      requestId: "discord:channel:message:wake:scheduled",
      storedJson: storedRequest({
        request_id: "discord:channel:message:wake:scheduled",
        session_id: "channel",
        request_client: "discord",
      }),
      route: { session_id: "channel", request_client: "discord" },
    },
    {
      name: "its record names",
      requestId: "req:damaged",
      storedJson: storedRequest({
        request_id: "req:damaged",
        session_id: "session of the record",
        request_client: "discord",
      }),
      route: { session_id: "session of the record", request_client: "discord" },
    },
    {
      name: "its Discord ID names",
      requestId: "queued:discord:channel:message",
      storedJson: "{",
      route: { session_id: "channel", request_client: "discord" },
    },
    {
      name: "its GitHub ID names",
      requestId: "github:owner/repo#7:12",
      storedJson: null,
      route: { session_id: "owner/repo#7", request_client: "github" },
    },
  ])("ends a damaged request and tells the user whom $name", async (request) => {
    const storage = failingDelivery(() => true);
    const bus = createLilacBus(createInMemoryRawBus());
    await using harness = await startScriptedRunner({
      bus,
      requestDelivery: storage.requestDelivery,
      doStream: async () => level1TextStep("must not run"),
    });
    const { requestId, storedJson } = request;
    const lifecycle = await harness.observe(requestId);
    const output = await observeOutput(bus, requestId);
    const publish = spyOn(bus, "publish");
    const ended = await harness.runner.endDamagedRequest({
      requestDeliveryId: crypto.randomUUID(),
      requestId,
      storedJson,
      error: new RequestDeliveryCodecFailure({ message: "Synthetic damage" }),
    });
    const routes = publish.mock.calls.map(([, , options]) => options?.headers);
    publish.mockRestore();

    expect(ended.isOk()).toBe(true);
    await expect(lifecycle.terminal).resolves.toBe("failed");
    expect(output).toEqual([
      {
        type: lilacEventTypes.EvtAgentOutputResponseText,
        data: { finalText: `Error: ${failureText}` },
      },
    ]);
    expect(routes.length).toBeGreaterThan(0);
    for (const headers of routes)
      expect(headers).toMatchObject({ ...request.route, request_id: requestId });
    expect(storage.outcomes).toEqual([{ kind: "failed", code: "record-damaged" }]);
  });

  it.each([
    {
      name: "replies to its message",
      storedJson: JSON.stringify({
        json: {
          headers: {
            request_id: "discord:channel:question",
            session_id: "channel",
            request_client: "discord",
          },
          data: { raw: originRaw("discord", "user", "channel", "steer") },
        },
      }),
      noticeId: () => "discord:channel:steer",
    },
    {
      name: "replies to none when nothing names its message",
      storedJson: "{",
      noticeId: (requestDeliveryId: string) => `req:${requestDeliveryId}`,
    },
  ])(
    "tells of a damaged steer beside the answer that has its ID, and $name",
    async ({ storedJson, noticeId }) => {
      const { answers, beginRun } = createTestAnswers();
      const requestId = "discord:channel:question";
      beginRun({ requestId, delivery: "answered" });
      const bus = createLilacBus(createInMemoryRawBus());
      await using harness = await startScriptedRunner({
        bus,
        answers,
        requestDelivery: failingDelivery(() => true).requestDelivery,
        doStream: async () => level1TextStep("must not run"),
      });
      const requestDeliveryId = crypto.randomUUID();
      const answer = await observeOutput(bus, requestId);
      const notice = await observeOutput(bus, noticeId(requestDeliveryId));
      const ended = await harness.runner.endDamagedRequest({
        requestDeliveryId,
        requestId,
        storedJson,
        error: new RequestDeliveryCodecFailure({ message: "Synthetic damage" }),
      });

      expect(ended.isOk()).toBe(true);
      expect(notice).toEqual([
        {
          type: lilacEventTypes.EvtAgentOutputResponseText,
          data: { run: 1, finalText: `Error: ${failureText}` },
        },
      ]);
      expect(answer).toEqual([]);
      expect(answers.get(requestId).unwrap()).toMatchObject({
        run: 1,
        requestDeliveryId: "answered",
      });
    },
  );

  it("ends a damaged request that names no user, and lets its web thread go on", async () => {
    const storage = failingDelivery(() => true);
    const rejected: string[] = [];
    await using harness = await startScriptedRunner({
      requestDelivery: storage.requestDelivery,
      nativeExecution: {
        validate: () => Result.ok({ safetyMode: "trusted" as const }),
        settled: async () => Result.ok(undefined),
        rejected: async (requestDeliveryId) => {
          rejected.push(requestDeliveryId);
          return Result.ok(undefined);
        },
      },
      doStream: async () => level1TextStep("must not run"),
    });
    const requestDeliveryId = crypto.randomUUID();
    const ended = await harness.runner.endDamagedRequest({
      requestDeliveryId,
      requestId: "req:damaged",
      storedJson: "{",
      error: new RequestDeliveryCodecFailure({ message: "Synthetic damage" }),
    });
    expect(ended.isOk()).toBe(true);
    expect(storage.outcomes).toEqual([{ kind: "failed", code: "record-damaged" }]);
    expect(rejected).toEqual([requestDeliveryId]);
  });

  it.each([
    { name: "repeats", cause: "Connection is closed.", published: "failed" },
    { name: "gives up", cause: "WRONGTYPE Operation against a key", published: undefined },
  ])("$name the notice of a dead-lettered request on: $cause", async ({ cause, published }) => {
    const storage = failingDelivery(() => true);
    const bus = createLilacBus(createInMemoryRawBus());
    await using harness = await startScriptedRunner({
      bus: repeatPublications(bus, new AbortController().signal),
      requestDelivery: storage.requestDelivery,
      doStream: async () => level1TextStep("must not run"),
    });
    const requestId = "discord:dead-lettered-outage:input";
    const lifecycle = await harness.observe(requestId);
    const publish = spyOn(bus, "publish").mockResolvedValueOnce(
      Result.err(
        new EventPublishTransportFailed({
          cause: new Error(cause),
          eventType: lilacEventTypes.EvtRequestReply,
          message: "Synthetic outage",
        }),
      ),
    );
    const ended = await harness.runner.endDeadLetteredRequest(
      deadLetteredRecord(requestId, "dead-lettered-outage"),
      "1-0",
    );
    publish.mockRestore();
    expect(ended.isOk()).toBe(true);
    if (published) await lifecycle.terminal;
    expect(lifecycle.states.at(-1)).toBe(published);
    expect(storage.outcomes).toEqual([{ kind: "failed", code: "intake-failed" }]);
  });

  it("leaves a dead-lettered request to the next start when Core stops during an outage", async () => {
    const storage = failingDelivery(() => true);
    const publications = new AbortController();
    const raw = createInMemoryRawBus({
      onPublish: () => {
        publications.abort();
        throw new Error("Connection is closed.");
      },
    });
    await using harness = await startScriptedRunner({
      bus: repeatPublications(createLilacBus(raw), publications.signal),
      requestDelivery: storage.requestDelivery,
      doStream: async () => level1TextStep("must not run"),
    });
    const ended = await harness.runner.endDeadLetteredRequest(
      deadLetteredRecord("discord:dead-lettered-stop:input", "dead-lettered-stop"),
      "1-0",
    );
    expect(ended.match({ ok: () => null, err: ({ _tag }) => _tag })).toBe(
      "BusAgentRunnerRecoveryStopped",
    );
    expect(storage.outcomes).toEqual([]);
  });

  it("reports the end of its request subscription as fatal, but not its own stop", async () => {
    const reports: string[] = [];
    const told = Promise.withResolvers<void>();
    const end = Promise.withResolvers<ResultType<void, EventDeliveryDoneError>>();
    const raw = createInMemoryRawBus();
    const subscribe = raw.subscribe.bind(raw);
    raw.subscribe = async (topic, ...rest) => {
      const started = await subscribe(topic, ...rest);
      return started.map((subscription) => ({ ...subscription, done: end.promise }));
    };
    const reportFatalPanic = (panic: Error): void => {
      reports.push(panic.message);
      told.resolve();
    };
    const harness = await startScriptedRunner({ bus: createLilacBus(raw), reportFatalPanic });
    end.resolve(
      Result.err(
        new EventDeliveryTransportFailed({
          cause: new Error("WRONGTYPE Operation against a key"),
          operation: "read",
          message: "Redis delivery read failed",
        }),
      ),
    );
    await told.promise;
    expect(reports).toEqual(["The request subscription of the agent runner has ended"]);
    await harness.close().catch(() => undefined);

    const other = await startScriptedRunner({
      reportFatalPanic: ({ message }) => reports.push(message),
    });
    await other.close();
    expect(reports).toHaveLength(1);
  });

  it("keeps a dead-lettered native request for the next start when its text is not published", async () => {
    const storage = failingDelivery(() => true);
    await using harness = await startScriptedRunner({
      requestDelivery: storage.requestDelivery,
      createNativeOutput: ({ requestId }) =>
        createNativeOutputPublisher({
          requestId,
          threadId: "thread",
          turnId: "turn",
          generation: 0,
          attemptId: "attempt",
          mode: "complete",
          publish: async () =>
            Result.err(new NativeOutputPublishFailed({ message: "Synthetic outage" })),
        }),
      doStream: async () => level1TextStep("must not run"),
    });
    const record = deadLetteredRecord("native:dead-lettered:input", "dead-lettered-native");
    const ended = await harness.runner.endDeadLetteredRequest(
      {
        ...record,
        envelope: {
          ...record.envelope,
          headers: { ...record.envelope.headers, request_client: "native" },
        },
      },
      "1-0",
    );
    expect(ended.isErr()).toBe(true);
    expect(storage.outcomes).toEqual([]);
  });

  it("keeps a dead-lettered request for the next start when Core stops before its runs are active", async () => {
    const storage = failingDelivery(() => true);
    await using harness = await startScriptedRunner({
      requestDelivery: storage.requestDelivery,
      startPaused: true,
      doStream: async () => level1TextStep("must not run"),
    });
    const ending = harness.runner.endDeadLetteredRequest(
      deadLetteredRecord("discord:dead-lettered-stop:input", "dead-lettered-stop"),
      "1-0",
    );
    await harness.runner.stop();
    expect((await ending).isErr()).toBe(true);
    expect(storage.outcomes).toEqual([]);
  });

  function delegatingEngine(
    bus: ReturnType<typeof createLilacBus>,
    store: DurableWorkflowStore,
    root: string,
  ): WorkflowEngine {
    return new WorkflowEngine({
      bus,
      blobStore: TEST_BLOB_STORE,
      store,
      dataDir: root,
      subscriptionId: "delegating-engine",
      pollMs: 5,
      validateAgentSelection: () => ({
        model: "openai/scripted-model",
        reasoning: null,
        request: {
          spec: "openai/scripted-model",
          provider: "openai",
          modelId: "scripted-model",
          reasoningDisplay: "simple",
        },
      }),
    });
  }

  async function delegateToAgent(store: DurableWorkflowStore, root: string): Promise<string> {
    const dispatcher = WorkflowSubagentDispatcher.create({
      store,
      blobStore: TEST_BLOB_STORE,
      dataDir: root,
    });
    const { runId } = await dispatcher.delegate({
      mode: "deferred",
      profile: "full",
      sessionName: "audit",
      stableNamedContinuation: true,
      task: "Audit the login flow",
      idleTimeoutMs: 60_000,
      depth: 1,
      parentRequestId: "discord:channel:delegated",
      parentSessionId: "channel",
      parentToolCallId: "tool:delegate",
      childRequestId: "sub:delegated",
      childSessionId: "sub:channel:named:audit",
      projectRoot: root,
      fallbackSurface: { platform: "discord", userId: "user-1", sessionId: "channel" },
    });
    return runId;
  }

  it("records a workflow receipt when a cancel arrives before the queued agent starts", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "workflow-queued-cancel-"));
    const store = new DurableWorkflowStore(migratedWorkflowDb(path.join(root, "workflow.db")));
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    await using harness = await startScriptedRunner({
      durableWorkflowStore: store,
      doStream: async () => {
        calls++;
        started.resolve();
        await release.promise;
        return level1TextStep("done");
      },
    });
    const engine = delegatingEngine(harness.bus, store, root);
    const sessionId = "sub:channel:named:audit";
    try {
      await harness.publish({ requestId: "first", sessionId, text: "hold this session" });
      await started.promise;
      await engine.start();
      const runId = await delegateToAgent(store, root);
      const operation = () => store.listOperations(runId).unwrap()[0];
      await waitFor(() => operation()?.state === "dispatched");
      const requestId = operation()!.requestId!;
      const { dispatchEpoch } = store.getWorkflowRequestDispatchPolicy(requestId).unwrap()!;
      const lifecycle = await harness.observe(requestId);
      (
        await captureWorkflowIdleCancellationPublication(harness.bus, {
          requestId,
          sessionId,
          dispatchEpoch,
        })
      ).unwrap();
      await waitFor(() => lifecycle.states.includes("cancelled"));
      expect(store.getWorkflowRequestTerminalReceipt(requestId).unwrap()).toMatchObject({
        requestId,
        dispatchEpoch,
        state: "cancelled",
        detail: "cancelled while queued",
      });
      expect(calls).toBe(1);
    } finally {
      release.resolve();
      await harness.runner.waitForIdle();
      await engine.stop();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails the agent operation of a workflow whose request cannot be stored", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "workflow-intake-failed-"));
    const store = new DurableWorkflowStore(migratedWorkflowDb(path.join(root, "workflow.db")));
    const storage = failingDelivery(() => true);
    await using harness = await startScriptedRunner({
      requestDelivery: storage.requestDelivery,
      durableWorkflowStore: store,
      doStream: async () => level1TextStep("must not run"),
    });
    const engine = delegatingEngine(harness.bus, store, root);
    try {
      await engine.start();
      const runId = await delegateToAgent(store, root);
      const runState = () => store.getRun(runId).unwrap()?.state;
      await waitFor(() => runState() === "failed" || runState() === "paused");

      expect(runState()).toBe("failed");
      expect(store.listOperations(runId).unwrap()).toEqual([
        expect.objectContaining({ kind: "agent", state: "failed", error: failureText }),
      ]);
    } finally {
      await engine.stop();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    { name: "the prompt, which says nothing any more", isPrompt: true, storedJson: () => "{" },
    {
      name: "the prompt, which still has its headers",
      isPrompt: true,
      storedJson: (headers: unknown) => JSON.stringify({ json: { headers } }),
    },
    { name: "only a steer", isPrompt: false, storedJson: () => "{" },
  ])(
    "tells a workflow that its agent is gone when a restart finds $name damaged",
    async (damaged) => {
      const root = await mkdtemp(path.join(tmpdir(), "workflow-damaged-"));
      const store = new DurableWorkflowStore(migratedWorkflowDb(path.join(root, "workflow.db")));
      // The runner does not get the prompt, because only the damaged record is left of it.
      const bus = createLilacBus(createInMemoryRawBus());
      const publish = spyOn(bus, "publish");
      const storage = failingDelivery(() => true);
      await using harness = await startScriptedRunner({
        requestDelivery: storage.requestDelivery,
        durableWorkflowStore: store,
        doStream: async () => level1TextStep("must not run"),
      });
      const engine = delegatingEngine(bus, store, root);
      try {
        await engine.start();
        const runId = await delegateToAgent(store, root);
        const prompt = () =>
          publish.mock.calls.find(([type]) => type === lilacEventTypes.CmdRequestMessage);
        await waitFor(() => prompt() !== undefined);
        const [, data, options] = prompt()!;
        const { requestDeliveryId } = data as { requestDeliveryId: string };

        const ended = await harness.runner.endDamagedRequest({
          requestDeliveryId: damaged.isPrompt ? requestDeliveryId : crypto.randomUUID(),
          requestId: options!.headers!.request_id!,
          storedJson: damaged.storedJson(options!.headers),
          error: new RequestDeliveryCodecFailure({ message: "Synthetic damage" }),
        });
        expect(ended.isOk()).toBe(true);
        expect(storage.outcomes).toHaveLength(1);
        if (!damaged.isPrompt) {
          expect(store.listOperations(runId).unwrap()[0]?.state).toBe("dispatched");
          return;
        }
        await waitFor(() => store.getRun(runId).unwrap()?.state === "failed");
        expect(store.listOperations(runId).unwrap()).toEqual([
          expect.objectContaining({ kind: "agent", state: "failed", error: failureText }),
        ]);
      } finally {
        await engine.stop();
        store.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("tells only the parent about an unreadable input to its child", async () => {
    const fixture = createTargetFixture();
    const { answers, database } = createTestAnswers();
    const storage = failingDelivery(() => true);
    try {
      const child = fixture.seedRun({ id: "work", subagent: { parentSessionId: "parent" } });
      await using harness = await startScriptedRunner({
        answers,
        requestDelivery: storage.requestDelivery,
        durableWorkflowStore: fixture.store,
        doStream: async () => level1TextStep("must not run"),
      });
      const damaged = {
        requestDeliveryId: crypto.randomUUID(),
        requestId: child.requestId,
        storedJson: "{",
        error: new RequestDeliveryCodecFailure({ message: "Synthetic damage" }),
      };
      (await harness.runner.endDamagedRequest(damaged)).unwrap();
      expect(storage.outcomes).toEqual([{ kind: "failed", code: "record-damaged" }]);
      const [notice] = answers.pendingDisruptions("parent").unwrap();
      expect(notice?.key).toBe(`child:${damaged.requestDeliveryId}`);
      expect(notice?.text).toContain(child.runId);
      expect(notice?.text).toContain("running");
      expect(notice?.text).toContain("no confirmed result");
      expect(answers.pendingDisruptions(child.childSessionId).unwrap()).toEqual([]);
    } finally {
      fixture.close();
      database.close();
    }
  });

  it.each([
    {
      name: "keeps a damaged request while the database refuses to say who waits for it",
      error: new DurableWorkflowSqliteDriverFailure({
        code: "SQLITE_BUSY",
        message: "database is locked",
      }),
      outcomes: [],
    },
    {
      name: "ends a damaged request when what it says of who waits is damaged too",
      error: new CorruptPersistedFields({
        table: "workflow_request_dispatches",
        field: "policy_json",
        version: 1,
        issueCode: "malformed-json",
        recordId: "wfr:run:step:0",
        message: "Synthetic damage",
      }),
      outcomes: [{ kind: "failed", code: "record-damaged" }],
    },
  ])("$name", async ({ error, outcomes }) => {
    const root = await mkdtemp(path.join(tmpdir(), "workflow-damaged-unread-"));
    const store = new DurableWorkflowStore(migratedWorkflowDb(path.join(root, "workflow.db")));
    store.getWorkflowRequestDispatchOfPrompt = () => Result.err(error);
    const storage = failingDelivery(() => true);
    await using harness = await startScriptedRunner({
      requestDelivery: storage.requestDelivery,
      durableWorkflowStore: store,
      doStream: async () => level1TextStep("must not run"),
    });
    try {
      const ended = await harness.runner.endDamagedRequest({
        requestDeliveryId: crypto.randomUUID(),
        requestId: "wfr:run:step:0",
        storedJson: "{",
        error: new RequestDeliveryCodecFailure({ message: "Synthetic damage" }),
      });
      expect(ended.isOk()).toBe(outcomes.length > 0);
      expect(storage.outcomes).toEqual([...outcomes]);
    } finally {
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["once", 1],
    ["for good", Number.POSITIVE_INFINITY],
  ])(
    "publishes no end of a workflow agent before its receipt, refused %s",
    async (_name, refusals) => {
      const root = await mkdtemp(path.join(tmpdir(), "workflow-receipt-"));
      const store = new DurableWorkflowStore(migratedWorkflowDb(path.join(root, "workflow.db")));
      const record = store.recordWorkflowRequestTerminal.bind(store);
      let attempts = 0;
      store.recordWorkflowRequestTerminal = (input) => {
        attempts += 1;
        if (attempts <= refusals) throw new Error("disk I/O error");
        return record(input);
      };
      let waited = 0;
      const answered = Promise.withResolvers<void>();
      await using harness = await startScriptedRunner({
        durableWorkflowStore: store,
        retryClock: {
          now: () => waited,
          sleep: async (durationMs) => {
            waited += durationMs;
          },
        },
        doStream: async () => {
          answered.resolve(undefined);
          return level1TextStep("done");
        },
      });
      const engine = delegatingEngine(harness.bus, store, root);
      try {
        await engine.start();
        const runId = await delegateToAgent(store, root);
        await answered.promise;
        await harness.runner.waitForIdle();

        if (refusals === 1) {
          await waitFor(() => store.getRun(runId).unwrap()?.state === "succeeded");
          expect(attempts).toBe(2);
          return;
        }
        expect(attempts).toBeGreaterThan(2);
        expect(store.listOperations(runId).unwrap()[0]?.state).toBe("running");
      } finally {
        await engine.stop();
        store.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(["resolved", "failed"] as const)(
    "keeps the transcript of a %s workflow agent whose request is resumed after its receipt",
    async (state) => {
      const root = await mkdtemp(path.join(tmpdir(), "workflow-ended-again-"));
      const store = new DurableWorkflowStore(migratedWorkflowDb(path.join(root, "workflow.db")));
      await using transcripts = await temporaryTranscriptStore();
      let modelCalls = 0;
      await using harness = await startScriptedRunner({
        durableWorkflowStore: store,
        transcriptStore: transcripts.store,
        doStream: async () => {
          modelCalls += 1;
          if (state === "failed") throw new Error("the provider is gone");
          return level1TextStep("The login flow leaks a token.");
        },
      });
      const prompt = Promise.withResolvers<CoreAcceptedRequestWork>();
      const subscribed = await harness.bus.subscribeTopic(
        "cmd.request",
        { mode: "tail", offset: { type: "begin" } },
        async (message) => {
          if (message.type !== lilacEventTypes.CmdRequestMessage) return Result.ok(undefined);
          const { headers, data } = message;
          prompt.resolve(
            coreAcceptedRequestWorkSchema.parse({
              requestDeliveryId: data.requestDeliveryId,
              requestId: headers?.request_id,
              sessionId: headers?.session_id,
              requestClient: headers?.request_client,
              headers,
              data,
            }),
          );
          return Result.ok(undefined);
        },
        () => "commit",
      );
      const subscription = subscribed.unwrap();
      const engine = delegatingEngine(harness.bus, store, root);
      try {
        await engine.start();
        await delegateToAgent(store, root);
        const work = await prompt.promise;
        const { requestId, requestDeliveryId } = work;
        const receipt = () => store.getWorkflowRequestTerminalReceipt(requestId).unwrap();
        await waitFor(() => receipt() !== null);
        await harness.runner.waitForIdle();
        const saved = transcripts.store.getRequestTranscript({ requestId }).unwrap();
        const callsBefore = modelCalls;
        const lifecycle = await harness.observe(requestId);

        const resumed = await harness.runner.resumeAcceptedDelivery({
          requestDeliveryId,
          requestId,
          state: "accepted",
          inputReferences: [],
          createdAt: 1,
          acceptedAt: 2,
          work,
        });
        resumed.unwrap();
        await harness.runner.waitForIdle();
        const ends = () => lifecycle.states.filter((value) => value !== "running");
        await waitFor(() => ends().length === 2);

        expect(ends()).toEqual([state, state]);
        expect(saved?.messages.length).toBeGreaterThan(0);
        expect(transcripts.store.getRequestTranscript({ requestId }).unwrap()).toEqual(saved);
        expect(receipt()?.state).toBe(state);
        expect(modelCalls).toBe(callsBefore);
      } finally {
        await subscription.stop();
        await engine.stop();
        store.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("runs a workflow agent whose claim the database refused once", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "workflow-refused-claim-"));
    const store = new DurableWorkflowStore(migratedWorkflowDb(path.join(root, "workflow.db")));
    const claimed = spyOn(store, "claimWorkflowRequest").mockImplementationOnce(() => {
      throw new DurableWorkflowSqliteDriverFailure({ code: "SQLITE_FULL", message: "full" });
    });
    await using harness = await startScriptedRunner({
      durableWorkflowStore: store,
      doStream: async () => level1TextStep("found it"),
    });
    const engine = delegatingEngine(harness.bus, store, root);
    try {
      await engine.start();
      const runId = await delegateToAgent(store, root);
      const run = () => store.getRun(runId).unwrap();
      await waitFor(() => !["queued", "running"].includes(run()?.state ?? ""));

      expect(run()).toMatchObject({ state: "succeeded", result: "found it" });
      expect(claimed).toHaveBeenCalledTimes(2);
    } finally {
      await engine.stop();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    { what: "that fails before its claim", refusesIntake: false },
    { what: "that intake cannot take in while its claim is refused", refusesIntake: true },
  ])("stores the end of a workflow agent $what", async ({ refusesIntake }) => {
    const root = await mkdtemp(path.join(tmpdir(), "workflow-unclaimed-end-"));
    const store = new DurableWorkflowStore(migratedWorkflowDb(path.join(root, "workflow.db")));
    spyOn(store, "claimWorkflowRequest").mockImplementationOnce(() => {
      throw new DurableWorkflowSqliteDriverFailure({ code: "SQLITE_FULL", message: "full" });
    });
    await using harness = await startScriptedRunner({
      durableWorkflowStore: store,
      doStream: async () => level1TextStep("must not run"),
      ...(refusesIntake
        ? { requestDelivery: failingDelivery(() => true).requestDelivery }
        : {
            workflowLiveParentBridge: {
              registerParent: () => {
                throw new Error("no parent");
              },
            } as unknown as WorkflowLiveParentBridge,
          }),
    });
    const engine = delegatingEngine(harness.bus, store, root);
    try {
      await engine.start();
      const runId = await delegateToAgent(store, root);
      await waitFor(() => store.getRun(runId).unwrap()?.state === "failed");

      const requestId = store.listOperations(runId).unwrap()[0]?.requestId ?? "";
      expect(store.getWorkflowRequestTerminalReceipt(requestId).unwrap()).toMatchObject({
        state: "failed",
        detail: refusesIntake ? failureText : expect.stringContaining("no parent"),
      });
    } finally {
      await engine.stop();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("ends a workflow agent only for a cancel of its own dispatch", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "workflow-stale-cancel-"));
    const store = new DurableWorkflowStore(migratedWorkflowDb(path.join(root, "workflow.db")));
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let aborted = false;
    await using harness = await startScriptedRunner({
      durableWorkflowStore: store,
      doStream: async ({ abortSignal }) => {
        abortSignal?.addEventListener("abort", () => {
          aborted = true;
          release.resolve(undefined);
        });
        entered.resolve(undefined);
        await release.promise;
        return level1TextStep("done");
      },
    });
    const engine = delegatingEngine(harness.bus, store, root);
    try {
      await engine.start();
      const runId = await delegateToAgent(store, root);
      await entered.promise;
      const operation = store.listOperations(runId).unwrap()[0];
      const requestId = operation?.requestId ?? "";
      const dispatchEpoch = store.getActiveWorkflowRequestDispatchEpoch(requestId) ?? "";
      const lifecycle = await harness.observe(requestId);
      const cancel = (workflowDispatchEpoch: string) =>
        harness.bus.publish(
          lilacEventTypes.CmdRequestMessage,
          {
            requestDeliveryId: crypto.randomUUID(),
            queue: "interrupt",
            messages: [],
            raw: { cancel: true, cancelQueued: true, workflowDispatchEpoch },
          },
          {
            headers: {
              request_id: requestId,
              session_id: "sub:channel:named:audit",
              request_client: "unknown",
            },
          },
        );
      await cancel("the-dispatch-before-a-pause");
      expect(aborted).toBe(false);
      await cancel(dispatchEpoch);
      await expect(lifecycle.terminal).resolves.toBe("cancelled");
    } finally {
      release.resolve(undefined);
      await engine.stop();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("ends a workflow agent that waits for its subagents when it loses its claim", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "workflow-lost-claim-"));
    const store = new DurableWorkflowStore(migratedWorkflowDb(path.join(root, "workflow.db")));
    const waiting = Promise.withResolvers<void>();
    const beats: (() => void)[] = [];
    const startInterval = globalThis.setInterval;
    const intervals = spyOn(globalThis, "setInterval").mockImplementation(((
      run: () => void,
      delayMs: number,
    ) => {
      if (delayMs === 10_000) beats.push(run);
      return startInterval(run, delayMs);
    }) as typeof setInterval);
    let modelCalls = 0;
    await using harness = await startScriptedRunner({
      durableWorkflowStore: store,
      workflowLiveParentBridge: {
        registerParent: () => ({
          ready: Promise.resolve(),
          snapshot: () => ({
            signalVersion: 0,
            hasPendingCompletions: false,
            hasOutstandingRuns: true,
          }),
          waitForSignalSince: async (_version: number, signal: AbortSignal) => {
            waiting.resolve(undefined);
            await new Promise<void>((resolve) => {
              signal.addEventListener("abort", () => resolve(), { once: true });
            });
          },
          listUnreadIdentities: () => [],
          listRead: () => [],
          acknowledge: () => undefined,
          cancelAll: async () => undefined,
          close: async () => undefined,
        }),
      } as unknown as WorkflowLiveParentBridge,
      doStream: async () => {
        modelCalls += 1;
        return level1TextStep("I wait for my subagents.");
      },
    });
    const engine = delegatingEngine(harness.bus, store, root);
    try {
      await engine.start();
      const runId = await delegateToAgent(store, root);
      await waiting.promise;
      const requestId = store.listOperations(runId).unwrap()[0]?.requestId ?? "";
      const lifecycle = await harness.observe(requestId);

      spyOn(store, "refreshWorkflowRequestClaim").mockReturnValue(false);
      for (const beat of beats) beat();

      await expect(lifecycle.terminal).resolves.toBe("cancelled");
      expect(modelCalls).toBe(1);
    } finally {
      intervals.mockRestore();
      await engine.stop();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps the running request when input that joins it cannot be stored", async () => {
    const modelStarted = Promise.withResolvers<void>();
    const releaseModel = Promise.withResolvers<void>();
    const activeDeliveryId = crypto.randomUUID();
    const storage = failingDelivery((requestDeliveryId) => requestDeliveryId !== activeDeliveryId);
    await using harness = await startScriptedRunner({
      requestDelivery: storage.requestDelivery,
      doStream: async () => {
        modelStarted.resolve(undefined);
        await releaseModel.promise;
        return level1TextStep("answer");
      },
    });
    const sessionId = "storage-steer";
    const requestId = `github:${sessionId}:input`;
    storage.accepted.set(activeDeliveryId, {
      requestDeliveryId: activeDeliveryId,
      requestId,
      sessionId,
      queue: "prompt",
      messages: [{ role: "user", content: "question" }],
    });
    const lifecycle = await harness.observe(requestId);
    const output = await observeOutput(harness.bus, requestId);
    try {
      await harness.publish({
        requestId,
        requestDeliveryId: activeDeliveryId,
        sessionId,
        text: "question",
      });
      await modelStarted.promise;
      await harness.publish({ requestId, sessionId, queue: "steer", text: "one more thing" });

      expect(lifecycle.states).toEqual(["running"]);
      expect(output).toContainEqual({
        type: lilacEventTypes.EvtAgentOutputToolCall,
        data: expect.objectContaining({ status: "end", ok: false, display: failureText }),
      });
      expect(output).not.toContainEqual(
        expect.objectContaining({ type: lilacEventTypes.EvtAgentOutputResponseText }),
      );
      expect(storage.outcomes).toEqual([{ kind: "abandoned", code: "intake-failed" }]);
      releaseModel.resolve(undefined);
      await expect(lifecycle.terminal).resolves.toBe("resolved");
    } finally {
      releaseModel.resolve(undefined);
    }
  });

  it("replies to a Discord steer that cannot be stored while its request runs", async () => {
    const modelStarted = Promise.withResolvers<void>();
    const releaseModel = Promise.withResolvers<void>();
    const activeDeliveryId = crypto.randomUUID();
    const storage = failingDelivery((requestDeliveryId) => requestDeliveryId !== activeDeliveryId);
    await using harness = await startScriptedRunner({
      requestDelivery: storage.requestDelivery,
      doStream: async () => {
        modelStarted.resolve(undefined);
        await releaseModel.promise;
        return level1TextStep("answer");
      },
    });
    const sessionId = "storage-steer";
    const requestId = `discord:${sessionId}:question`;
    storage.accepted.set(activeDeliveryId, {
      requestDeliveryId: activeDeliveryId,
      requestId,
      sessionId,
      queue: "prompt",
      messages: [{ role: "user", content: "question" }],
    });
    const requestClient = "discord";
    const lifecycle = await harness.observe(requestId);
    const answer = await observeOutput(harness.bus, requestId);
    const notice = await observeOutput(harness.bus, `discord:${sessionId}:steer`);
    try {
      await harness.publish({
        requestId,
        requestDeliveryId: activeDeliveryId,
        requestClient,
        sessionId,
        text: "question",
      });
      await modelStarted.promise;
      await harness.publish({
        requestId,
        requestClient,
        sessionId,
        queue: "steer",
        text: "one more thing",
        raw: originRaw("discord", "user", sessionId, "steer"),
      });

      expect(notice).toEqual([
        {
          type: lilacEventTypes.EvtAgentOutputResponseText,
          data: { finalText: `Error: ${failureText}` },
        },
      ]);
      expect(answer).not.toContainEqual(
        expect.objectContaining({ data: expect.objectContaining({ display: failureText }) }),
      );
      expect(lifecycle.states).toEqual(["running"]);
      releaseModel.resolve(undefined);
      await expect(lifecycle.terminal).resolves.toBe("resolved");
    } finally {
      releaseModel.resolve(undefined);
    }
  });

  it("writes the failure to a native turn when its store cannot be read", async () => {
    const events: NativeOutputEvent["payload"][] = [];
    const settled: string[] = [];
    let validations = 0;
    const storage = failingDelivery(() => true);
    await using harness = await startScriptedRunner({
      requestDelivery: storage.requestDelivery,
      nativeExecution: {
        validate: () => {
          validations += 1;
          return Result.err(nativeFailure("sqlite", "database is locked"));
        },
        settled: async (_, outcome) => {
          settled.push(outcome);
          return Result.ok(undefined);
        },
      },
      createNativeOutput: ({ requestId }) =>
        createNativeOutputPublisher({
          requestId,
          threadId: "thread",
          turnId: "turn",
          generation: 0,
          attemptId: "attempt",
          mode: "complete",
          publish: async (event) => {
            events.push(event.payload);
            return Result.ok(undefined);
          },
        }),
    });
    const threadId = "storage-native";
    const requestId = `native:${threadId}:input`;
    const requestDeliveryId = crypto.randomUUID();
    await harness.publish({
      requestId,
      requestDeliveryId,
      sessionId: `native:${threadId}`,
      requestClient: "native",
      raw: nativeRaw(requestId, requestDeliveryId, threadId),
      text: "question",
    });

    // The last read tells whether its user has stopped it.
    expect(validations).toBe(6);
    expect(events).toEqual([
      expect.objectContaining({ type: "text", text: `Error: ${failureText}` }),
      expect.objectContaining({ type: "terminal", state: "failed" }),
    ]);
    expect(settled).toEqual(["failed"]);
    expect(storage.outcomes).toEqual([{ kind: "failed", code: "intake-failed" }]);
  });

  /** Core cannot take in this message, and `validate` tells what its native store says. */
  async function unreadNative(validate: () => ReturnType<NativeRunnerLifecycle["validate"]>) {
    const settled: string[] = [];
    const firstSettled = Promise.withResolvers<void>();
    const storage = failingDelivery(() => true);
    const harness = await startScriptedRunner({
      requestDelivery: storage.requestDelivery,
      retryClock: { now: () => 0, sleep: async () => undefined },
      nativeExecution: {
        validate,
        settled: async (_, outcome) => {
          settled.push(outcome);
          firstSettled.resolve();
          return Result.ok(undefined);
        },
        rejected: async () => {
          settled.push("cancelled");
          return Result.ok(undefined);
        },
      },
      doStream: async () => level1TextStep("must not run"),
    });
    const requestId = "native:stopped:input";
    const requestDeliveryId = crypto.randomUUID();
    const lifecycle = await harness.observe(requestId);
    const message = {
      requestId,
      requestDeliveryId,
      sessionId: "native:stopped",
      requestClient: "native" as const,
      raw: nativeRaw(requestId, requestDeliveryId, "stopped"),
      text: "question",
    };
    const endDeadLetter = () => {
      const record = deadLetteredRecord(requestId, message.sessionId);
      const headers = { ...record.envelope.headers, request_client: "native" };
      const data = { ...record.envelope.data, requestDeliveryId, raw: message.raw };
      const envelope = { headers, data };
      return harness.runner.endDeadLetteredRequest(
        { ...record, requestDeliveryId, envelope },
        "1-0",
      );
    };
    return {
      harness,
      lifecycle,
      message,
      settled,
      firstSettled: firstSettled.promise,
      storage,
      endDeadLetter,
    };
  }

  it("commits redelivery of completed native work without rejecting it", async () => {
    const f = await unreadNative(() => Result.err(nativeFailure("stale", "already completed")));
    await using harness = f.harness;
    const { requestDeliveryId } = f.message;
    (
      await f.storage.requestDelivery.terminalize({
        requestDeliveryId,
        outcome: { kind: "completed" },
        transportCommitRequired: true,
      })
    ).unwrap();
    await harness.publish(f.message);
    expect(f.storage.outcomes).toEqual([{ kind: "completed" }]);
    expect(f.settled).toEqual([]);
  });

  it("cancels a native message that its user stops before intake gives up on its store", async () => {
    let validations = 0;
    const f = await unreadNative(() => {
      validations += 1;
      return Result.err(nativeFailure("sqlite", "database is locked"));
    });
    await using harness = f.harness;
    const { requestId, requestDeliveryId, sessionId } = f.message;
    const stopped = [{ requestId, requestDeliveryId }];
    (await harness.runner.cancelNativeSession(sessionId, stopped)).unwrap();
    await harness.publish(f.message);

    expect(validations).toBe(0);
    expect(f.storage.outcomes).toEqual([{ kind: "cancelled", code: "native-admission-rejected" }]);
    expect(f.lifecycle.states).toEqual([]);
    expect(f.settled).toEqual(["cancelled"]);
  });

  it("does not commit an unread native request while a stop still owns its pending end", async () => {
    const f = await unreadNative(() => Result.err(nativeFailure("sqlite", "database is locked")));
    await using harness = f.harness;
    const { requestId, requestDeliveryId, sessionId } = f.message;
    const { terminalize } = f.storage.requestDelivery;
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.storage.requestDelivery.terminalize = async (end) => {
      writing.resolve();
      await release.promise;
      return terminalize(end);
    };
    const stop = harness.runner.cancelNativeSession(sessionId, [{ requestId, requestDeliveryId }]);
    await writing.promise;
    const pending = await f.endDeadLetter();
    release.resolve();
    (await stop).unwrap();
    expect(pending.isErr()).toBe(true);
    (await f.endDeadLetter()).unwrap();
    expect(f.storage.outcomes).toEqual([{ kind: "cancelled", code: "native-admission-rejected" }]);
    expect(f.lifecycle.states).toEqual([]);
  });

  it("ends a native message only after the end of its request is stored", async () => {
    const f = await unreadNative(() => Result.err(nativeFailure("sqlite", "database is locked")));
    await using harness = f.harness;
    const { terminalize } = f.storage.requestDelivery;
    const settledAtEnd: number[] = [];
    let refusals = 1;
    f.storage.requestDelivery.terminalize = async (end) => {
      settledAtEnd.push(f.settled.length);
      if (refusals-- > 0)
        return Result.err(
          new RequestDeliverySqliteFailure({ code: "SQLITE_FULL", message: "database is full" }),
        );
      return terminalize(end);
    };
    (await f.endDeadLetter()).unwrap();
    await f.firstSettled;

    expect(settledAtEnd).toEqual([0, 0]);
    expect(f.storage.outcomes).toEqual([{ kind: "failed", code: "intake-failed" }]);
    expect(f.settled).toEqual(["failed"]);
  });

  it("cancels a dead-lettered native message that its user has stopped", async () => {
    const f = await unreadNative(() => Result.err(nativeFailure("stale", "stopped")));
    await using harness = f.harness;
    (await f.endDeadLetter()).unwrap();

    expect(f.storage.outcomes).toEqual([{ kind: "cancelled", code: "native-admission-rejected" }]);
    expect(f.lifecycle.states).toEqual([]);
    expect(f.settled).toEqual(["cancelled"]);
  });
});
