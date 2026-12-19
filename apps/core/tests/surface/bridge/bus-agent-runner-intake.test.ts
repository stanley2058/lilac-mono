import { migratedWorkflowDb } from "../../helpers/migrated-workflow-db";
import { createNativeOutputPublisher } from "../../../src/surface/native/output";
import { DurableWorkflowStore } from "../../../src/workflow/durable-workflow-store";
import { WorkflowLiveParentBridge } from "../../../src/workflow/workflow-live-parent-bridge";
import { WorkflowSubagentDispatcher } from "../../../src/workflow/workflow-subagent-dispatcher";
import { WorkflowEngine } from "../../../src/workflow/workflow-engine";
import { subagentTools } from "../../../src/tools/subagent";
import { describe, expect, it, spyOn } from "bun:test";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  createLilacBus,
  lilacEventTypes,
  type NativeOutputEvent,
} from "@stanley2058/lilac-event-bus";
import { parseCoreConfigV2ToUniversal } from "@stanley2058/lilac-utils";
import { APICallError, jsonSchema, tool, type ModelMessage, type ToolSet } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { Result } from "better-result";
import { AiSdkPiAgent } from "@stanley2058/lilac-agent";
import type { CoreToolPluginManager } from "../../../src/plugins";
import { createRequestMessageCache } from "../../../src/tool-server/request-message-cache";
import { testDeliveriesRemainOpenOnPolicyStop } from "../../helpers/result-raw-bus";
import {
  FICTIONAL_OPENAI_MODELS,
  TEST_BLOB_STORE,
  startBusAgentRunner,
  level1TestToolset,
  level1TextStep,
  level1ToolCallStep,
  createInMemoryRawBus,
  deferred,
  observeRequestLifecycle,
  publishRunnerRequest,
  corePrimaryTestPluginManager,
} from "./bus-agent-runner-test-support";
import { useTestBlobStore } from "./bus-agent-runner-test-support";

