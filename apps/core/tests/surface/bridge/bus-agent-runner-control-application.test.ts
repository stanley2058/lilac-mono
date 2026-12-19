import { describe, expect, it, spyOn } from "bun:test";
import path from "node:path";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createLilacBus } from "@stanley2058/lilac-event-bus";
import { parseCoreConfigV2ToUniversal } from "@stanley2058/lilac-utils";
import { jsonSchema, tool, type ToolSet } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { Panic, Result } from "better-result";
import { createMemoryBlobStore } from "@stanley2058/lilac-blob-storage";
import { AiSdkPiAgent, type AiSdkPiAgentOptions } from "@stanley2058/lilac-agent";
import { CustomCommandManager } from "../../../src/custom-commands/manager";
import { createCoreToolPluginManager, type CoreToolPluginManager } from "../../../src/plugins";
import { createRequestMessageCache } from "../../../src/tool-server/request-message-cache";
import { testDeliveriesRemainOpenOnPolicyStop } from "../../helpers/result-raw-bus";
import {
  scriptedModelConfig,
  FICTIONAL_OPENAI_MODELS,
  startBusAgentRunner,
  transcriptResultValue,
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
    ["before the first publication", 0],
    ["after a partial publication", 1],
  ] as const)(
    "resumes queued cancellation %s without duplicate lifecycle effects",
    async (_, failAfter) => {
      const config = parseCoreConfigV2ToUniversal({});
      config.models.main = { model: "openai/queued-cancellation-retry" };
      config.models.capability = FICTIONAL_OPENAI_MODELS;
      const rawBus = createInMemoryRawBus();
      testDeliveriesRemainOpenOnPolicyStop.add(rawBus);
      const bus = createLilacBus(rawBus);
      const requestMessageCache = createRequestMessageCache();
      const pluginManager = corePrimaryTestPluginManager();
      const activeStarted = deferred<void>();
      const releaseActive = deferred<void>();
      const runner = await startBusAgentRunner({
        bus,
        subscriptionId: `queued-cancellation-retry-${failAfter}`,
        reportFatalPanic: () => undefined,
        config,
        pluginManager,
        requestMessageCache,
        issueControlCapability: () => ({
          capability: "cancel-capability",
          principal: null,
        }),
        createAgent: (options) =>
          new AiSdkPiAgent({
            ...options,
            model: new MockLanguageModelV4({
              modelId: "queued-cancellation-retry",
              doStream: async () => {
                activeStarted.resolve(undefined);
                await releaseActive.promise;
                return level1TextStep("active complete");
              },
            }),
          }),
      });
      const sessionId = `queued-cancellation-${failAfter}`;
      const targetRequestIds = [`github:${sessionId}:target-a`, `github:${sessionId}:target-b`];
      const cancellationRequestId = `github:${sessionId}:cancel`;
      const lifecycles = await Promise.all(
        targetRequestIds.map((requestId) => observeRequestLifecycle(bus, requestId)),
      );
      try {
        await publishRunnerRequest({
          bus,
          requestId: `github:${sessionId}:active`,
          sessionId,
          text: "active",
        });
        await activeStarted.promise;
        for (const requestId of targetRequestIds) {
          await publishRunnerRequest({
            bus,
            requestId,
            sessionId,
            text: requestId,
            raw: { chainMessageIds: ["cancel-target"] },
          });
        }
        rawBus.failCancelledLifecycleAfter(failAfter);
        await publishRunnerRequest({
          bus,
          requestId: cancellationRequestId,
          sessionId,
          queue: "interrupt",
          text: "cancel queued",
          raw: { cancel: true, cancelQueued: true, messageId: "cancel-target" },
        });

        expect(requestMessageCache.snapshot(cancellationRequestId)?.parkedEventIds).toHaveLength(1);
        expect(
          targetRequestIds.map(
            (requestId) => requestMessageCache.snapshot(requestId)?.ownerCount ?? 0,
          ),
        ).toEqual(failAfter === 0 ? [1, 1] : [0, 1]);
        await rawBus.redeliverRequest(cancellationRequestId);
        for (const requestId of targetRequestIds) {
          expect(requestMessageCache.get(requestId)).toBeUndefined();
        }
        expect(requestMessageCache.get(cancellationRequestId)).toBeUndefined();
        expect(
          lifecycles.map((lifecycle) => lifecycle.states.filter((state) => state === "cancelled")),
        ).toEqual([["cancelled"], ["cancelled"]]);
      } finally {
        releaseActive.resolve(undefined);
        for (const lifecycle of lifecycles) await lifecycle.stop();
        await runner.stop();
        await requestMessageCache.stop();
        await pluginManager.destroy();
        await bus.close();
        testDeliveriesRemainOpenOnPolicyStop.delete(rawBus);
      }
    },
  );

  it.each([
    ["before the first cancellation publication", 0],
    ["after a partial cancellation publication", 1],
  ] as const)("resumes buffered absorption %s without reapplying control", async (_, failAfter) => {
    const config = parseCoreConfigV2ToUniversal({});
    config.models.main = { model: "openai/buffered-absorption-retry" };
    config.models.capability = FICTIONAL_OPENAI_MODELS;
    const rawBus = createInMemoryRawBus();
    testDeliveriesRemainOpenOnPolicyStop.add(rawBus);
    const bus = createLilacBus(rawBus);
    const requestMessageCache = createRequestMessageCache();
    const pluginManager = corePrimaryTestPluginManager();
    const activeStarted = deferred<void>();
    const releaseActive = deferred<void>();
    let steerCalls = 0;
    let modelCalls = 0;
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: `buffered-absorption-retry-${failAfter}`,
      reportFatalPanic: () => undefined,
      config,
      pluginManager,
      requestMessageCache,
      issueControlCapability: () => ({
        capability: "absorb-capability",
        principal: null,
      }),
      createAgent: (options) => {
        const agent = new AiSdkPiAgent({
          ...options,
          model: new MockLanguageModelV4({
            modelId: "buffered-absorption-retry",
            doStream: async () => {
              modelCalls += 1;
              if (modelCalls === 1) {
                activeStarted.resolve(undefined);
                await releaseActive.promise;
              }
              return level1TextStep("active complete");
            },
          }),
        });
        const steer = agent.steer.bind(agent);
        agent.steer = (message) => {
          steerCalls += 1;
          return steer(message);
        };
        return agent;
      },
    });
    const sessionId = `buffered-absorption-${failAfter}`;
    const activeRequestId = `github:${sessionId}:active`;
    const bufferedRequestIds = [`github:${sessionId}:buffer-a`, `github:${sessionId}:buffer-b`];
    const activeLifecycle = await observeRequestLifecycle(bus, activeRequestId);
    const bufferedLifecycles = await Promise.all(
      bufferedRequestIds.map((requestId) => observeRequestLifecycle(bus, requestId)),
    );
    try {
      await publishRunnerRequest({
        bus,
        requestId: activeRequestId,
        sessionId,
        text: "active",
      });
      await activeStarted.promise;
      for (const requestId of bufferedRequestIds) {
        await publishRunnerRequest({
          bus,
          requestId,
          sessionId,
          text: requestId,
          raw: { bufferedForActiveRequestId: activeRequestId },
        });
      }
      rawBus.failCancelledLifecycleAfter(failAfter);
      await publishRunnerRequest({
        bus,
        requestId: activeRequestId,
        sessionId,
        queue: "steer",
        text: "absorb",
      });

      expect(steerCalls).toBe(1);
      expect(requestMessageCache.snapshot(activeRequestId)?.parkedEventIds).toHaveLength(1);
      expect(
        bufferedRequestIds.map(
          (requestId) => requestMessageCache.snapshot(requestId)?.ownerCount ?? 0,
        ),
      ).toEqual(failAfter === 0 ? [1, 1] : [0, 1]);

      await rawBus.redeliverRequest(activeRequestId);
      expect(steerCalls).toBe(1);
      for (const requestId of bufferedRequestIds) {
        expect(requestMessageCache.get(requestId)).toBeUndefined();
      }
      expect(
        bufferedLifecycles.map((lifecycle) =>
          lifecycle.states.filter((state) => state === "cancelled"),
        ),
      ).toEqual([["cancelled"], ["cancelled"]]);

      releaseActive.resolve(undefined);
      await expect(activeLifecycle.terminal).resolves.toBe("resolved");
      await runner.waitForIdle();
      expect(requestMessageCache.get(activeRequestId)).toBeUndefined();
    } finally {
      releaseActive.resolve(undefined);
      await activeLifecycle.stop();
      for (const lifecycle of bufferedLifecycles) await lifecycle.stop();
      await runner.stop();
      await requestMessageCache.stop();
      await pluginManager.destroy();
      await bus.close();
      testDeliveriesRemainOpenOnPolicyStop.delete(rawBus);
    }
  });

  it("rolls back buffered reservations when control application fails before mutation", async () => {
    const config = parseCoreConfigV2ToUniversal({});
    config.models.main = { model: "openai/buffered-control-rollback" };
    config.models.capability = FICTIONAL_OPENAI_MODELS;
    const rawBus = createInMemoryRawBus();
    testDeliveriesRemainOpenOnPolicyStop.add(rawBus);
    const bus = createLilacBus(rawBus);
    const requestMessageCache = createRequestMessageCache();
    const pluginManager = corePrimaryTestPluginManager();
    const activeStarted = deferred<void>();
    const releaseActive = deferred<void>();
    let steerAttempts = 0;
    let appliedSteers = 0;
    let modelCalls = 0;
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "buffered-control-rollback",
      reportFatalPanic: () => undefined,
      config,
      pluginManager,
      requestMessageCache,
      issueControlCapability: () => ({
        capability: "rollback-capability",
        principal: null,
      }),
      createAgent: (options) => {
        const agent = new AiSdkPiAgent({
          ...options,
          model: new MockLanguageModelV4({
            modelId: "buffered-control-rollback",
            doStream: async () => {
              modelCalls += 1;
              if (modelCalls === 1) {
                activeStarted.resolve(undefined);
                await releaseActive.promise;
              }
              return level1TextStep("complete");
            },
          }),
        });
        const steer = agent.steer.bind(agent);
        agent.steer = (message) => {
          steerAttempts += 1;
          if (steerAttempts === 1) throw new Error("control rejected before mutation");
          const steeringId = steer(message);
          appliedSteers += 1;
          return steeringId;
        };
        return agent;
      },
    });
    const sessionId = "buffered-control-rollback";
    const activeRequestId = `github:${sessionId}:active`;
    const bufferedRequestId = `github:${sessionId}:buffered`;
    const activeLifecycle = await observeRequestLifecycle(bus, activeRequestId);
    const bufferedLifecycle = await observeRequestLifecycle(bus, bufferedRequestId);
    try {
      await publishRunnerRequest({
        bus,
        requestId: activeRequestId,
        sessionId,
        text: "active",
      });
      await activeStarted.promise;
      await publishRunnerRequest({
        bus,
        requestId: bufferedRequestId,
        sessionId,
        text: "buffered",
        raw: { bufferedForActiveRequestId: activeRequestId },
      });
      await publishRunnerRequest({
        bus,
        requestId: activeRequestId,
        sessionId,
        queue: "steer",
        text: "absorb",
      });

      expect({ steerAttempts, appliedSteers }).toEqual({
        steerAttempts: 1,
        appliedSteers: 0,
      });
      expect(requestMessageCache.snapshot(bufferedRequestId)?.ownerCount).toBe(1);
      await rawBus.redeliverRequest(activeRequestId);
      expect({ steerAttempts, appliedSteers }).toEqual({
        steerAttempts: 2,
        appliedSteers: 1,
      });
      expect(requestMessageCache.get(bufferedRequestId)).toBeUndefined();
      expect(bufferedLifecycle.states.filter((state) => state === "cancelled")).toEqual([
        "cancelled",
      ]);

      releaseActive.resolve(undefined);
      await expect(activeLifecycle.terminal).resolves.toBe("resolved");
    } finally {
      releaseActive.resolve(undefined);
      await activeLifecycle.stop();
      await bufferedLifecycle.stop();
      await runner.stop();
      await requestMessageCache.stop();
      await pluginManager.destroy();
      await bus.close();
      testDeliveriesRemainOpenOnPolicyStop.delete(rawBus);
    }
  });

  it.each([
    ["first then second", [0, 1]],
    ["second then first", [1, 0]],
  ] as const)("retains two same-request PEL entries when recovering %s", async (_, order) => {
    const config = parseCoreConfigV2ToUniversal({});
    config.models.main = { model: "openai/two-pel-recovery" };
    config.models.capability = FICTIONAL_OPENAI_MODELS;
    const rawBus = createInMemoryRawBus();
    testDeliveriesRemainOpenOnPolicyStop.add(rawBus);
    const bus = createLilacBus(rawBus);
    const requestMessageCache = createRequestMessageCache();
    const pluginManager = corePrimaryTestPluginManager();
    const activeStarted = deferred<void>();
    const releaseActive = deferred<void>();
    const seenEventIds = new Set<string>();
    let modelCalls = 0;
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: `two-pel-recovery-${order.join("-")}`,
      reportFatalPanic: () => undefined,
      config,
      pluginManager,
      requestMessageCache,
      beforeRequestIntake: (message) => {
        if (seenEventIds.has(message.id)) return;
        seenEventIds.add(message.id);
        throw new Error("park each initial delivery");
      },
      issueControlCapability: () => ({
        capability: "two-pel-capability",
        principal: null,
      }),
      createAgent: (options) =>
        new AiSdkPiAgent({
          ...options,
          model: new MockLanguageModelV4({
            modelId: "two-pel-recovery",
            doStream: async () => {
              modelCalls += 1;
              if (modelCalls === 1) {
                activeStarted.resolve(undefined);
                await releaseActive.promise;
              }
              return level1TextStep("recovered");
            },
          }),
        }),
    });
    const sessionId = `two-pel-${order.join("-")}`;
    const requestId = `github:${sessionId}:request`;
    const lifecycle = await observeRequestLifecycle(bus, requestId);
    try {
      await publishRunnerRequest({
        bus,
        requestId,
        sessionId,
        text: "first",
      });
      await publishRunnerRequest({
        bus,
        requestId,
        sessionId,
        text: "second",
      });
      const eventIds = rawBus.requestEventIds(requestId);
      expect(eventIds).toHaveLength(2);
      expect(requestMessageCache.snapshot(requestId)).toMatchObject({
        ownerCount: 0,
        eventIdCount: 2,
      });

      await rawBus.redeliverRequestEvent(eventIds[order[0]]!);
      await activeStarted.promise;
      expect(requestMessageCache.snapshot(requestId)).toMatchObject({
        ownerCount: 1,
        eventIdCount: 1,
        parkedEventIds: [eventIds[order[1]]],
      });
      await rawBus.redeliverRequestEvent(eventIds[order[1]]!);
      expect(requestMessageCache.snapshot(requestId)).toMatchObject({
        ownerCount: 1,
        eventIdCount: 0,
        parkedEventIds: [],
      });

      releaseActive.resolve(undefined);
      await expect(lifecycle.terminal).resolves.toBe("resolved");
      await runner.waitForIdle();
      expect(requestMessageCache.get(requestId)).toBeUndefined();
    } finally {
      releaseActive.resolve(undefined);
      await lifecycle.stop();
      await runner.stop();
      await requestMessageCache.stop();
      await pluginManager.destroy();
      await bus.close();
      testDeliveriesRemainOpenOnPolicyStop.delete(rawBus);
    }
  });

  it.each([
    ["an ordinary Error", () => new Error("capability expiration failed")],
    ["a Panic", () => new Panic({ message: "capability expiration invariant failed" })],
  ] as const)(
    "propagates custom command Panic when terminal cleanup throws %s",
    async (_, cause) => {
      const config = parseCoreConfigV2ToUniversal({});
      const dataDir = await mkdtemp(path.join(tmpdir(), "lilac-runner-custom-panic-"));
      const commandDir = path.join(dataDir, "cmds", "panic");
      const commandStarted = deferred<void>();
      const releaseCommand = deferred<void>();
      await mkdir(commandDir, { recursive: true });
      await writeFile(
        path.join(commandDir, "def.json"),
        JSON.stringify({ name: "panic", description: "Raise a test Panic" }),
        "utf8",
      );
      await writeFile(
        path.join(commandDir, "index.ts"),
        "export async function execute() { return { type: 'json', value: null }; }\n",
        "utf8",
      );
      const customCommands = new CustomCommandManager(dataDir);
      const customCommandsInit = await customCommands.init();
      if (customCommandsInit.status === "error") throw customCommandsInit.error;
      customCommands.execute = async (input) => {
        commandStarted.resolve(undefined);
        await releaseCommand.promise;
        throw input.args[0];
      };
      const pluginManager = corePrimaryTestPluginManager();
      const bus = createLilacBus(createInMemoryRawBus());
      let nextWorkStarts = 0;
      const cleanupFailure = cause();
      const fatalPanicReported = deferred<Panic>();
      const runner = await startBusAgentRunner({
        bus,
        subscriptionId: "production-custom-command-panic",
        reportFatalPanic: fatalPanicReported.resolve,
        config,
        pluginManager,
        customCommands,
        issueControlCapability: () => ({
          capability: "test-capability",
          principal: null,
        }),
        expireControlCapability: () => {
          throw cleanupFailure;
        },
        createAgent: () => {
          nextWorkStarts += 1;
          throw new Error("custom command Panic must stop before agent creation");
        },
      });
      const requestId = "github:custom-panic:request";
      const queuedRequestId = "github:custom-panic:queued";
      const lifecycle = await observeRequestLifecycle(bus, requestId);
      const queuedLifecycle = await observeRequestLifecycle(bus, queuedRequestId);
      const panic = new Panic({ message: "custom command invariant failed" });

      try {
        await publishRunnerRequest({
          bus,
          requestId,
          sessionId: "custom-panic",
          text: "/lilac:panic",
          raw: {
            customCommand: {
              name: "panic",
              args: [panic],
              text: "/lilac:panic",
              source: "text",
            },
          },
        });
        expect(runner.isSessionBusy("custom-panic")).toBe(true);
        expect(
          await Promise.race([
            commandStarted.promise.then(() => "command-started" as const),
            lifecycle.terminal,
          ]),
        ).toBe("command-started");
        await publishRunnerRequest({
          bus,
          requestId: queuedRequestId,
          sessionId: "custom-panic",
          text: "must not start",
        });
        expect(queuedLifecycle.states).toEqual(["queued"]);

        const rejectionObserved = runner.waitForIdle().then(
          () => null,
          (error: unknown) => error,
        );
        releaseCommand.resolve(undefined);
        expect(await rejectionObserved).toBe(panic);
        expect(await fatalPanicReported.promise).toBe(panic);
        const cleanupOperations = runner.getTerminalCleanupOperations();
        const cleanupResults = await Promise.all(
          cleanupOperations.map(({ operation }) =>
            operation.then(
              () => null,
              (error: unknown) => error,
            ),
          ),
        );
        expect(cleanupOperations.map(({ label }) => label)).toEqual([
          "control-capability-expire",
          "run-idle-watchdog-stop",
          "agent-unsubscribe",
          "compaction-unsubscribe",
          "output-publisher-drain",
        ]);
        expect(cleanupResults).toEqual([cleanupFailure, null, null, null, null]);
        expect(lifecycle.states).toEqual(["running"]);
        expect(queuedLifecycle.states).toEqual(["queued"]);
        expect(nextWorkStarts).toBe(0);
        await expect(
          publishRunnerRequest({
            bus,
            requestId: "github:custom-panic:after-defect",
            sessionId: "custom-panic",
            text: "must be rejected",
          }),
        ).rejects.toBe(panic);
      } finally {
        releaseCommand.resolve(undefined);
        await lifecycle.stop();
        await queuedLifecycle.stop();
        await runner.stop().catch((cause: unknown) => {
          expect(cause).toBe(panic);
        });
        await pluginManager.destroy();
        await bus.close();
        await rm(dataDir, { recursive: true, force: true });
      }
    },
  );

  it("latches the active model, applies an unqualified follow-up, and queues an explicit change", async () => {
    const config = parseCoreConfigV2ToUniversal({});
    config.models.main = { model: "openai/initial" };
    config.models.capability = FICTIONAL_OPENAI_MODELS;
    config.models.def = {
      active: { model: "openai/active", agentCanSelect: true },
      other: { model: "openai/other", agentCanSelect: true },
    };
    const bus = createLilacBus(createInMemoryRawBus());
    const requestMessageCache = createRequestMessageCache();
    const requestContexts: Array<
      Parameters<CoreToolPluginManager["buildLevel1ToolsetResult"]>[0]["requestContext"]
    > = [];
    const pluginManager = corePrimaryTestPluginManager((context) => requestContexts.push(context));
    const firstCallStarted = deferred<void>();
    const releaseFirstCall = deferred<void>();
    const createdSpecs: string[] = [];
    const capabilityInputs: Array<
      Parameters<
        NonNullable<Parameters<typeof startBusAgentRunner>[0]["issueControlCapability"]>
      >[0]
    > = [];
    let activeCalls = 0;
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "production-model-latch",
      reportFatalPanic: () => undefined,
      config,
      pluginManager,
      requestMessageCache,
      resolveDiscordSessionContext: (sessionId) => ({
        parentChannelId: sessionId,
        guildId: null,
      }),
      issueControlCapability: (input) => {
        capabilityInputs.push(input);
        return {
          capability: "test-capability",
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
      createAgent: (options: AiSdkPiAgentOptions<ToolSet>) => {
        const spec = options.modelSpecifier ?? "unknown";
        createdSpecs.push(spec);
        const model = new MockLanguageModelV4({
          modelId: spec,
          doStream: async () => {
            if (spec === "openai/active") {
              activeCalls += 1;
              if (activeCalls === 1) {
                firstCallStarted.resolve(undefined);
                await releaseFirstCall.promise;
              }
            }
            return level1TextStep(`${spec} response`);
          },
        });
        return new AiSdkPiAgent({ ...options, model });
      },
    });
    const requestId = "github:session:model-latch";
    const changedRequestId = "github:session:changed-message";
    const activeLifecycle = await observeRequestLifecycle(bus, requestId);
    const changedLifecycle = await observeRequestLifecycle(bus, changedRequestId);

    await publishRunnerRequest({
      bus,
      requestId,
      sessionId: "session",
      text: "first",
      modelOverride: "active",
      raw: {
        authenticatedOrigin: {
          platform: "github",
          userId: "user-1",
          messageRef: {
            platform: "github",
            channelId: "session",
            messageId: "changed-message",
          },
        },
      },
    });
    expect(
      await Promise.race([
        firstCallStarted.promise.then(() => "model-started" as const),
        activeLifecycle.terminal,
      ]),
    ).toBe("model-started");
    await publishRunnerRequest({
      bus,
      requestId,
      sessionId: "session",
      queue: "followUp",
      text: "same model",
    });
    await publishRunnerRequest({
      bus,
      requestId,
      sessionId: "session",
      queue: "followUp",
      text: "change model",
      modelOverride: "other",
      raw: {
        authenticatedOrigin: {
          platform: "github",
          userId: "user-1",
          messageRef: {
            platform: "github",
            channelId: "session",
            messageId: "changed-message",
          },
        },
      },
    });
    expect(changedLifecycle.states).toContain("queued");

    releaseFirstCall.resolve(undefined);
    await expect(activeLifecycle.terminal).resolves.toBe("resolved");
    await expect(changedLifecycle.terminal).resolves.toBe("resolved");
    expect(activeCalls).toBe(2);
    expect(createdSpecs).toEqual(["openai/active", "openai/other"]);
    expect(requestContexts).toHaveLength(2);
    expect(requestContexts[1]).toMatchObject({
      requestId: changedRequestId,
      safetyMode: "trusted",
      requestInitiator: { platform: "github", userId: "user-1" },
      requestInitiatorSessionId: "session",
    });
    expect(capabilityInputs).toHaveLength(2);
    expect(capabilityInputs[0]?.authenticatedOrigin?.messageRef).toMatchObject({
      messageId: "changed-message",
    });
    expect(capabilityInputs[1]).toMatchObject({
      requestId: changedRequestId,
      authenticatedOrigin: {
        platform: "github",
        userId: "user-1",
        sessionRef: { platform: "github", channelId: "session" },
      },
      verifiedIngress: false,
    });
    expect(capabilityInputs[1]?.authenticatedOrigin?.messageRef).toBeUndefined();

    await activeLifecycle.stop();
    await changedLifecycle.stop();
    await runner.stop();
    await requestMessageCache.stop();
    await pluginManager.destroy();
    await bus.close();
  });

  it("rolls back a distinct model alias when queued lifecycle publication fails", async () => {
    const config = parseCoreConfigV2ToUniversal({});
    config.models.main = { model: "openai/initial" };
    config.models.capability = FICTIONAL_OPENAI_MODELS;
    config.models.def = {
      active: { model: "openai/active", agentCanSelect: true },
      other: { model: "openai/other", agentCanSelect: true },
    };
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
      subscriptionId: "model-alias-rollback",
      reportFatalPanic: () => undefined,
      config,
      pluginManager,
      requestMessageCache,
      issueControlCapability: () => ({
        capability: "alias-rollback",
        principal: null,
      }),
      createAgent: (options) =>
        new AiSdkPiAgent({
          ...options,
          model: new MockLanguageModelV4({
            modelId: options.modelSpecifier ?? "unknown",
            doStream: async () => {
              modelCalls += 1;
              if (modelCalls === 1) {
                firstStarted.resolve(undefined);
                await releaseFirst.promise;
              } else {
                secondStarted.resolve(undefined);
              }
              return level1TextStep("alias rollback complete");
            },
          }),
        }),
    });
    const requestId = "github:rollback-session:source";
    const aliasRequestId = "github:rollback-session:changed-message";
    const raw = {
      authenticatedOrigin: {
        platform: "github" as const,
        userId: "user-1",
        messageRef: {
          platform: "github" as const,
          channelId: "rollback-session",
          messageId: "changed-message",
        },
      },
    };
    try {
      await publishRunnerRequest({
        bus,
        requestId,
        sessionId: "rollback-session",
        text: "first",
        modelOverride: "active",
        raw,
      });
      await firstStarted.promise;
      rawBus.failNextQueuedLifecycle();
      await publishRunnerRequest({
        bus,
        requestId,
        sessionId: "rollback-session",
        queue: "followUp",
        text: "change",
        modelOverride: "other",
        raw,
      });
      expect(requestMessageCache.get(aliasRequestId)).toBeUndefined();
      expect(requestMessageCache.snapshot(requestId)).toMatchObject({
        ownerCount: 1,
        parkedEventIds: [expect.any(String)],
      });

      await rawBus.redeliverRequest(requestId);
      expect(requestMessageCache.snapshot(aliasRequestId)?.ownerCount).toBe(1);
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

  it.each([
    {
      platform: "discord" as const,
      requestId: "discord:self-alias-channel:self-alias-message",
      sessionId: "self-alias-channel",
    },
    {
      platform: "github" as const,
      requestId: "github:owner/repo#1:42",
      sessionId: "owner/repo#1",
    },
  ])(
    "retains canonical $platform self-alias ownership through the queued run",
    async (testCase) => {
      const config = parseCoreConfigV2ToUniversal({});
      config.models.main = { model: "openai/initial" };
      config.models.capability = FICTIONAL_OPENAI_MODELS;
      config.models.def = {
        active: { model: "openai/active", agentCanSelect: true },
        other: { model: "openai/other", agentCanSelect: true },
      };
      const bus = createLilacBus(createInMemoryRawBus());
      const requestMessageCache = createRequestMessageCache();
      const contexts: Array<
        Parameters<CoreToolPluginManager["buildLevel1ToolsetResult"]>[0]["requestContext"]
      > = [];
      const pluginManager = corePrimaryTestPluginManager((context) => contexts.push(context));
      const firstStarted = deferred<void>();
      const releaseFirst = deferred<void>();
      const secondStarted = deferred<void>();
      const raw =
        testCase.platform === "discord"
          ? {
              authenticatedOrigin: {
                platform: "discord" as const,
                userId: "self-alias-user",
                messageRef: {
                  platform: "discord" as const,
                  channelId: testCase.sessionId,
                  messageId: "self-alias-message",
                },
              },
            }
          : {
              authenticatedActor: {
                platform: "github" as const,
                userId: "self-alias-user",
              },
              authenticatedOrigin: {
                platform: "github" as const,
                userId: "self-alias-user",
                messageRef: {
                  platform: "github" as const,
                  channelId: testCase.sessionId,
                  messageId: "42",
                },
              },
              github: {
                repoFullName: "owner/repo",
                issueNumber: 1,
                trigger: { kind: "comment" as const, commentId: 42 },
              },
            };
      const runner = await startBusAgentRunner({
        bus,
        subscriptionId: `self-alias-${testCase.platform}`,
        reportFatalPanic: () => undefined,
        config,
        pluginManager,
        requestMessageCache,
        resolveDiscordSessionContext: (sessionId) => ({
          parentChannelId: sessionId,
          guildId: null,
        }),
        issueControlCapability: (input) => ({
          capability: `self-alias-${testCase.platform}`,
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
              modelId: options.modelSpecifier ?? "unknown",
              doStream: async () => {
                if (options.modelSpecifier === "openai/active") {
                  firstStarted.resolve(undefined);
                  await releaseFirst.promise;
                } else {
                  secondStarted.resolve(undefined);
                }
                return level1TextStep("self alias complete");
              },
            }),
          }),
      });
      try {
        await publishRunnerRequest({
          bus,
          requestId: testCase.requestId,
          sessionId: testCase.sessionId,
          requestClient: testCase.platform,
          text: "first",
          modelOverride: "active",
          raw,
        });
        await firstStarted.promise;
        await publishRunnerRequest({
          bus,
          requestId: testCase.requestId,
          sessionId: testCase.sessionId,
          requestClient: testCase.platform,
          queue: "followUp",
          text: "change model",
          modelOverride: "other",
          raw,
        });
        expect(requestMessageCache.snapshot(testCase.requestId)?.ownerCount).toBe(2);
        releaseFirst.resolve(undefined);
        await secondStarted.promise;
        expect(requestMessageCache.getOrigin(testCase.requestId)).toBeDefined();
        expect(requestMessageCache.get(testCase.requestId)).toBeDefined();
        await runner.waitForIdle();
        expect(contexts).toHaveLength(2);
        expect(contexts[1]).toMatchObject({
          requestId: testCase.requestId,
          safetyMode: "trusted",
          requestInitiator: {
            platform: testCase.platform,
            userId: "self-alias-user",
          },
          requestInitiatorSessionId: testCase.sessionId,
        });
      } finally {
        releaseFirst.resolve(undefined);
        await runner.stop();
        await requestMessageCache.stop();
        await pluginManager.destroy();
        await bus.close();
      }
    },
  );

  it("cancels an active model call after the running lifecycle transition", async () => {
    const config = parseCoreConfigV2ToUniversal({});
    config.models.main = { model: "openai/cancellable" };
    config.models.capability = FICTIONAL_OPENAI_MODELS;
    const dataDir = await mkdtemp(path.join(tmpdir(), "lilac-runner-cancel-"));
    const pluginManager = createCoreToolPluginManager({
      runtime: { config },
      dataDir,
    });
    const bus = createLilacBus(createInMemoryRawBus());
    const modelCallStarted = deferred<void>();
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "production-cancel",
      reportFatalPanic: () => undefined,
      config,
      pluginManager,
      issueControlCapability: () => ({
        capability: "test-capability",
        principal: null,
      }),
      createAgent: (options) =>
        new AiSdkPiAgent({
          ...options,
          model: new MockLanguageModelV4({
            modelId: "cancellable",
            doStream: async ({ abortSignal }) => {
              modelCallStarted.resolve(undefined);
              await new Promise<void>((resolve) => {
                abortSignal?.addEventListener("abort", () => resolve(), {
                  once: true,
                });
              });
              throw Object.assign(new Error("cancelled"), {
                name: "AbortError",
              });
            },
          }),
        }),
    });
    const requestId = "github:cancel-session:request";
    const lifecycle = await observeRequestLifecycle(bus, requestId);

    await publishRunnerRequest({
      bus,
      requestId,
      sessionId: "cancel-session",
      text: "start",
    });
    expect(
      await Promise.race([
        modelCallStarted.promise.then(() => "model-started" as const),
        lifecycle.terminal,
      ]),
    ).toBe("model-started");
    await publishRunnerRequest({
      bus,
      requestId,
      sessionId: "cancel-session",
      queue: "interrupt",
      text: "cancel",
      raw: { cancel: true },
    });

    await expect(lifecycle.terminal).resolves.toBe("cancelled");
    expect(lifecycle.states[0]).toBe("running");
    expect(lifecycle.states.at(-1)).toBe("cancelled");

    await lifecycle.stop();
    await runner.stop();
    await pluginManager.destroy();
    await bus.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  it("advances the live agent to the configured fallback transport", async () => {
    const config = parseCoreConfigV2ToUniversal({});
    config.models.main = {
      model: "openai/primary",
      fallback: ["openai/fallback"],
    };
    config.models.capability = FICTIONAL_OPENAI_MODELS;
    config.agent.retry = {
      enabled: false,
      maxRetries: 0,
      baseDelayMs: 0,
      maxDelayMs: 0,
    };
    const dataDir = await mkdtemp(path.join(tmpdir(), "lilac-runner-fallback-"));
    const pluginManager = createCoreToolPluginManager({
      runtime: { config },
      dataDir,
    });
    const bus = createLilacBus(createInMemoryRawBus());
    const switchedSpecs: Array<string | undefined> = [];
    const bindingContexts: unknown[] = [];
    const toolContexts: unknown[] = [];
    const buildToolset = pluginManager.buildLevel1ToolsetResult.bind(pluginManager);
    spyOn(pluginManager, "buildLevel1ToolsetResult").mockImplementation(async (input) => {
      bindingContexts.push(input.requestContext);
      const built = await buildToolset(input);
      return built.map((toolset) => ({
        ...toolset,
        tools: {
          ...toolset.tools,
          bash: tool({
            inputSchema: jsonSchema<Record<string, never>>({ type: "object", properties: {} }),
            execute: (_input, options) => {
              toolContexts.push(options.context);
              return "ok";
            },
          }),
        },
      }));
    });
    let fallbackCalls = 0;
    const successModel = new MockLanguageModelV4({
      modelId: "fallback",
      doStream: async () => {
        fallbackCalls += 1;
        return fallbackCalls === 1
          ? level1ToolCallStep([{ toolCallId: "fallback-context", toolName: "bash" }])
          : level1TextStep("fallback response");
      },
    });
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "production-fallback",
      reportFatalPanic: () => undefined,
      config,
      pluginManager,
      issueControlCapability: () => ({
        capability: "test-capability",
        principal: null,
      }),
      createAgent: (options) => {
        const agent = new AiSdkPiAgent({
          ...options,
          model: new MockLanguageModelV4({
            modelId: "primary",
            doStream: async () => {
              throw Object.assign(new Error("connection reset"), {
                code: "ECONNRESET",
              });
            },
          }),
        });
        const setModel = agent.setModel.bind(agent);
        agent.setModel = (_model, providerOptions, modelSpecifier, reasoning) => {
          switchedSpecs.push(modelSpecifier);
          setModel(successModel, providerOptions, modelSpecifier, reasoning);
        };
        return agent;
      },
    });
    const requestId = "github:fallback-session:request";
    const lifecycle = await observeRequestLifecycle(bus, requestId);

    await publishRunnerRequest({
      bus,
      requestId,
      sessionId: "fallback-session",
      text: "start",
    });

    expect({
      terminal: await lifecycle.terminal,
      details: lifecycle.details,
    }).toEqual({
      terminal: "resolved",
      details: [undefined, undefined],
    });
    expect(switchedSpecs).toEqual(["openai/fallback"]);
    expect(bindingContexts).toHaveLength(2);
    expect(toolContexts).toHaveLength(1);
    expect(toolContexts[0]).toBe(bindingContexts[1]);
    expect(toolContexts[0]).toMatchObject({
      requestId,
      sessionId: "fallback-session",
      safetyMode: "trusted",
      metadata: { controlCapability: "test-capability", onActivity: expect.any(Function) },
    });

    await lifecycle.stop();
    await runner.stop();
    await pluginManager.destroy();
    await bus.close();
    await rm(dataDir, { recursive: true, force: true });
  });
});