useTestBlobStore();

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
        reportFatalPanic: (panic) => {
          throw panic;
        },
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
      const config = parseCoreConfigV2ToUniversal({});
      config.models.main = { model: "openai/reference-input" };
      config.models.capability = FICTIONAL_OPENAI_MODELS;
      config.surface.native.publicUrl = "https://chat.example/";
      const bus = createLilacBus(createInMemoryRawBus());
      const pluginManager = corePrimaryTestPluginManager();
      let modelInput = "";
      const runner = await startBusAgentRunner({
        bus,
        subscriptionId: `references-${requestClient}`,
        reportFatalPanic: () => undefined,
        config,
        pluginManager,
        issueControlCapability: () => ({ capability: "reference-input", principal: null }),
        createAgent: (options) =>
          new AiSdkPiAgent({
            ...options,
            model: new MockLanguageModelV4({
              modelId: "reference-input",
              doStream: async ({ prompt }) => {
                modelInput = JSON.stringify(prompt);
                return level1TextStep("reference received");
              },
            }),
          }),
      });
      const requestId = `${requestClient}:reference-session:reference-message`;
      const lifecycle = await observeRequestLifecycle(bus, requestId);
      try {
        await publishRunnerRequest({
          bus,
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
      } finally {
        await lifecycle.stop();
        await runner.stop();
        await pluginManager.destroy();
        await bus.close();
      }
    },
  );

  it("carries one projected origin through capability issuance and Level 1 context", async () => {
    const config = parseCoreConfigV2ToUniversal({});
    config.models.main = { model: "openai/identity-propagation" };
    config.models.capability = FICTIONAL_OPENAI_MODELS;
    const bus = createLilacBus(createInMemoryRawBus());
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
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "identity-propagation",
      reportFatalPanic: () => undefined,
      config,
      pluginManager,
      requestMessageCache,
      resolveDiscordSessionContext: () => ({
        parentChannelId: null,
        guildId: null,
      }),
      issueControlCapability: (input) => {
        issuedOrigin = input.authenticatedOrigin;
        return {
          capability: "identity-capability",
          principal: input.authenticatedOrigin
            ? {
                platform: input.authenticatedOrigin.platform,
                userId: input.authenticatedOrigin.userId,
              }
            : null,
          authenticatedOrigin: input.authenticatedOrigin ?? null,
          safetyMode: input.safetyMode,
        };
      },
      createAgent: (options) =>
        new AiSdkPiAgent({
          ...options,
          model: new MockLanguageModelV4({
            modelId: "identity-propagation",
            doStream: async () => level1TextStep("identity propagated"),
          }),
        }),
    });
    const requestId = "discord:identity-session:identity-message";
    const lifecycle = await observeRequestLifecycle(bus, requestId);
    try {
      await publishRunnerRequest({
        bus,
        requestId,
        sessionId: "identity-session",
        requestClient: "discord",
        text: "propagate identity",
        raw: {
          authenticatedOrigin: {
            platform: "discord",
            userId: "identity-user",
            messageRef: {
              platform: "discord",
              channelId: "identity-session",
              messageId: "identity-message",
            },
          },
        },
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
    } finally {
      await lifecycle.stop();
      await runner.stop();
      await requestMessageCache.stop();
      await pluginManager.destroy();
      await bus.close();
    }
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
    const bus = createLilacBus(createInMemoryRawBus());
    const pluginManager = corePrimaryTestPluginManager(() => undefined);
    const prompts: string[] = [];
    let activeAgent: AiSdkPiAgent<ToolSet> | undefined;
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: input.name,
      reportFatalPanic: () => undefined,
      issueControlCapability: () => ({ capability: "test-capability", principal: null }),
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
    const requestId = `discord:${input.name}:message`;
    const lifecycle = await observeRequestLifecycle(bus, requestId);
    try {
      await publishRunnerRequest({
        bus,
        requestId,
        sessionId: input.name,
        requestClient: "discord",
        text: "summarize the bulletin",
      });
      const terminal = await lifecycle.terminal;
      await runner.waitForIdle();
      return { terminal, prompts, canonical: JSON.stringify(activeAgent?.state.messages) };
    } finally {
      await lifecycle.stop();
      await runner.stop();
      await pluginManager.destroy();
      await bus.close();
    }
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
      const config = parseCoreConfigV2ToUniversal({});
      config.models.main = { model: "openai/current-turn-user" };
      config.models.capability = FICTIONAL_OPENAI_MODELS;
      const bus = createLilacBus(createInMemoryRawBus());
      const requestMessageCache = createRequestMessageCache();
      const firstCallStarted = deferred<void>();
      const releaseFirstCall = deferred<void>();
      const inputApplied = deferred<void>();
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
      const runner = await startBusAgentRunner({
        bus,
        subscriptionId: "current-turn-user",
        reportFatalPanic: () => undefined,
        config,
        pluginManager,
        requestMessageCache,
        resolveDiscordSessionContext: () => ({
          parentChannelId: null,
          guildId: null,
        }),
        issueControlCapability: (input) => ({
          capability: "current-turn-capability",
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
      const lifecycle = await observeRequestLifecycle(bus, requestId);
      try {
        await publishRunnerRequest({
          bus,
          requestId,
          sessionId: "turn-session",
          requestClient: "discord",
          text: "first",
          raw: {
            authenticatedOrigin: {
              platform: "discord",
              userId: "user-a",
              messageRef: {
                platform: "discord",
                channelId: "turn-session",
                messageId: "first-message",
              },
            },
          },
        });
        await firstCallStarted.promise;
        await publishRunnerRequest({
          bus,
          requestId,
          sessionId: "turn-session",
          requestClient: "discord",
          queue,
          text: "second",
          raw: {
            authenticatedOrigin: {
              platform: "discord",
              userId: "user-b",
              messageRef: {
                platform: "discord",
                channelId: "turn-session",
                messageId: "second-message",
              },
            },
          },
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
        await lifecycle.stop();
        await runner.stop();
        await requestMessageCache.stop();
        await pluginManager.destroy();
        await bus.close();
      }
    },
  );

  it("admits the work subscription while paused and releases retained delivery synchronously", async () => {
    const config = parseCoreConfigV2ToUniversal({});
    config.models.main = { model: "openai/paused-admission" };
    config.models.capability = FICTIONAL_OPENAI_MODELS;
    const bus = createLilacBus(createInMemoryRawBus());
    const requestMessageCache = createRequestMessageCache();
    const pluginManager = corePrimaryTestPluginManager();
    let modelCalls = 0;
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "paused-admission",
      reportFatalPanic: () => undefined,
      config,
      pluginManager,
      requestMessageCache,
      startPaused: true,
      issueControlCapability: () => ({
        capability: "paused-admission",
        principal: null,
      }),
      createAgent: (options) =>
        new AiSdkPiAgent({
          ...options,
          model: new MockLanguageModelV4({
            modelId: "paused-admission",
            doStream: async () => {
              modelCalls += 1;
              return level1TextStep("released");
            },
          }),
        }),
    });
    const requestId = "github:paused-admission:request";
    try {
      const publication = publishRunnerRequest({
        bus,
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
    } finally {
      await runner.stop();
      await requestMessageCache.stop();
      await pluginManager.destroy();
      await bus.close();
    }
  });

  it("releases paused delivery before stopping a host that waits for active callbacks", async () => {
    const config = parseCoreConfigV2ToUniversal({});
    config.models.main = { model: "openai/paused-stop" };
    config.models.capability = FICTIONAL_OPENAI_MODELS;
    const deliveryStarted = deferred<void>();
    const rawBus = createInMemoryRawBus({
      waitForActiveHandlersOnStop: true,
      onWorkDeliveryStarted: () => deliveryStarted.resolve(undefined),
    });
    const bus = createLilacBus(rawBus);
    const requestMessageCache = createRequestMessageCache();
    const pluginManager = corePrimaryTestPluginManager();
    let modelCalls = 0;
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "paused-stop",
      reportFatalPanic: () => undefined,
      config,
      pluginManager,
      requestMessageCache,
      startPaused: true,
      issueControlCapability: () => ({
        capability: "paused-stop",
        principal: null,
      }),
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
    const requestId = "github:paused-stop:request";
    try {
      const publication = publishRunnerRequest({
        bus,
        requestId,
        sessionId: "paused-stop",
        text: "retained until shutdown",
      });
      await deliveryStarted.promise;

      await runner.stop();
      await publication;

      expect(modelCalls).toBe(0);
      expect(requestMessageCache.get(requestId)).toBeUndefined();
    } finally {
      await runner.stop();
      await requestMessageCache.stop();
      await pluginManager.destroy();
      await bus.close();
    }
  });

  it("retains identity and cache state across park-pending intake redelivery", async () => {
    const config = parseCoreConfigV2ToUniversal({});
    config.models.main = { model: "openai/park-redelivery" };
    config.models.capability = FICTIONAL_OPENAI_MODELS;
    const rawBus = createInMemoryRawBus();
    testDeliveriesRemainOpenOnPolicyStop.add(rawBus);
    const bus = createLilacBus(rawBus);
    const requestMessageCache = createRequestMessageCache();
    const pluginManager = corePrimaryTestPluginManager();
    let intakeAttempts = 0;
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "park-redelivery",
      reportFatalPanic: () => undefined,
      config,
      pluginManager,
      requestMessageCache,
      issueControlCapability: () => ({
        capability: "park-capability",
        principal: null,
      }),
      beforeRequestIntake: () => {
        intakeAttempts += 1;
        if (intakeAttempts === 1) throw new Error("transient intake failure");
      },
      createAgent: (options) =>
        new AiSdkPiAgent({
          ...options,
          model: new MockLanguageModelV4({
            modelId: "park-redelivery",
            doStream: async () => level1TextStep("recovered"),
          }),
        }),
    });
    const requestId = "discord:park-session:park-message";
    try {
      await publishRunnerRequest({
        bus,
        requestId,
        sessionId: "park-session",
        requestClient: "discord",
        text: "first attempt",
      });
      expect(requestMessageCache.snapshot(requestId)?.parkedEventIds).toHaveLength(1);
      expect(requestMessageCache.get(requestId)).toHaveLength(1);

      const lifecycle = await observeRequestLifecycle(bus, requestId);
      try {
        await rawBus.redeliverRequest(requestId);
        await expect(lifecycle.terminal).resolves.toBe("resolved");
        await runner.waitForIdle();
        expect(intakeAttempts).toBe(2);
        expect(requestMessageCache.getOrigin(requestId)).toBeUndefined();
      } finally {
        await lifecycle.stop();
      }
    } finally {
      await runner.stop();
      await requestMessageCache.stop();
      await pluginManager.destroy();
      await bus.close();
      testDeliveriesRemainOpenOnPolicyStop.delete(rawBus);
    }
  });

  it("rolls back an ordinary queued owner when lifecycle publication fails", async () => {
    const config = parseCoreConfigV2ToUniversal({});
    config.models.main = { model: "openai/queue-rollback" };
    config.models.capability = FICTIONAL_OPENAI_MODELS;
    const rawBus = createInMemoryRawBus();
    testDeliveriesRemainOpenOnPolicyStop.add(rawBus);
    const bus = createLilacBus(rawBus);
    const requestMessageCache = createRequestMessageCache();
    const pluginManager = corePrimaryTestPluginManager();
    const firstStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    const secondStarted = deferred<void>();
    let modelCalls = 0;
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "ordinary-queue-rollback",
      reportFatalPanic: () => undefined,
      config,
      pluginManager,
      requestMessageCache,
      resolveDiscordSessionContext: (sessionId) => ({
        parentChannelId: sessionId,
        guildId: null,
      }),
      issueControlCapability: () => ({
        capability: "rollback-capability",
        principal: null,
      }),
      createAgent: (options) =>
        new AiSdkPiAgent({
          ...options,
          model: new MockLanguageModelV4({
            modelId: "queue-rollback",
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
          }),
        }),
    });
    const firstRequestId = "discord:rollback-session:first";
    const queuedRequestId = "discord:rollback-session:queued";
    try {
      await publishRunnerRequest({
        bus,
        requestId: firstRequestId,
        sessionId: "rollback-session",
        requestClient: "discord",
        text: "first",
      });
      await firstStarted.promise;
      rawBus.failNextQueuedLifecycle();
      await publishRunnerRequest({
        bus,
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
      await runner.stop();
      await requestMessageCache.stop();
      await pluginManager.destroy();
      await bus.close();
      testDeliveriesRemainOpenOnPolicyStop.delete(rawBus);
    }
  });

  it("releases every coalesced buffered-prompt owner", async () => {
    const config = parseCoreConfigV2ToUniversal({});
    config.models.main = { model: "openai/coalesced-owner" };
    config.models.capability = FICTIONAL_OPENAI_MODELS;
    const bus = createLilacBus(createInMemoryRawBus());
    const requestMessageCache = createRequestMessageCache();
    const pluginManager = corePrimaryTestPluginManager();
    const firstStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "coalesced-owner-cleanup",
      reportFatalPanic: () => undefined,
      config,
      pluginManager,
      requestMessageCache,
      resolveDiscordSessionContext: (sessionId) => ({
        parentChannelId: sessionId,
        guildId: null,
      }),
      issueControlCapability: () => ({
        capability: "coalesced-capability",
        principal: null,
      }),
      createAgent: (options) =>
        new AiSdkPiAgent({
          ...options,
          model: new MockLanguageModelV4({
            modelId: "coalesced-owner",
            doStream: async () => {
              firstStarted.resolve(undefined);
              await releaseFirst.promise;
              return level1TextStep("coalesced complete");
            },
          }),
        }),
    });
    const activeRequestId = "discord:coalesce-session:active";
    const bufferedRequestIds = [
      "discord:coalesce-session:buffered-1",
      "discord:coalesce-session:buffered-2",
    ];
    try {
      await publishRunnerRequest({
        bus,
        requestId: activeRequestId,
        sessionId: "coalesce-session",
        requestClient: "discord",
        text: "active",
      });
      await firstStarted.promise;
      for (const requestId of bufferedRequestIds) {
        await publishRunnerRequest({
          bus,
          requestId,
          sessionId: "coalesce-session",
          requestClient: "discord",
          text: requestId,
          raw: { bufferedForActiveRequestId: activeRequestId },
        });
        expect(requestMessageCache.snapshot(requestId)?.ownerCount).toBe(1);
      }
      await publishRunnerRequest({
        bus,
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
      await runner.stop();
      await requestMessageCache.stop();
      await pluginManager.destroy();
      await bus.close();
    }
  });

  it("keeps the tool call paired with its result when steering during tool execution", async () => {
    const config = parseCoreConfigV2ToUniversal({});
    config.models.main = { model: "openai/steer-during-tool" };
    config.models.capability = FICTIONAL_OPENAI_MODELS;
    const bus = createLilacBus(createInMemoryRawBus());
    const requestMessageCache = createRequestMessageCache();
    const toolEntered = deferred<void>();
    const releaseTool = deferred<void>();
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
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "steer-during-tool",
      reportFatalPanic: () => undefined,
      config,
      pluginManager,
      requestMessageCache,
      issueControlCapability: () => ({
        capability: "steer-capability",
        principal: null,
      }),
      createAgent: (options) =>
        new AiSdkPiAgent({
          ...options,
          model: new MockLanguageModelV4({
            modelId: "steer-during-tool",
            doStream: async (call) => {
              modelPrompts.push([...call.prompt]);
              modelCalls += 1;
              return modelCalls === 1
                ? level1ToolCallStep([{ toolCallId: "active-tool", toolName: "builtin" }])
                : level1TextStep("steered response");
            },
          }),
        }),
    });
    const sessionId = "steer-during-tool";
    const requestId = `discord:${sessionId}:input`;
    const lifecycle = await observeRequestLifecycle(bus, requestId);
    try {
      await publishRunnerRequest({
        bus,
        requestId,
        sessionId,
        requestClient: "discord",
        text: "run the tool",
      });
      await toolEntered.promise;

      await publishRunnerRequest({
        bus,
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
      await lifecycle.stop();
      await runner.stop();
      await requestMessageCache.stop();
      await pluginManager.destroy();
      await bus.close();
    }
  });

  it("shows a steer in native output where the agent reads it", async () => {
    const config = parseCoreConfigV2ToUniversal({});
    config.models.main = { model: "openai/steer-native-output" };
    config.models.capability = FICTIONAL_OPENAI_MODELS;
    const bus = createLilacBus(createInMemoryRawBus());
    const toolEntered = deferred<void>();
    const releaseTool = deferred<void>();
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
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "steer-native-output",
      reportFatalPanic: () => undefined,
      config,
      pluginManager,
      issueControlCapability: () => ({ capability: "steer-capability", principal: null }),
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
      createAgent: (options) =>
        new AiSdkPiAgent({
          ...options,
          model: new MockLanguageModelV4({
            modelId: "steer-native-output",
            doStream: async () => {
              modelCalls += 1;
              return modelCalls === 1
                ? level1ToolCallStep([{ toolCallId: "active-tool", toolName: "builtin" }])
                : level1TextStep("steered response");
            },
          }),
        }),
    });
    const sessionId = "steer-native-output";
    const requestId = `github:${sessionId}:input`;
    const lifecycle = await observeRequestLifecycle(bus, requestId);
    try {
      await publishRunnerRequest({ bus, requestId, sessionId, text: "run the tool" });
      await toolEntered.promise;
      await publishRunnerRequest({
        bus,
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
      await lifecycle.stop();
      await runner.stop();
      await pluginManager.destroy();
      await bus.close();
    }
  });

  it("releases queue-drain coalescing owners after terminal completion", async () => {
    const config = parseCoreConfigV2ToUniversal({});
    config.models.main = { model: "openai/drain-coalescing" };
    config.models.capability = FICTIONAL_OPENAI_MODELS;
    const bus = createLilacBus(createInMemoryRawBus());
    const requestMessageCache = createRequestMessageCache();
    const contexts: Array<
      Parameters<CoreToolPluginManager["buildLevel1ToolsetResult"]>[0]["requestContext"]
    > = [];
    const pluginManager = corePrimaryTestPluginManager((context) => contexts.push(context));
    const firstStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    const coalescedStarted = deferred<void>();
    const releaseCoalesced = deferred<void>();
    const prompts: string[] = [];
    let modelCalls = 0;
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "queue-drain-coalescing-owner-cleanup",
      reportFatalPanic: () => undefined,
      config,
      pluginManager,
      requestMessageCache,
      issueControlCapability: (input) => ({
        capability: "coalescing-capability",
        principal: input.authenticatedOrigin
          ? {
              platform: input.authenticatedOrigin.platform,
              userId: input.authenticatedOrigin.userId,
            }
          : null,
        authenticatedOrigin: input.authenticatedOrigin ?? null,
        safetyMode: input.safetyMode,
      }),
      createAgent: (options) =>
        new AiSdkPiAgent({
          ...options,
          model: new MockLanguageModelV4({
            modelId: "drain-coalescing",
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
          }),
        }),
    });
    const activeRequestId = "github:drain-coalescing:active";
    const coalescedRequestId = "discord:drain-coalescing:first-message";
    const lifecycle = await observeRequestLifecycle(bus, coalescedRequestId);
    try {
      await publishRunnerRequest({
        bus,
        requestId: activeRequestId,
        sessionId: "drain-coalescing",
        text: "active",
      });
      await firstStarted.promise;
      await publishRunnerRequest({
        bus,
        requestId: coalescedRequestId,
        sessionId: "drain-coalescing",
        requestClient: "discord",
        text: "coalesced first",
        raw: {
          authenticatedOrigin: {
            platform: "discord",
            userId: "user-a",
            messageRef: {
              platform: "discord",
              channelId: "drain-coalescing",
              messageId: "first-message",
            },
          },
        },
      });
      await publishRunnerRequest({
        bus,
        requestId: coalescedRequestId,
        sessionId: "drain-coalescing",
        requestClient: "discord",
        text: "coalesced second",
        raw: {
          authenticatedOrigin: {
            platform: "discord",
            userId: "user-b",
            messageRef: {
              platform: "discord",
              channelId: "drain-coalescing",
              messageId: "second-message",
            },
          },
        },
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
      await lifecycle.stop();
      await runner.stop();
      await requestMessageCache.stop();
      await pluginManager.destroy();
      await bus.close();
    }
  });
});