describe("native execution runner controls", () => {
  it("cancels the native model and waits for terminal cleanup before returning", async () => {
    const bus = createLilacBus(createInMemoryRawBus());
    const pluginManager = corePrimaryTestPluginManager();
    const started = deferred<void>();
    const requestId = "native:cancel:test";
    const requestDeliveryId = crypto.randomUUID();
    const lifecycle = await observeRequestLifecycle(bus, requestId);
    const contexts: unknown[] = [];
    const runner = await startBusAgentRunner({
      bus,
      blobStore: transcriptResultValue(await createMemoryBlobStore()),
      pluginManager,
      config: scriptedModelConfig(),
      subscriptionId: "native-cancel-control",
      reportFatalPanic: (panic) => {
        throw panic;
      },
      nativeExecution: {
        validate: () => Result.ok({ safetyMode: "restricted" }),
        settled: async () => Result.ok(undefined),
      },
      issueControlCapability: (input) => {
        contexts.push(input);
        return { capability: "native-test", principal: null };
      },
      createAgent: (options) =>
        new AiSdkPiAgent({
          ...options,
          model: new MockLanguageModelV4({
            modelId: "cancellable-native",
            doStream: async ({ abortSignal }) => {
              started.resolve(undefined);
              await new Promise<void>((resolve) => {
                abortSignal?.addEventListener("abort", () => resolve(), { once: true });
              });
              throw Object.assign(new Error("cancelled"), { name: "AbortError" });
            },
          }),
        }),
    });
    try {
      await publishRunnerRequest({
        bus,
        requestId,
        requestDeliveryId,
        sessionId: "native:cancel",
        requestClient: "native",
        text: "start",
        raw: {
          native: {
            requestId,
            requestDeliveryId,
            threadId: "cancel",
            authorUserId: "participant",
            starterUserId: "starter",
            turnId: "turn",
            inputId: "input",
            historyGeneration: 0,
          },
          authenticatedActor: { platform: "native", userId: "starter" },
          authenticatedOrigin: {
            platform: "native",
            userId: "starter",
            messageRef: { platform: "native", channelId: "cancel", messageId: "test" },
          },
        },
      });
      expect(await Promise.race([started.promise.then(() => "started"), lifecycle.terminal])).toBe(
        "started",
      );
      transcriptResultValue(await runner.cancelNativeSession("native:cancel"));
      expect(await lifecycle.terminal).toBe("cancelled");
      expect(runner.getActiveLevel1Work()).toEqual([]);
      expect(contexts).toEqual([
        expect.objectContaining({
          safetyMode: "restricted",
          authenticatedOrigin: expect.objectContaining({ userId: "starter" }),
        }),
      ]);
    } finally {
      await lifecycle.stop();
      await runner.stop();
      await pluginManager.destroy();
      await bus.close();
    }
  });
});
