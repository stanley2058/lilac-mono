import { executeAiSdkModelCall } from "@stanley2058/lilac-agent/adapters/ai-sdk/model-call";
import {
  migratedTranscriptDb,
  TemporaryTranscriptStore,
} from "../../../../../packages/transcript/tests/helpers/migrated-transcript-db";
import {
  createNativeOutputPublisher,
  NativeOutputPublishFailed,
  type NativeOutputEvent,
} from "@stanley2058/lilac-surface-native/output";
import { describe, expect, it, spyOn } from "bun:test";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  createLilacBus,
  lilacEventTypes,
  outReqTopic,
  type StoredMessageV1,
} from "@stanley2058/lilac-event-bus";
import { parseCoreConfigV2ToUniversal } from "@stanley2058/lilac-utils";
import { jsonSchema, tool, type ModelMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { Result } from "better-result";
import { createMemoryBlobStore, type BlobStore } from "@stanley2058/lilac-blob-storage";
import {
  AiSdkPiAgent,
  buildGeneratedMessage,
  INTERRUPTED_TOOL_CALL_ERROR,
} from "@stanley2058/lilac-agent";
import {
  type ClaudeNativeAttemptObservation,
  type ClaudeNativeSessionStart,
} from "@stanley2058/lilac-claude-code-bridge";
import { type BusAgentRunnerRequestDelivery } from "../../../src/surface/bridge/bus-agent-runner";
import { type CoreToolPluginManager } from "../../../src/plugins";
import {
  CORE_SURFACE_PROJECTION_FORMAT_VERSION,
  SqliteTranscriptStore,
} from "@stanley2058/lilac-transcript/transcript-store";
import { hashCanonicalStoredMessagesV2 } from "@stanley2058/lilac-transcript/transcript-persistence-codec";
import { projectStoredMessagesV1 } from "@stanley2058/lilac-transcript/stored-message-materialization";
import { createRequestMessageCache } from "../../../src/tool-server/request-message-cache";
import {
  AgentRunJournalConflict,
  AgentRunJournalSqliteFailure,
  type AgentRunCheckpointV1,
  type AgentRunRecoveryHead,
} from "@stanley2058/lilac-request-delivery/agent-run-journal";
import {
  RequestDeliveryCoordinator,
  SqliteRequestDeliveryStore,
  coreRequestDeliveryCodecs,
  createCoreRequestDeliveryAdmission,
} from "@stanley2058/lilac-request-delivery";
import type { AuthenticatedSurfaceOrigin } from "@stanley2058/lilac-surface-contracts/types";
import { HEARTBEAT_SESSION_ID } from "@stanley2058/lilac-surface-contracts/heartbeat-session";
import { testDeliveriesRemainOpenOnPolicyStop } from "../../../../../packages/event-bus/tests/helpers/result-raw-bus";
import {
  type RunnerParams,
  scriptedAgent,
  startScriptedRunner,
  temporaryTranscriptStore,
  throwPanic,
  scriptedModelConfig,
  FICTIONAL_OPENAI_MODELS,
  TEST_BLOB_STORE,
  startBusAgentRunner,
  transcriptResultValue,
  attemptMutationValue,
  buildCoreLineageManifestV2,
  getRequestTranscript,
  level1PhasedTextStep,
  level1TestToolset,
  level1TextAndToolCallStep,
  level1TextStep,
  level1ToolCallStep,
  level1OfferedToolNames,
  createInMemoryRawBus,
  deferred,
  observeRequestLifecycle,
  publishRunnerRequest,
  acceptedRunnerDelivery,
  corePrimaryTestPluginManager,
  admitPrimarySurface,
  extendPrimaryManifest,
} from "./bus-agent-runner-test-support";
import { useTestBlobStore } from "./bus-agent-runner-test-support";

useTestBlobStore();

type TestJournal = NonNullable<RunnerParams["agentRunJournal"]>;

function openRequestDelivery(blobStore: BlobStore = TEST_BLOB_STORE) {
  const store = new SqliteRequestDeliveryStore({
    dbPath: ":memory:",
    codecs: coreRequestDeliveryCodecs,
  });
  const requestDelivery = new RequestDeliveryCoordinator({
    store,
    blobStore,
    admission: createCoreRequestDeliveryAdmission(blobStore),
  });
  return { store, requestDelivery };
}

type TestDeliveryStore = ReturnType<typeof openRequestDelivery>["store"];
type PreparedRequest = Parameters<TestDeliveryStore["prepare"]>[0];

function prepareGithubRequest(
  store: TestDeliveryStore,
  input: {
    requestDeliveryId: string;
    requestId: string;
    sessionId: string;
    queue?: "prompt" | "steer";
    messages: PreparedRequest["envelope"]["data"]["messages"];
    raw?: unknown;
    inputHandles?: PreparedRequest["inputHandles"];
    createdAt?: number;
  },
) {
  transcriptResultValue(
    store.prepare({
      requestDeliveryId: input.requestDeliveryId,
      requestId: input.requestId,
      envelope: {
        headers: {
          request_id: input.requestId,
          session_id: input.sessionId,
          request_client: "github",
        },
        data: {
          requestDeliveryId: input.requestDeliveryId,
          queue: input.queue ?? "prompt",
          messages: input.messages,
          ...(input.raw === undefined ? {} : { raw: input.raw }),
        },
      },
      inputHandles: input.inputHandles ?? [],
      createdAt: input.createdAt ?? 1,
    }),
  );
}

const openJournalRun: TestJournal["openRun"] = (owner) =>
  Result.ok({
    runId: owner.requestDeliveryId,
    requestId: owner.requestId,
    sessionId: owner.sessionId,
    sequence: 1,
  });

const advanceJournal = (handle: AgentRunRecoveryHead["handle"]) =>
  Result.ok({ ...handle, sequence: handle.sequence + 1 });

function testJournal(overrides: Partial<TestJournal> = {}): TestJournal {
  return {
    openRun: openJournalRun,
    writeCheckpoint: advanceJournal,
    markTerminal: advanceJournal,
    resetRun: () => Result.ok(undefined),
    removeReconciled: () => Result.ok(undefined),
    ...overrides,
  };
}

function activeRecoveryHead(
  accepted: ReturnType<typeof acceptedRunnerDelivery>,
  sequence: number,
  checkpoints: Pick<AgentRunRecoveryHead, "checkpoint" | "previousCheckpoint">,
): AgentRunRecoveryHead {
  return {
    handle: {
      runId: accepted.requestDeliveryId,
      requestId: accepted.requestId,
      sessionId: accepted.work.sessionId,
      sequence,
    },
    state: "active",
    createdAt: 1,
    updatedAt: sequence,
    ...checkpoints,
  };
}

function idleLiveParentBridge(close: () => Promise<void>) {
  return {
    registerParent: () => ({
      ready: Promise.resolve(),
      snapshot: () => ({
        signalVersion: 0,
        hasPendingCompletions: false,
        hasOutstandingRuns: false,
      }),
      waitForSignalSince: async () => undefined,
      listPendingIdentities: () => [],
      listPendingSettledAsync: async () => [],
      acknowledge: async () => undefined,
      isPending: () => false,
      clearMaterializationFailure: () => undefined,
      recordMaterializationFailure: () => 0,
      cancelAll: async () => undefined,
      close,
    }),
  } as unknown as NonNullable<RunnerParams["workflowLiveParentBridge"]>;
}

describe("durable accepted runner recovery", () => {
  it.each([false, true])(
    "releases toolset ownership after run completion, cancelled during build=%s",
    async (cancelDuringBuild) => {
      const bus = createLilacBus(createInMemoryRawBus());
      const config = parseCoreConfigV2ToUniversal({});
      config.models.main = { model: "openai/toolset-release" };
      config.models.capability = FICTIONAL_OPENAI_MODELS;
      const buildStarted = deferred<void>();
      const finishBuild = deferred<void>();
      const released = deferred<void>();
      let releases = 0;
      let modelCalls = 0;
      const toolset = {
        ...level1TestToolset(),
        release: async () => {
          releases += 1;
          released.resolve(undefined);
          return Result.ok(undefined);
        },
      };
      const pluginManager = corePrimaryTestPluginManager(undefined, toolset);
      pluginManager.buildLevel1ToolsetResult = async () => {
        buildStarted.resolve(undefined);
        if (cancelDuringBuild) await finishBuild.promise;
        return Result.ok(toolset);
      };
      const runner = await startBusAgentRunner({
        bus,
        config,
        pluginManager,
        subscriptionId: "toolset-release",
        reportFatalPanic: throwPanic,
        issueControlCapability: () => ({ capability: "toolset-release", principal: null }),
        createAgent: scriptedAgent("toolset-release", async () => {
          modelCalls += 1;
          expect(releases).toBe(0);
          return level1TextStep("finished");
        }),
      });
      const request = {
        bus,
        requestId: "github:toolset-release:request",
        sessionId: "toolset-release",
        text: "hold toolset ownership",
      };
      try {
        await publishRunnerRequest(request);
        await buildStarted.promise;
        if (cancelDuringBuild) {
          await publishRunnerRequest({
            ...request,
            queue: "interrupt",
            messages: [],
            raw: { cancel: true },
          });
          await runner.waitForIdle();
          expect(releases).toBe(0);
          finishBuild.resolve(undefined);
        }
        await released.promise;
        await runner.waitForIdle();
        expect(releases).toBe(1);
        expect(modelCalls).toBe(cancelDuringBuild ? 0 : 1);
      } finally {
        finishBuild.resolve(undefined);
        await runner.stop();
        await pluginManager.destroy();
        await bus.close();
      }
    },
  );
  it.each(["register", "ready", "terminalize"] as const)(
    "settles preparation failure at parent %s and starts the next session request",
    async (failureStage) => {
      const bus = createLilacBus(createInMemoryRawBus());
      const pluginManager = corePrimaryTestPluginManager();
      let registrations = 0;
      let closes = 0;
      const terminalized: string[] = [];
      const settled: string[] = [];
      const workflowLiveParentBridge = {
        registerParent: () => {
          registrations += 1;
          if (failureStage !== "ready") throw new Error("parent registration unavailable");
          return {
            ready: Promise.reject(new Error("child subscription unavailable")),
            close: async () => {
              closes += 1;
            },
          };
        },
      } as unknown as NonNullable<
        Parameters<typeof startBusAgentRunner>[0]["workflowLiveParentBridge"]
      >;
      const runner = await startBusAgentRunner({
        bus,
        subscriptionId: `parent-preparation-${failureStage}`,
        config: scriptedModelConfig(),
        pluginManager,
        workflowLiveParentBridge,
        onRequestSettled: (id) => {
          settled.push(id);
        },
        requestDelivery: {
          terminalize: async ({ requestDeliveryId }: { requestDeliveryId: string }) => {
            terminalized.push(requestDeliveryId);
            if (failureStage === "terminalize") {
              return Result.err(new Error("terminal write unavailable"));
            }
            return Result.ok(undefined);
          },
        } as unknown as BusAgentRunnerRequestDelivery,
        reportFatalPanic: throwPanic,
      });
      try {
        for (const suffix of ["first", "second"]) {
          const requestDeliveryId = crypto.randomUUID();
          transcriptResultValue(
            await runner.resumeAcceptedDelivery(
              acceptedRunnerDelivery({
                requestDeliveryId,
                requestId: `github:parent-preparation:${suffix}`,
                sessionId: "parent-preparation",
                queue: "prompt",
                messages: [{ role: "user", content: "exercise preparation cleanup" }],
              }),
            ),
          );
          await runner.waitForIdle();
          expect(terminalized).toContain(requestDeliveryId);
          expect(settled).toContain(requestDeliveryId);
        }
        expect(registrations).toBe(2);
        expect(closes).toBe(failureStage === "ready" ? 2 : 0);
        expect(runner.getActiveLevel1Work()).toEqual([]);
      } finally {
        await runner.stop();
        await pluginManager.destroy();
        await bus.close();
      }
    },
  );
  it.each(["handler-throw", "result-error", "already-accepted"] as const)(
    "does not start provider work for durable admission outcome %s",
    async (failureKind) => {
      const rawBus = createInMemoryRawBus();
      testDeliveriesRemainOpenOnPolicyStop.add(rawBus);
      const bus = createLilacBus(rawBus);
      const pluginManager = corePrimaryTestPluginManager();
      let modelCalls = 0;
      const requestDelivery = {
        handleDelivery: async () => {
          if (failureKind === "handler-throw") {
            throw new Error("injected delivery handler rejection");
          }
          if (failureKind === "result-error") {
            return Result.err(new Error("injected delivery handler failure"));
          }
          return Result.ok({
            disposition: "commit" as const,
            reason: "already-accepted" as const,
          });
        },
        replaceAcceptedWork: () => {
          throw new Error("unowned work must not be replaced");
        },
        terminalize: async () => {
          throw new Error("unowned work must not be terminalized");
        },
      } as unknown as BusAgentRunnerRequestDelivery;
      const runner = await startBusAgentRunner({
        bus,
        subscriptionId: `durable-admission-${failureKind}`,
        reportFatalPanic: () => undefined,
        config: scriptedModelConfig(),
        pluginManager,
        requestDelivery,
        issueControlCapability: () => ({ capability: "durable-admission", principal: null }),
        createAgent: (options) => {
          modelCalls += 1;
          return new AiSdkPiAgent({
            ...options,
            model: new MockLanguageModelV4({
              modelId: "must-not-run",
              doStream: async () => level1TextStep("must not run"),
            }),
          });
        },
      });
      try {
        await publishRunnerRequest({
          bus,
          requestDeliveryId: crypto.randomUUID(),
          requestId: `github:durable-admission:${failureKind}`,
          sessionId: `durable-admission-${failureKind}`,
          text: "must remain parked",
        });
        expect(runner.isSessionBusy(`durable-admission-${failureKind}`)).toBe(false);
        expect(modelCalls).toBe(0);
      } finally {
        testDeliveriesRemainOpenOnPolicyStop.delete(rawBus);
        await runner.stop();
        await pluginManager.destroy();
        await bus.close();
      }
    },
  );

  it("reconciles accepted work immediately after a post-accept intake failure", async () => {
    const rawBus = createInMemoryRawBus();
    const bus = createLilacBus(rawBus);
    const { store, requestDelivery } = openRequestDelivery();
    const pluginManager = corePrimaryTestPluginManager();
    const requestDeliveryId = crypto.randomUUID();
    const requestId = "github:accepted-reconcile:request";
    const sessionId = "accepted-reconcile";
    const messages: StoredMessageV1[] = [{ role: "user", content: "retry from accepted work" }];
    prepareGithubRequest(store, {
      requestDeliveryId,
      requestId,
      sessionId,
      messages,
    });
    let intakeAttempts = 0;
    let modelCalls = 0;
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "accepted-reconcile",
      reportFatalPanic: () => undefined,
      config: scriptedModelConfig(),
      pluginManager,
      requestDelivery,
      beforeRequestIntake: () => {
        intakeAttempts += 1;
        throw new Error("fail after accepted commit");
      },
      issueControlCapability: () => ({ capability: "reconcile", principal: null }),
      createAgent: scriptedAgent("accepted-reconcile", async () => {
        modelCalls += 1;
        return level1TextStep("reconciled");
      }),
    });
    const lifecycle = await observeRequestLifecycle(bus, requestId);
    try {
      await publishRunnerRequest({
        bus,
        requestDeliveryId,
        requestId,
        sessionId,
        text: "retry from accepted work",
      });
      await expect(lifecycle.terminal).resolves.toBe("resolved");
      await runner.waitForIdle();
      expect({ intakeAttempts, modelCalls }).toEqual({
        intakeAttempts: 1,
        modelCalls: 1,
      });
      expect(transcriptResultValue(store.load(requestDeliveryId)).state).toBe("terminal");
    } finally {
      await lifecycle.stop();
      await runner.stop();
      await pluginManager.destroy();
      store.close();
      await bus.close();
    }
  });

  it("retains an applied attached control until the active run terminalizes", async () => {
    const rawBus = createInMemoryRawBus();
    const bus = createLilacBus(rawBus);
    const { store, requestDelivery } = openRequestDelivery();
    const pluginManager = corePrimaryTestPluginManager();
    const activeDeliveryId = crypto.randomUUID();
    const controlDeliveryId = crypto.randomUUID();
    const requestId = "github:retained-control:active";
    const sessionId = "retained-control";
    prepareGithubRequest(store, {
      requestDeliveryId: activeDeliveryId,
      requestId,
      sessionId,
      messages: [{ role: "user", content: "stay active" }],
    });
    const uploaded = transcriptResultValue(
      await TEST_BLOB_STORE.startUpload({
        source: new TextEncoder().encode("active steering attachment"),
        retention: { kind: "durable" },
      }),
    );
    const reference = transcriptResultValue(await uploaded.completion);
    const controlMessages = [
      {
        role: "user" as const,
        content: [
          { type: "text" as const, text: "apply attached steer" },
          {
            type: "blob" as const,
            blob: uploaded.handle,
            mediaType: "text/plain",
            filename: "steer.txt",
          },
        ],
      },
    ];
    prepareGithubRequest(store, {
      requestDeliveryId: controlDeliveryId,
      requestId,
      sessionId,
      queue: "steer",
      messages: controlMessages,
      raw: { requiresActive: true },
      inputHandles: [uploaded.handle],
      createdAt: 2,
    });
    const firstStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    const steerApplied = deferred<void>();
    const reconciledControlStates: string[] = [];
    const journal = testJournal({
      removeReconciled: () => {
        reconciledControlStates.push(transcriptResultValue(store.load(controlDeliveryId)).state);
        return Result.ok(undefined);
      },
    });
    let modelCalls = 0;
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "retained-attached-control",
      reportFatalPanic: () => undefined,
      config: scriptedModelConfig(),
      pluginManager,
      requestDelivery,
      agentRunJournal: journal,
      issueControlCapability: () => ({ capability: "retained-control", principal: null }),
      createAgent: (options) => {
        const agent = new AiSdkPiAgent({
          ...options,
          model: new MockLanguageModelV4({
            modelId: "retained-control",
            doStream: async () => {
              modelCalls += 1;
              if (modelCalls === 1) {
                firstStarted.resolve(undefined);
                await releaseFirst.promise;
              }
              return level1TextStep("done");
            },
          }),
        });
        const steer = agent.steer.bind(agent);
        agent.steer = (message) => {
          const id = steer(message);
          steerApplied.resolve(undefined);
          return id;
        };
        return agent;
      },
    });
    const lifecycle = await observeRequestLifecycle(bus, requestId);
    try {
      await publishRunnerRequest({
        bus,
        requestDeliveryId: activeDeliveryId,
        requestId,
        sessionId,
        text: "stay active",
      });
      await firstStarted.promise;
      transcriptResultValue(
        await bus.publish(
          lilacEventTypes.CmdRequestMessage,
          {
            requestDeliveryId: controlDeliveryId,
            queue: "steer",
            messages: controlMessages,
            raw: { requiresActive: true },
          },
          {
            headers: {
              request_id: requestId,
              session_id: sessionId,
              request_client: "github",
            },
          },
        ),
      );
      await steerApplied.promise;
      expect(transcriptResultValue(store.load(controlDeliveryId)).state).toBe("accepted");
      expect((await TEST_BLOB_STORE.open(reference)).status).toBe("ok");

      releaseFirst.resolve(undefined);
      await expect(lifecycle.terminal).resolves.toBe("resolved");
      await runner.waitForIdle();
      expect(transcriptResultValue(store.load(controlDeliveryId)).state).toBe("terminal");
      expect(reconciledControlStates).toEqual(["terminal"]);
      expect((await TEST_BLOB_STORE.open(reference)).status).toBe("error");
    } finally {
      releaseFirst.resolve(undefined);
      await lifecycle.stop();
      await runner.stop();
      await pluginManager.destroy();
      store.close();
      await bus.close();
    }
  });

  it("checkpoints a queued control and its retained delivery in the same transition", async () => {
    const rawBus = createInMemoryRawBus();
    const bus = createLilacBus(rawBus);
    const { store, requestDelivery } = openRequestDelivery();
    const pluginManager = corePrimaryTestPluginManager();
    const activeDeliveryId = crypto.randomUUID();
    const controlDeliveryId = crypto.randomUUID();
    const requestId = "github:checkpointed-control:active";
    const sessionId = "checkpointed-control";
    prepareGithubRequest(store, {
      requestDeliveryId: activeDeliveryId,
      requestId,
      sessionId,
      messages: [{ role: "user", content: "stay active" }],
    });
    const controlMessages = [{ role: "user" as const, content: "apply queued steer" }];
    prepareGithubRequest(store, {
      requestDeliveryId: controlDeliveryId,
      requestId,
      sessionId,
      queue: "steer",
      messages: controlMessages,
      raw: { requiresActive: true },
      createdAt: 2,
    });
    const firstStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    const steerApplied = deferred<void>();
    const checkpoints: AgentRunCheckpointV1[] = [];
    let crashBoundaryCheckpoint: AgentRunCheckpointV1 | undefined;
    let controlQueued = false;
    let failedControlCheckpoint = false;
    let journalSequence = 0;
    const journal = testJournal({
      openRun: (owner) => {
        journalSequence += 1;
        return Result.ok({
          runId: owner.requestDeliveryId,
          requestId: owner.requestId,
          sessionId: owner.sessionId,
          sequence: journalSequence,
        });
      },
      writeCheckpoint: (handle, checkpoint) => {
        const includesControl = JSON.stringify(checkpoint.messages).includes("apply queued steer");
        if (includesControl && !failedControlCheckpoint) {
          failedControlCheckpoint = true;
          throw new Error("injected unexpected checkpoint writer failure");
        }
        checkpoints.push(checkpoint);
        if (controlQueued && !includesControl && !crashBoundaryCheckpoint) {
          crashBoundaryCheckpoint = checkpoint;
        }
        journalSequence = handle.sequence + 1;
        return Result.ok({ ...handle, sequence: journalSequence });
      },
    });
    let modelCalls = 0;
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "checkpointed-control",
      reportFatalPanic: () => undefined,
      config: scriptedModelConfig(),
      pluginManager,
      requestDelivery,
      agentRunJournal: journal,
      issueControlCapability: () => ({ capability: "checkpointed-control", principal: null }),
      createAgent: (options) => {
        const agent = new AiSdkPiAgent({
          ...options,
          model: new MockLanguageModelV4({
            modelId: "checkpointed-control",
            doStream: async () => {
              modelCalls += 1;
              if (modelCalls === 1) {
                firstStarted.resolve(undefined);
                await releaseFirst.promise;
              }
              if (modelCalls === 2) {
                return level1ToolCallStep([
                  { toolCallId: "retry-checkpoint", toolName: "retry_checkpoint" },
                ]);
              }
              return level1TextStep("done");
            },
          }),
          beforeStep: undefined,
          normalizeToolResultOutput: undefined,
          tools: {
            retry_checkpoint: tool({
              inputSchema: jsonSchema({ type: "object", additionalProperties: false }),
              execute: () => "checkpoint retry boundary",
            }),
          },
        });
        const steer = agent.steer.bind(agent);
        agent.steer = (message) => {
          const id = steer(message);
          controlQueued = true;
          steerApplied.resolve(undefined);
          return id;
        };
        return agent;
      },
    });
    const lifecycle = await observeRequestLifecycle(bus, requestId);
    try {
      await publishRunnerRequest({
        bus,
        requestDeliveryId: activeDeliveryId,
        requestId,
        sessionId,
        text: "stay active",
      });
      await firstStarted.promise;
      transcriptResultValue(
        await bus.publish(
          lilacEventTypes.CmdRequestMessage,
          {
            requestDeliveryId: controlDeliveryId,
            queue: "steer",
            messages: controlMessages,
            raw: { requiresActive: true },
          },
          {
            headers: {
              request_id: requestId,
              session_id: sessionId,
              request_client: "github",
            },
          },
        ),
      );
      await steerApplied.promise;
      expect(transcriptResultValue(store.load(controlDeliveryId)).state).toBe("accepted");

      releaseFirst.resolve(undefined);
      await expect(lifecycle.terminal).resolves.toBe("resolved");
      await runner.waitForIdle();
      expect(crashBoundaryCheckpoint).toBeDefined();
      expect(crashBoundaryCheckpoint?.retainedRequestDeliveries).toEqual([]);
      expect(
        checkpoints.some(
          (checkpoint) =>
            JSON.stringify(checkpoint.messages).includes("apply queued steer") &&
            checkpoint.retainedRequestDeliveries.filter(
              (retained) => retained.requestDeliveryId === controlDeliveryId,
            ).length === 1,
        ),
      ).toBe(true);
      expect(failedControlCheckpoint).toBe(true);
      expect(modelCalls).toBe(3);
      expect(transcriptResultValue(store.load(controlDeliveryId)).state).toBe("terminal");
    } finally {
      releaseFirst.resolve(undefined);
      await lifecycle.stop();
      await runner.stop();
      await pluginManager.destroy();
      store.close();
      await bus.close();
    }
  });

  it("continues provider work while a checkpoint blob upload is pending", async () => {
    const order: string[] = [];
    const uploadStarted = deferred<void>();
    const secondModelStarted = deferred<void>();
    const releaseUpload = deferred<void>();
    let uploadReleased = false;
    let modelAdvancedBeforeUpload = false;
    const directory = await mkdtemp(path.join(tmpdir(), "lilac-runner-journal-background-"));
    const transcriptStore = new SqliteTranscriptStore(
      migratedTranscriptDb(path.join(directory, "transcripts.db")),
    );
    const baseBlobStore = transcriptResultValue(await createMemoryBlobStore());
    let uploadCount = 0;
    const blobStore: BlobStore = {
      startUpload: async (input) => {
        const started = await baseBlobStore.startUpload(input);
        uploadCount += 1;
        if (uploadCount !== 1) return started;
        return started.map((upload) => ({
          ...upload,
          completion: (async () => {
            uploadStarted.resolve(undefined);
            await releaseUpload.promise;
            return await upload.completion;
          })(),
        }));
      },
      startStagedUpload: (input) => baseBlobStore.startStagedUpload(input),
      adopt: (handle) => baseBlobStore.adopt(handle),
      resolve: (handle, options) => baseBlobStore.resolve(handle, options),
      open: (ref) => baseBlobStore.open(ref),
      delete: (target) => baseBlobStore.delete(target),
      maintain: (input) => baseBlobStore.maintain(input),
      close: (input) => baseBlobStore.close(input),
    };
    const bus = createLilacBus(
      createInMemoryRawBus({
        onPublish: (eventType) => {
          if (eventType === lilacEventTypes.EvtAgentOutputResponseText) order.push("surface-write");
        },
      }),
    );
    const { store, requestDelivery } = openRequestDelivery(blobStore);
    const pluginManager = corePrimaryTestPluginManager();
    const request = {
      requestDeliveryId: crypto.randomUUID(),
      requestId: "github:journal-order:request",
      sessionId: "journal-order",
    };
    prepareGithubRequest(store, {
      ...request,
      messages: [{ role: "user", content: "persist before work" }],
    });
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "journal-order",
      reportFatalPanic: () => undefined,
      config: scriptedModelConfig(),
      pluginManager,
      requestDelivery,
      agentRunJournal: testJournal({
        markTerminal: (handle) => {
          order.push("terminal");
          return advanceJournal(handle);
        },
      }),
      blobStore,
      transcriptStore,
      issueControlCapability: () => ({ capability: "journal-order", principal: null }),
      createAgent: (options) => {
        let modelCalls = 0;
        return new AiSdkPiAgent({
          ...options,
          model: new MockLanguageModelV4({
            modelId: "journal-order",
            doStream: async () => {
              modelCalls += 1;
              if (modelCalls === 1) {
                return level1ToolCallStep([{ toolCallId: "read-image", toolName: "read" }]);
              }
              modelAdvancedBeforeUpload = !uploadReleased;
              secondModelStarted.resolve(undefined);
              return level1TextStep("journalled");
            },
          }),
          beforeStep: undefined,
          normalizeToolResultOutput: undefined,
          tools: {
            read: tool({
              inputSchema: jsonSchema({ type: "object", additionalProperties: false }),
              execute: () => ({ filename: "image.png" }),
              toModelOutput: () => ({
                type: "content",
                value: [
                  { type: "text", text: "Attached image.png" },
                  {
                    type: "file",
                    data: { type: "data", data: "iVBORwE=" },
                    mediaType: "image/png",
                    filename: "image.png",
                  },
                ],
              }),
            }),
          },
        });
      },
    });
    const lifecycle = await observeRequestLifecycle(bus, request.requestId);
    try {
      await publishRunnerRequest({ bus, ...request, text: "persist before work" });
      await uploadStarted.promise;
      await secondModelStarted.promise;
      expect(modelAdvancedBeforeUpload).toBe(true);
      uploadReleased = true;
      releaseUpload.resolve(undefined);
      await expect(lifecycle.terminal).resolves.toBe("resolved");
      await runner.waitForIdle();
      expect(order).toContain("surface-write");
      expect(order.indexOf("surface-write")).toBeLessThan(order.indexOf("terminal"));
    } finally {
      uploadReleased = true;
      releaseUpload.resolve(undefined);
      await lifecycle.stop();
      await runner.stop();
      await pluginManager.destroy();
      transcriptStore.close();
      await baseBlobStore.close({ deadlineAtMs: Date.now() + 1_000 });
      store.close();
      await bus.close();
      await rm(directory, { recursive: true });
    }
  });

  it("keeps recovery ownership when both terminal surface publications fail", async () => {
    let terminalSurfaceAttempts = 0;
    const terminalSurfaceFailed = deferred<void>();
    const uploadStarted = deferred<void>();
    const releaseUpload = deferred<void>();
    const liveParentClosed = deferred<void>();
    const directory = await mkdtemp(path.join(tmpdir(), "lilac-runner-journal-failed-output-"));
    const transcriptStore = new SqliteTranscriptStore(
      migratedTranscriptDb(path.join(directory, "transcripts.db")),
    );
    const baseBlobStore = transcriptResultValue(await createMemoryBlobStore());
    let uploadCount = 0;
    const blobStore: BlobStore = {
      startUpload: async (input) => {
        const started = await baseBlobStore.startUpload(input);
        uploadCount += 1;
        if (uploadCount !== 1) return started;
        return started.map((upload) => ({
          ...upload,
          completion: (async () => {
            uploadStarted.resolve(undefined);
            await releaseUpload.promise;
            return await upload.completion;
          })(),
        }));
      },
      startStagedUpload: (input) => baseBlobStore.startStagedUpload(input),
      adopt: (handle) => baseBlobStore.adopt(handle),
      resolve: (handle, options) => baseBlobStore.resolve(handle, options),
      open: (ref) => baseBlobStore.open(ref),
      delete: (target) => baseBlobStore.delete(target),
      maintain: (input) => baseBlobStore.maintain(input),
      close: (input) => baseBlobStore.close(input),
    };
    const rawBus = createInMemoryRawBus({
      onPublish: (eventType) => {
        if (eventType !== lilacEventTypes.EvtAgentOutputResponseText) return;
        terminalSurfaceAttempts += 1;
        if (terminalSurfaceAttempts === 2) terminalSurfaceFailed.resolve(undefined);
        throw new Error("injected terminal surface publication failure");
      },
    });
    const bus = createLilacBus(rawBus);
    const { store, requestDelivery } = openRequestDelivery(blobStore);
    const pluginManager = corePrimaryTestPluginManager();
    const requestDeliveryId = crypto.randomUUID();
    const requestId = "github:journal-terminal-publication-failure:request";
    const sessionId = "journal-terminal-publication-failure";
    prepareGithubRequest(store, {
      requestDeliveryId,
      requestId,
      sessionId,
      messages: [{ role: "user", content: "retain recovery ownership" }],
    });
    let terminalMarks = 0;
    let reconciliations = 0;
    const workflowLiveParentBridge = idleLiveParentBridge(async () => {
      liveParentClosed.resolve(undefined);
    });
    const journal = testJournal({
      markTerminal: (handle) => {
        terminalMarks += 1;
        return advanceJournal(handle);
      },
      removeReconciled: () => {
        reconciliations += 1;
        return Result.ok(undefined);
      },
    });
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "journal-terminal-publication-failure",
      reportFatalPanic: () => undefined,
      config: scriptedModelConfig(),
      pluginManager,
      requestDelivery,
      agentRunJournal: journal,
      blobStore,
      transcriptStore,
      workflowLiveParentBridge,
      issueControlCapability: () => ({ capability: "terminal-publication", principal: null }),
      createAgent: (options) => {
        let modelCalls = 0;
        return new AiSdkPiAgent({
          ...options,
          model: new MockLanguageModelV4({
            modelId: "journal-terminal-publication-failure",
            doStream: async () => {
              modelCalls += 1;
              return modelCalls === 1
                ? level1ToolCallStep([{ toolCallId: "failed-output-read", toolName: "read" }])
                : level1TextStep("surface must accept this");
            },
          }),
          beforeStep: undefined,
          normalizeToolResultOutput: undefined,
          tools: {
            read: tool({
              inputSchema: jsonSchema({ type: "object", additionalProperties: false }),
              execute: () => ({ filename: "failed-output.png" }),
              toModelOutput: () => ({
                type: "content",
                value: [
                  { type: "text", text: "Attached failed-output.png" },
                  {
                    type: "file",
                    data: { type: "data", data: "iVBORwE=" },
                    mediaType: "image/png",
                    filename: "failed-output.png",
                  },
                ],
              }),
            }),
          },
        });
      },
    });
    const lifecycle = await observeRequestLifecycle(bus, requestId);
    try {
      await publishRunnerRequest({
        bus,
        requestDeliveryId,
        requestId,
        sessionId,
        text: "retain recovery ownership",
      });
      await uploadStarted.promise;
      await terminalSurfaceFailed.promise;
      await liveParentClosed.promise;
      await Promise.resolve();
      expect(runner.getActiveLevel1Work()).toHaveLength(1);
      releaseUpload.resolve(undefined);
      await expect(lifecycle.terminal).resolves.toBe("resolved");
      await runner.waitForIdle();

      expect(terminalSurfaceAttempts).toBe(2);
      expect(terminalMarks).toBe(0);
      expect(reconciliations).toBe(0);
      expect(transcriptResultValue(store.load(requestDeliveryId)).state).toBe("accepted");
    } finally {
      releaseUpload.resolve(undefined);
      await lifecycle.stop();
      await runner.stop();
      await pluginManager.destroy();
      transcriptStore.close();
      await baseBlobStore.close({ deadlineAtMs: Date.now() + 1_000 });
      store.close();
      await bus.close();
      await rm(directory, { recursive: true });
    }
  });

  it("marks the terminal journal head before a blocked live-parent cleanup", async () => {
    const order: string[] = [];
    const cleanupStarted = deferred<void>();
    const releaseCleanup = deferred<void>();
    const terminalMarked = deferred<void>();
    const rawBus = createInMemoryRawBus({
      onPublish: (eventType) => {
        if (eventType === lilacEventTypes.EvtAgentOutputResponseText) order.push("surface-write");
      },
    });
    const bus = createLilacBus(rawBus);
    const { store, requestDelivery } = openRequestDelivery();
    const pluginManager = corePrimaryTestPluginManager();
    const requestDeliveryId = crypto.randomUUID();
    const requestId = "github:journal-cleanup-order:request";
    const sessionId = "journal-cleanup-order";
    prepareGithubRequest(store, {
      requestDeliveryId,
      requestId,
      sessionId,
      messages: [{ role: "user", content: "mark before cleanup" }],
    });
    const journal = testJournal({
      markTerminal: (handle) => {
        order.push("terminal");
        terminalMarked.resolve(undefined);
        return advanceJournal(handle);
      },
    });
    const workflowLiveParentBridge = idleLiveParentBridge(async () => {
      order.push("cleanup");
      cleanupStarted.resolve(undefined);
      await releaseCleanup.promise;
    });
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "journal-cleanup-order",
      reportFatalPanic: () => undefined,
      config: scriptedModelConfig(),
      pluginManager,
      requestDelivery,
      agentRunJournal: journal,
      workflowLiveParentBridge,
      issueControlCapability: () => ({ capability: "journal-cleanup-order", principal: null }),
      createAgent: scriptedAgent("journal-cleanup-order", async () => level1TextStep("marked")),
    });
    try {
      await publishRunnerRequest({
        bus,
        requestDeliveryId,
        requestId,
        sessionId,
        text: "mark before cleanup",
      });
      await terminalMarked.promise;
      await cleanupStarted.promise;
      expect(order).toEqual(["surface-write", "terminal", "cleanup"]);
      expect(transcriptResultValue(store.load(requestDeliveryId)).state).toBe("accepted");
      releaseCleanup.resolve(undefined);
      await runner.waitForIdle();
      expect(transcriptResultValue(store.load(requestDeliveryId)).state).toBe("terminal");
    } finally {
      releaseCleanup.resolve(undefined);
      await runner.stop();
      await pluginManager.destroy();
      store.close();
      await bus.close();
    }
  });

  async function runWithConflictedCheckpoints(overrides: Partial<TestJournal>) {
    const bus = createLilacBus(createInMemoryRawBus());
    const { store, requestDelivery } = openRequestDelivery();
    const pluginManager = corePrimaryTestPluginManager();
    const calls = { model: 0, open: 0, checkpoint: 0, reset: 0, terminal: 0, remove: 0 };
    const base = testJournal(overrides);
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "journal-conflict",
      reportFatalPanic: () => undefined,
      config: scriptedModelConfig(),
      pluginManager,
      requestDelivery,
      agentRunJournal: {
        openRun: (owner) => {
          calls.open += 1;
          return base.openRun(owner);
        },
        writeCheckpoint: (handle) => {
          calls.checkpoint += 1;
          return Result.err(
            new AgentRunJournalConflict({
              runId: handle.runId,
              message: "injected checkpoint failure",
            }),
          );
        },
        markTerminal: (handle, terminal) => {
          calls.terminal += 1;
          return base.markTerminal(handle, terminal);
        },
        resetRun: (runId) => {
          calls.reset += 1;
          return base.resetRun(runId);
        },
        removeReconciled: (...args) => {
          calls.remove += 1;
          return base.removeReconciled(...args);
        },
      },
      issueControlCapability: () => ({ capability: "journal-conflict", principal: null }),
      createAgent: scriptedAgent("journal-conflict", async () => {
        calls.model += 1;
        return level1TextStep("continued without journal");
      }),
    });
    const requests = ["first", "second"].map((name) => ({
      requestDeliveryId: crypto.randomUUID(),
      requestId: `github:journal-conflict:${name}`,
      sessionId: `journal-conflict-${name}`,
      text: `${name} request`,
    }));
    for (const [index, { text, ...request }] of requests.entries()) {
      prepareGithubRequest(store, {
        ...request,
        messages: [{ role: "user", content: text }],
        createdAt: index + 1,
      });
    }
    try {
      for (const request of requests) {
        const lifecycle = await observeRequestLifecycle(bus, request.requestId);
        await publishRunnerRequest({ bus, ...request });
        await expect(lifecycle.terminal).resolves.toBe("resolved");
        await lifecycle.stop();
        await runner.waitForIdle();
      }
      return calls;
    } finally {
      await runner.stop();
      await pluginManager.destroy();
      store.close();
      await bus.close();
    }
  }

  it("stops checkpoint writes for each run after a conflict and still marks it terminal", async () => {
    const calls = await runWithConflictedCheckpoints({
      resetRun: (runId) =>
        Result.err(
          new AgentRunJournalSqliteFailure({
            operation: `reset ${runId}`,
            code: "SQLITE_IOERR",
            message: "injected reset failure",
          }),
        ),
    });

    expect(calls).toEqual({ model: 2, open: 4, checkpoint: 2, reset: 0, terminal: 2, remove: 2 });
  });

  it("resets a conflicted run only when its current handle cannot be reopened", async () => {
    let opens = 0;
    const calls = await runWithConflictedCheckpoints({
      openRun: (owner) => {
        opens += 1;
        if (opens !== 2) return openJournalRun(owner);
        return Result.err(
          new AgentRunJournalConflict({
            runId: owner.requestDeliveryId,
            message: "injected journal reopen failure",
          }),
        );
      },
    });

    expect(calls).toMatchObject({ model: 2, open: 5, checkpoint: 2, reset: 1, terminal: 2 });
  });

  it("reconstructs original and checkpointed work across sessions and skips terminal heads", async () => {
    const observedModelPrompts: string[] = [];
    const bothCalled = deferred<void>();
    await using harness = await startScriptedRunner({
      startPaused: true,
      doStream: async (call) => {
        observedModelPrompts.push(JSON.stringify(call.prompt));
        if (observedModelPrompts.length === 2) bothCalled.resolve(undefined);
        return level1TextStep("recovered");
      },
    });
    const { runner } = harness;
    const accepted = (name: string, content: string) =>
      acceptedRunnerDelivery({
        requestDeliveryId: crypto.randomUUID(),
        requestId: `github:journal-reconstruction:${name}`,
        sessionId: `journal-reconstruction-${name}`,
        queue: "prompt",
        messages: [{ role: "user", content }],
      });
    const original = accepted("original", "original floor");
    const checkpointed = accepted("checkpoint", "stale accepted input");
    const terminal = accepted("terminal", "must not rerun");
    const activeHead = activeRecoveryHead(checkpointed, 2, {
      checkpoint: {
        version: 1,
        messages: [{ role: "user", content: "durable checkpoint" }],
        retainedRequestDeliveries: [],
      },
    });
    const terminalHead: AgentRunRecoveryHead = {
      handle: {
        runId: terminal.requestDeliveryId,
        requestId: terminal.requestId,
        sessionId: terminal.work.sessionId,
        sequence: 3,
      },
      state: "terminal",
      terminalOutcome: { kind: "completed" },
      createdAt: 1,
      updatedAt: 3,
    };

    transcriptResultValue(await runner.resumeAcceptedDelivery(original));
    transcriptResultValue(await runner.resumeAcceptedDelivery(checkpointed, activeHead));
    transcriptResultValue(await runner.resumeAcceptedDelivery(terminal, terminalHead));
    runner.activate();
    await bothCalled.promise;
    await runner.waitForIdle();
    expect(observedModelPrompts).toHaveLength(2);
    const prompts = observedModelPrompts.join("\n");
    expect(prompts).toContain("original floor");
    expect(prompts).toContain("durable checkpoint");
    expect(prompts).not.toContain("stale accepted input");
    expect(prompts).not.toContain("must not rerun");
  });

  it("restores loaded tools from a WAL checkpoint and persists them for the next descendant", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "lilac-runner-tool-recovery-"));
    const store = new SqliteTranscriptStore(
      migratedTranscriptDb(path.join(dataDir, "transcripts.db")),
    );
    const bus = createLilacBus(createInMemoryRawBus());
    const pluginManager = corePrimaryTestPluginManager();
    pluginManager.buildLevel1ToolsetResult = async () => Result.ok(level1TestToolset());
    const offered: string[][] = [];
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "tool-authority-wal-recovery",
      startPaused: true,
      reportFatalPanic: () => undefined,
      config: scriptedModelConfig(),
      pluginManager,
      transcriptStore: store,
      resolveDiscordSessionContext: () => ({ parentChannelId: null, guildId: null }),
      issueControlCapability: () => ({ capability: "tool-authority-recovery", principal: null }),
      createAgent: scriptedAgent("tool-authority-wal-recovery", async (modelOptions) => {
        offered.push(level1OfferedToolNames(modelOptions));
        return level1TextStep("recovered");
      }),
    });

    const sessionId = "tool-authority-recovery";
    const inputMessageId = "recovered-input";
    const recoveredRequestId = `discord:${sessionId}:${inputMessageId}`;
    const recoveredMessages = [
      { role: "user", content: "resume after crash" },
    ] satisfies ModelMessage[];
    const recoveredLineage = buildCoreLineageManifestV2([
      admitPrimarySurface(store, sessionId, inputMessageId, recoveredMessages),
    ]);
    const accepted = acceptedRunnerDelivery({
      requestDeliveryId: crypto.randomUUID(),
      requestId: recoveredRequestId,
      sessionId,
      requestClient: "discord",
      queue: "prompt",
      messages: transcriptResultValue(projectStoredMessagesV1(recoveredMessages)),
      corePrimaryLineage: recoveredLineage,
      raw: {
        authenticatedOrigin: {
          platform: "discord",
          userId: "recovery-user",
          messageRef: {
            platform: "discord",
            channelId: sessionId,
            messageId: inputMessageId,
          },
        },
      },
    });
    const recoveryHead = activeRecoveryHead(accepted, 2, {
      checkpoint: {
        version: 1,
        messages: transcriptResultValue(projectStoredMessagesV1(recoveredMessages)),
        corePrimaryLineage: recoveredLineage,
        loadedCatalogIds: ["catalog-id"],
        retainedRequestDeliveries: [],
      },
    });
    const recoveredLifecycle = await observeRequestLifecycle(bus, recoveredRequestId);

    try {
      transcriptResultValue(await runner.resumeAcceptedDelivery(accepted, recoveryHead));
      runner.activate();
      await expect(recoveredLifecycle.terminal).resolves.toBe("resolved");
      await recoveredLifecycle.stop();

      expect(
        getRequestTranscript(store, { requestId: recoveredRequestId })?.loadedCatalogIds,
      ).toEqual(["catalog-id"]);

      const descendantRequestId = "discord:tool-authority-recovery:descendant";
      const descendantMessages = [
        { role: "user", content: "continue after recovery" },
      ] satisfies ModelMessage[];
      const descendantLineage = extendPrimaryManifest({
        store,
        sessionId,
        previous: recoveredLineage,
        completedRequestId: recoveredRequestId,
        outputMessageId: "recovered-output",
        currentMessageId: "descendant-input",
        currentMessages: descendantMessages,
      });
      const descendantLifecycle = await observeRequestLifecycle(bus, descendantRequestId);
      await publishRunnerRequest({
        bus,
        requestId: descendantRequestId,
        sessionId,
        requestClient: "discord",
        text: "continue after recovery",
        messages: descendantLineage.segments.flatMap((segment) => segment.canonicalMessages),
        corePrimaryLineage: descendantLineage,
      });
      await expect(descendantLifecycle.terminal).resolves.toBe("resolved");
      await descendantLifecycle.stop();

      expect(offered).toEqual([
        ["builtin", "find_tools", "deferred_tool"],
        ["builtin", "find_tools", "deferred_tool"],
      ]);
    } finally {
      await runner.stop();
      await pluginManager.destroy();
      store.close();
      await bus.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("saves only the response when a recovered run fails before it starts", async () => {
    await using transcripts = await temporaryTranscriptStore();
    const { store } = transcripts;
    const sessionId = "recovered-setup-failure";
    const requestId = `discord:${sessionId}:first`;
    const question = { role: "user" as const, content: "question" };
    const lineage = buildCoreLineageManifestV2([
      admitPrimarySurface(store, sessionId, "input-first", [question]),
    ]);
    await using harness = await startScriptedRunner({
      startPaused: true,
      transcriptStore: store,
      agentRunJournal: testJournal(),
      createAgent: (options) => {
        const agent = new AiSdkPiAgent(options);
        spyOn(agent, "subscribe").mockImplementation(() => {
          throw new Error("Synthetic setup failure");
        });
        return agent;
      },
    });
    const accepted = acceptedRunnerDelivery({
      requestDeliveryId: crypto.randomUUID(),
      requestId,
      sessionId,
      requestClient: "discord",
      queue: "prompt",
      messages: [question],
      corePrimaryLineage: lineage,
    });
    const lifecycle = await harness.observe(requestId);
    transcriptResultValue(
      await harness.runner.resumeAcceptedDelivery(
        accepted,
        activeRecoveryHead(accepted, 2, {
          checkpoint: {
            version: 1,
            messages: [question, { role: "assistant", content: "partial answer" }],
            corePrimaryLineage: lineage,
            retainedRequestDeliveries: [],
          },
        }),
      ),
    );
    harness.runner.activate();
    await expect(lifecycle.terminal).resolves.toBe("failed");
    await harness.runner.waitForIdle();
    const saved = transcriptResultValue(store.getRequestTranscript({ requestId }));
    expect(saved?.messages).toEqual([{ role: "assistant", content: "partial answer" }]);
  });

  it("hands the work before a restart to the next request in full", async () => {
    await using transcripts = await temporaryTranscriptStore();
    const { store } = transcripts;
    const sessionId = "recovered-history";
    const requestId = `discord:${sessionId}:first`;
    const request = `Compare the designs. ${"requirement ".repeat(60)}end-of-request`;
    const result = `${"finding ".repeat(60)}end-of-result`;
    const lineage = buildCoreLineageManifestV2([
      admitPrimarySurface(store, sessionId, "input-first", [{ role: "user", content: request }]),
    ]);
    const prompts: string[] = [];
    await using harness = await startScriptedRunner({
      startPaused: true,
      transcriptStore: store,
      agentRunJournal: testJournal(),
      doStream: async ({ prompt }) => {
        prompts.push(JSON.stringify(prompt));
        return level1TextStep(`answer ${prompts.length}`);
      },
    });
    const work = (queue: "prompt" | "steer", messageId: string, text: string) =>
      acceptedRunnerDelivery({
        requestDeliveryId: crypto.randomUUID(),
        requestId,
        sessionId,
        requestClient: "discord",
        queue,
        messages: [{ role: "user", content: text }],
        corePrimaryLineage: buildCoreLineageManifestV2([
          admitPrimarySurface(store, sessionId, messageId, [{ role: "user", content: text }]),
        ]),
      });
    const accepted = work("prompt", "input-first", request);
    const lifecycle = await harness.observe(requestId);
    transcriptResultValue(
      await harness.runner.resumeAcceptedDelivery(
        accepted,
        activeRecoveryHead(accepted, 2, {
          checkpoint: {
            version: 1,
            messages: [
              { role: "user", content: request },
              {
                role: "assistant",
                content: [
                  { type: "tool-call", toolCallId: "lookup", toolName: "builtin", input: {} },
                ],
              },
              {
                role: "tool",
                content: [
                  {
                    type: "tool-result",
                    toolCallId: "lookup",
                    toolName: "builtin",
                    output: { type: "text", value: result },
                  },
                ],
              },
            ],
            corePrimaryLineage: lineage,
            retainedRequestDeliveries: [],
          },
        }),
      ),
    );
    transcriptResultValue(
      await harness.runner.resumeAcceptedDelivery(work("steer", "input-steer", "a late steer")),
    );
    harness.runner.activate();
    await expect(lifecycle.terminal).resolves.toBe("resolved");

    const next = extendPrimaryManifest({
      store,
      sessionId,
      previous: lineage,
      completedRequestId: requestId,
      outputMessageId: "output-first",
      currentMessageId: "input-next",
      currentMessages: [{ role: "user", content: "next request" }],
    });
    await harness.publish({
      requestId: `discord:${sessionId}:next`,
      sessionId,
      requestClient: "discord",
      text: "next request",
      messages: next.segments.flatMap((segment) => segment.canonicalMessages),
      corePrimaryLineage: next,
    });
    await harness.runner.waitForIdle();

    expect(prompts).toHaveLength(2);
    for (const prompt of prompts) {
      expect(prompt).toContain(request);
      expect(prompt).toContain(result);
      expect(prompt).toContain("a late steer");
    }
    expect(prompts[1]).toContain("next request");
  });

  it.each(["delivery", "restart"] as const)(
    "keeps full history and saves when a grouped message was deleted before accepted %s intake",
    async (intake) => {
      const store = new TemporaryTranscriptStore();
      const bus = createLilacBus(createInMemoryRawBus());
      const pluginManager = corePrimaryTestPluginManager();
      const sessionId = "deleted-grouped-message";
      const requestId = `discord:${sessionId}:current`;
      const keptMessages = [{ role: "user" as const, content: "kept" }];
      transcriptResultValue(
        store.admitCoreSurfaceProjection({
          requestClient: "discord",
          surfaceId: `discord:${sessionId}`,
          sessionId,
          messageId: "kept",
          projectionFormatVersion: CORE_SURFACE_PROJECTION_FORMAT_VERSION,
          canonicalMessages: keptMessages,
          sourceFacts: {
            segmentMessageIds: ["kept", "deleted"],
            segmentDigest: transcriptResultValue(
              hashCanonicalStoredMessagesV2([{ role: "user", content: "kept\n\ndeleted" }]),
            ).hash,
          },
          ownedBlobs: [],
        }),
      );
      const priorRequestId = `discord:${sessionId}:prior`;
      const priorAnswer = "prior answer ".repeat(40);
      transcriptResultValue(
        store.saveRequestTranscript({
          requestId: priorRequestId,
          sessionId,
          requestClient: "discord",
          messages: [{ role: "assistant", content: priorAnswer }],
          finalText: priorAnswer,
          providerState: { lastFamily: "ai-sdk", containsCrossFamilyTurns: false },
          loadedCatalogIds: ["catalog-id"],
        }),
      );
      const lineage = extendPrimaryManifest({
        store,
        sessionId,
        previous: buildCoreLineageManifestV2([
          {
            atoms: [
              {
                kind: "surface",
                requestClient: "discord",
                surfaceId: `discord:${sessionId}`,
                sessionId,
                messageId: "kept",
              },
            ],
            canonicalMessages: keptMessages,
          },
        ]),
        completedRequestId: priorRequestId,
        outputMessageId: "prior-output",
        currentMessageId: "current",
        currentMessages: [{ role: "user", content: "current" }],
      });
      const prompts: string[] = [];
      const checkpointLineages: unknown[] = [];
      const journal = testJournal({
        writeCheckpoint: (handle, checkpoint) => {
          checkpointLineages.push(checkpoint.corePrimaryLineage);
          return advanceJournal(handle);
        },
        promotePreviousCheckpoint: (handle) => advanceJournal(handle),
      });
      const messages = transcriptResultValue(
        projectStoredMessagesV1(lineage.segments.flatMap((segment) => segment.canonicalMessages)),
      );
      const accepted = acceptedRunnerDelivery({
        requestDeliveryId: crypto.randomUUID(),
        requestId,
        sessionId,
        requestClient: "discord",
        queue: "prompt",
        messages,
        corePrimaryLineage: lineage,
      });
      const runner = await startBusAgentRunner({
        bus,
        subscriptionId: `deleted-grouped-message-${intake}`,
        config: scriptedModelConfig(),
        pluginManager,
        transcriptStore: store,
        agentRunJournal: journal,
        requestDelivery: {
          handleDelivery: async () => Result.ok({ disposition: "accepted", record: accepted }),
          terminalize: async () => Result.ok(undefined),
        } as unknown as BusAgentRunnerRequestDelivery,
        issueControlCapability: () => ({ capability: "test", principal: null }),
        reportFatalPanic: throwPanic,
        createAgent: scriptedAgent("deleted-grouped-message", async (call) => {
          prompts.push(JSON.stringify(call.prompt));
          return level1TextStep("answer");
        }),
      });
      const lifecycle = await observeRequestLifecycle(bus, requestId);
      try {
        if (intake === "restart") {
          transcriptResultValue(await runner.resumeAcceptedDelivery(accepted));
        } else {
          await publishRunnerRequest({
            bus,
            requestId,
            sessionId,
            requestClient: "discord",
            requestDeliveryId: accepted.requestDeliveryId,
            text: "current",
            messages,
            corePrimaryLineage: lineage,
          });
        }
        await expect(lifecycle.terminal).resolves.toBe("resolved");
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain(priorAnswer);
        expect(getRequestTranscript(store, { requestId })).toMatchObject({
          finalText: "answer",
          providerState: { lastFamily: "ai-sdk", containsCrossFamilyTurns: false },
          loadedCatalogIds: ["catalog-id"],
        });
        expect(checkpointLineages.length).toBeGreaterThan(0);
        for (const checkpointLineage of checkpointLineages) {
          expect(checkpointLineage).toEqual({
            state: "fresh-only",
            lineageVersion: 2,
            currentCanonicalStart: 2,
            reason: "regrouped-surface-lineage",
          });
        }
      } finally {
        await lifecycle.stop();
        await runner.stop();
        await pluginManager.destroy();
        await bus.close();
        store.close();
      }
    },
  );

  it.each([false, true])(
    "keeps repair consumed on unavailable checkpoint (%s)",
    async (repaired) => {
      const bus = createLilacBus(createInMemoryRawBus());
      let level1RequestContext:
        | Parameters<CoreToolPluginManager["buildLevel1ToolsetResult"]>[0]["requestContext"]
        | undefined;
      const pluginManager = corePrimaryTestPluginManager((requestContext) => {
        level1RequestContext = requestContext;
      });
      const modelCalled = deferred<void>();
      let observedPrompt = "";
      let observedTools: string[] = [];
      let resets = 0;
      let promotions = 0;
      const journal = testJournal({
        promotePreviousCheckpoint: (handle) => {
          promotions += 1;
          return advanceJournal(handle);
        },
        resetRun: () => {
          resets += 1;
          return Result.ok(undefined);
        },
      });
      const runner = await startBusAgentRunner({
        bus,
        subscriptionId: "journal-previous-checkpoint",
        startPaused: true,
        reportFatalPanic: () => undefined,
        config: scriptedModelConfig(),
        pluginManager,
        agentRunJournal: journal,
        resolveDiscordSessionContext: () => ({ parentChannelId: null, guildId: null }),
        issueControlCapability: () => ({
          capability: "journal-previous-checkpoint",
          principal: null,
        }),
        createAgent: scriptedAgent("journal-previous-checkpoint", async (call) => {
          observedPrompt = JSON.stringify(call.prompt);
          observedTools = level1OfferedToolNames(call);
          modelCalled.resolve(undefined);
          return level1TextStep("recovered previous checkpoint");
        }),
      });
      const sessionId = "journal-previous-checkpoint";
      const originalMessageId = "accepted-message";
      const accepted = acceptedRunnerDelivery({
        requestDeliveryId: crypto.randomUUID(),
        requestId: `discord:${sessionId}:${originalMessageId}`,
        sessionId,
        requestClient: "discord",
        queue: "prompt",
        messages: [{ role: "user", content: "accepted floor" }],
        raw: {
          authenticatedOrigin: {
            platform: "discord",
            userId: "accepted-user",
            messageRef: {
              platform: "discord",
              channelId: sessionId,
              messageId: originalMessageId,
            },
          },
        },
      });
      const head = activeRecoveryHead(accepted, 3, {
        checkpoint: {
          version: 1,
          anthropicThinkingRepaired: repaired,
          messages: [
            {
              role: "assistant",
              content: [
                {
                  type: "blob",
                  blob: {
                    version: 1,
                    objectId: `b1_${"11".repeat(16)}`,
                    sha256: "22".repeat(32),
                    byteLength: 1,
                  },
                  mediaType: "image/png",
                  filename: "missing.png",
                },
              ],
            },
          ],
          loadedCatalogIds: [],
          retainedRequestDeliveries: [],
        },
        previousCheckpoint: {
          version: 1,
          messages: [{ role: "user", content: "previous safe checkpoint" }],
          loadedCatalogIds: ["catalog-id"],
          currentTurnUserId: "checkpoint-user",
          retainedRequestDeliveries: [],
        },
      });
      const lifecycle = await observeRequestLifecycle(bus, accepted.requestId);
      try {
        transcriptResultValue(await runner.resumeAcceptedDelivery(accepted, head));
        runner.activate();
        if (repaired) {
          expect(await lifecycle.terminal).toBe("failed");
          expect(observedPrompt).toBe("");
          expect(promotions).toBe(0);
          return;
        }
        await modelCalled.promise;
        expect(promotions).toBe(1);
        expect(resets).toBe(0);
        expect(observedPrompt).toContain("previous safe checkpoint");
        expect(observedPrompt).not.toContain("accepted floor");
        expect(observedPrompt).not.toContain("missing.png");
        expect(observedTools).toEqual(["builtin", "find_tools", "deferred_tool"]);
        expect(level1RequestContext).toMatchObject({
          currentTurnUserId: "checkpoint-user",
        });
        expect(level1RequestContext?.currentTurnMessageRef).toBeUndefined();
      } finally {
        await lifecycle.stop();
        await runner.stop();
        await pluginManager.destroy();
        await bus.close();
      }
    },
  );

  it("restores the accepted message relation when no recovery checkpoint can be loaded", async () => {
    const bus = createLilacBus(createInMemoryRawBus());
    let level1RequestContext:
      | Parameters<CoreToolPluginManager["buildLevel1ToolsetResult"]>[0]["requestContext"]
      | undefined;
    const pluginManager = corePrimaryTestPluginManager((requestContext) => {
      level1RequestContext = requestContext;
    });
    const modelCalled = deferred<void>();
    let observedPrompt = "";
    let resets = 0;
    const journal = testJournal({
      resetRun: () => {
        resets += 1;
        return Result.ok(undefined);
      },
    });
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "journal-accepted-fallback",
      startPaused: true,
      reportFatalPanic: () => undefined,
      config: scriptedModelConfig(),
      pluginManager,
      agentRunJournal: journal,
      resolveDiscordSessionContext: () => ({ parentChannelId: null, guildId: null }),
      issueControlCapability: () => ({ capability: "journal-accepted-fallback", principal: null }),
      createAgent: scriptedAgent("journal-accepted-fallback", async (call) => {
        observedPrompt = JSON.stringify(call.prompt);
        modelCalled.resolve(undefined);
        return level1TextStep("recovered accepted work");
      }),
    });
    const sessionId = "journal-accepted-fallback";
    const originalMessageId = "accepted-message";
    const accepted = acceptedRunnerDelivery({
      requestDeliveryId: crypto.randomUUID(),
      requestId: `discord:${sessionId}:${originalMessageId}`,
      sessionId,
      requestClient: "discord",
      queue: "prompt",
      messages: [{ role: "user", content: "accepted floor" }],
      raw: {
        authenticatedOrigin: {
          platform: "discord",
          userId: "accepted-user",
          messageRef: {
            platform: "discord",
            channelId: sessionId,
            messageId: originalMessageId,
          },
        },
      },
    });
    const missingMessage = {
      role: "assistant" as const,
      content: [
        {
          type: "blob" as const,
          blob: {
            version: 1 as const,
            objectId: `b1_${"11".repeat(16)}`,
            sha256: "22".repeat(32),
            byteLength: 1,
          },
          mediaType: "image/png",
          filename: "missing.png",
        },
      ],
    };
    const head = activeRecoveryHead(accepted, 3, {
      checkpoint: {
        version: 1,
        messages: [missingMessage],
        currentTurnUserId: "latest-checkpoint-user",
        retainedRequestDeliveries: [],
      },
      previousCheckpoint: {
        version: 1,
        messages: [missingMessage],
        currentTurnUserId: "previous-checkpoint-user",
        retainedRequestDeliveries: [],
      },
    });
    try {
      transcriptResultValue(await runner.resumeAcceptedDelivery(accepted, head));
      runner.activate();
      await modelCalled.promise;
      expect(resets).toBe(1);
      expect(observedPrompt).toContain("accepted floor");
      expect(observedPrompt).not.toContain("missing.png");
      expect(level1RequestContext).toMatchObject({
        currentTurnUserId: "accepted-user",
        currentTurnMessageRef: {
          platform: "discord",
          channelId: sessionId,
          messageId: originalMessageId,
        },
      });
    } finally {
      await runner.stop();
      await pluginManager.destroy();
      await bus.close();
    }
  });

  async function recoverDiscordWork(input: {
    provenMessageId: string;
    currentTurnUserId?: string;
  }) {
    const sessionId = "recovered-authority-session";
    const requestId = `discord:${sessionId}:accepted-message`;
    const requestMessageCache = createRequestMessageCache();
    const bus = createLilacBus(createInMemoryRawBus());
    const pluginManager = corePrimaryTestPluginManager();
    let issuedSafetyMode: string | undefined;
    let issuedOrigin: AuthenticatedSurfaceOrigin | undefined;
    let cachedOriginAtIssue: ReturnType<typeof requestMessageCache.getOrigin>;
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "recovered-authority",
      startPaused: true,
      reportFatalPanic: () => undefined,
      config: scriptedModelConfig(),
      pluginManager,
      requestMessageCache,
      resolveDiscordSessionContext: () => ({ parentChannelId: null, guildId: null }),
      issueControlCapability: ({ safetyMode, authenticatedOrigin }) => {
        issuedSafetyMode = safetyMode;
        issuedOrigin = authenticatedOrigin;
        cachedOriginAtIssue = requestMessageCache.getOrigin(requestId);
        return {
          capability: "recovered-authority",
          principal: authenticatedOrigin
            ? { platform: authenticatedOrigin.platform, userId: authenticatedOrigin.userId }
            : null,
          authenticatedOrigin: authenticatedOrigin ?? null,
          safetyMode,
        };
      },
      createAgent: scriptedAgent("recovered-authority", async () => level1TextStep("recovered")),
    });
    const accepted = acceptedRunnerDelivery({
      requestDeliveryId: crypto.randomUUID(),
      requestId,
      sessionId,
      requestClient: "discord",
      queue: "prompt",
      messages: [{ role: "user", content: "recover authority" }],
      raw: {
        authenticatedOrigin: {
          platform: "discord",
          userId: "recovered-authority-user",
          messageRef: {
            platform: "discord",
            channelId: sessionId,
            messageId: input.provenMessageId,
          },
        },
      },
    });
    const activeHead = activeRecoveryHead(accepted, 2, {
      checkpoint: {
        version: 1,
        messages: [{ role: "user", content: "durable checkpoint" }],
        ...(input.currentTurnUserId ? { currentTurnUserId: input.currentTurnUserId } : {}),
        retainedRequestDeliveries: [],
      },
    });
    const lifecycle = await observeRequestLifecycle(bus, requestId);
    try {
      transcriptResultValue(await runner.resumeAcceptedDelivery(accepted, activeHead));
      runner.activate();
      await expect(lifecycle.terminal).resolves.toBe("resolved");
      await runner.waitForIdle();
      expect(requestMessageCache.getOrigin(requestId)).toBeUndefined();
      return { sessionId, requestId, issuedSafetyMode, issuedOrigin, cachedOriginAtIssue };
    } finally {
      await lifecycle.stop();
      await runner.stop();
      await requestMessageCache.stop();
      await pluginManager.destroy();
      await bus.close();
    }
  }

  it("restores trusted Discord authority and its live cache owner from durable accepted work", async () => {
    const recovered = await recoverDiscordWork({
      provenMessageId: "accepted-message",
      currentTurnUserId: "recovered-authority-user",
    });

    const { sessionId, requestId } = recovered;
    expect(recovered.issuedSafetyMode).toBe("trusted");
    expect(recovered.issuedOrigin).toEqual({
      platform: "discord",
      userId: "recovered-authority-user",
      sessionRef: { platform: "discord", channelId: sessionId },
      messageRef: { platform: "discord", channelId: sessionId, messageId: "accepted-message" },
    });
    expect(recovered.cachedOriginAtIssue).toEqual(
      expect.objectContaining({ requestId, sessionId }),
    );
  });

  it("keeps recovered Discord work restricted when its durable message proof is invalid", async () => {
    const recovered = await recoverDiscordWork({ provenMessageId: "different-message" });

    expect(recovered.issuedSafetyMode).toBe("restricted");
    expect(recovered.issuedOrigin).toBeUndefined();
  });

  it("recovers a Core-primary Claude WAL checkpoint without resuming the crash-left native attempt", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "lilac-runner-primary-wal-recovery-"));
    const dbPath = path.join(dataDir, "transcripts.db");
    const sessionId = "primary-wal-recovery";
    const requestId = "discord:primary-wal-recovery:input";
    const requestDeliveryId = crypto.randomUUID();
    const crashedCandidateSessionId = crypto.randomUUID();
    const portableMessages = [
      { role: "user", content: "portable WAL checkpoint" },
    ] satisfies ModelMessage[];
    const firstStore = new SqliteTranscriptStore(migratedTranscriptDb(dbPath));
    const lineage = buildCoreLineageManifestV2([
      admitPrimarySurface(firstStore, sessionId, "portable-input", portableMessages),
    ]);
    attemptMutationValue(
      firstStore.reserveCorePrimaryClaudeSessionAttempt({
        providerId: "claude-code",
        requestClient: "discord",
        lilacSessionId: sessionId,
        executionScopeHashVersion: 1,
        executionScopeHash: "crash-left-scope",
        requestId,
        attemptIndex: 0,
        candidateSessionId: crashedCandidateSessionId,
        sourceSessionId: null,
        expectedBindingRevision: null,
      }),
    );
    firstStore.close();

    const store = new SqliteTranscriptStore(migratedTranscriptDb(dbPath));
    expect(
      store.getCorePrimaryClaudeSessionAttempt({
        providerId: "claude-code",
        requestClient: "discord",
        lilacSessionId: sessionId,
        requestId,
        attemptIndex: 0,
      })?.state,
    ).toBe("uncertain");

    const rawBus = createInMemoryRawBus();
    const bus = createLilacBus(rawBus);
    const pluginManager = corePrimaryTestPluginManager();
    const starts: ClaudeNativeSessionStart[] = [];
    const modelPrompts: ModelMessage[][] = [];
    const config = parseCoreConfigV2ToUniversal({});
    config.models.main = { model: "claude-code/sonnet", fallback: [] };
    config.agent.retry = {
      enabled: false,
      maxRetries: 0,
      baseDelayMs: 0,
      maxDelayMs: 0,
    };
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "primary-wal-recovery",
      startPaused: true,
      reportFatalPanic: () => undefined,
      config,
      pluginManager,
      cwd: dataDir,
      transcriptStore: store,
      issueControlCapability: () => ({ capability: "primary-wal-recovery", principal: null }),
      materializeClaudeCodeRun: async (options) => {
        const start = options.nativeSession;
        if (!start || start.mode === "ephemeral") {
          throw new Error("expected persistent Claude start");
        }
        starts.push(start);
        const observation: ClaudeNativeAttemptObservation = {
          requestedSessionId: start.sessionId,
          sourceSessionId: start.mode === "fork" ? start.baseSessionId : null,
          initSessionId: start.sessionId,
          resultSessionId: start.sessionId,
          contextTokens: 100,
          contextMaxTokens: 4_000,
          requestedModel: options.modelId,
          initializedModel: options.modelId,
          requestedReasoning: options.reasoning ?? null,
          providerWarnings: [],
          invoked: true,
          requiredObservabilityError: null,
          callbackError: null,
        };
        const model = new MockLanguageModelV4({
          modelId: options.modelId,
          doStream: async (call) => {
            modelPrompts.push([...call.prompt]);
            return level1TextStep("recovered from portable checkpoint");
          },
        });
        return {
          agentModel: model,
          executeCall: executeAiSdkModelCall,
          continuationModel: model,
          createUtilityModelResult: () => Result.ok(model),
          createUtilityModel: () => model,
          control: {
            inject: () => false,
            interrupt: async () => false,
            async interruptResult() {
              return Result.ok(await this.interrupt());
            },
            clear: () => {},
            clearResult() {
              this.clear();
              return Result.ok();
            },
          },
          nativeSession: {
            getObservation: () => observation,
            waitForObservation: async () => observation,
            recordWarning: () => {},
            finalize: async () => ({
              status: "promotable" as const,
              issues: [] as const,
              observations: observation,
              candidate: {
                sessionId: start.sessionId,
                cwd: options.cwd,
                lastModified: 1,
              },
              sourcePreflight: null,
              sourceFinal: null,
            }),
            async finalizeResult() {
              return Result.ok(await this.finalize());
            },
          },
          dispose: async () => {},
          disposeResult: async () => Result.ok(),
        };
      },
    });
    const accepted = acceptedRunnerDelivery({
      requestDeliveryId,
      requestId,
      sessionId,
      requestClient: "discord",
      queue: "prompt",
      messages: [{ role: "user", content: "stale accepted input" }],
      corePrimaryLineage: lineage,
    });
    const activeHead = activeRecoveryHead(accepted, 2, {
      checkpoint: {
        version: 1,
        messages: transcriptResultValue(projectStoredMessagesV1(portableMessages)),
        corePrimaryLineage: lineage,
        retainedRequestDeliveries: [],
      },
    });
    const lifecycle = await observeRequestLifecycle(bus, requestId);
    try {
      transcriptResultValue(await runner.resumeAcceptedDelivery(accepted, activeHead));
      runner.activate();
      await expect(lifecycle.terminal).resolves.toBe("resolved");

      expect(starts).toHaveLength(1);
      expect(starts[0]).toMatchObject({ mode: "fresh" });
      if (!starts[0] || starts[0].mode === "ephemeral") {
        throw new Error("recovered Claude start is missing");
      }
      expect(starts[0].sessionId).not.toBe(crashedCandidateSessionId);
      expect(JSON.stringify(modelPrompts)).toContain("portable WAL checkpoint");
      expect(JSON.stringify(modelPrompts)).not.toContain("stale accepted input");
      expect(
        store.getCorePrimaryClaudeSessionAttempt({
          providerId: "claude-code",
          requestClient: "discord",
          lilacSessionId: sessionId,
          requestId,
          attemptIndex: 0,
        })?.state,
      ).toBe("uncertain");
      expect(
        store.getCorePrimaryClaudeSessionAttempt({
          providerId: "claude-code",
          requestClient: "discord",
          lilacSessionId: sessionId,
          requestId,
          attemptIndex: 2,
        }),
      ).toMatchObject({
        attemptIndex: 2,
        candidateSessionId: starts[0].sessionId,
      });
    } finally {
      await lifecycle.stop();
      await runner.stop();
      await pluginManager.destroy();
      store.close();
      await bus.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("native output runner durability", () => {
  it.each(["paragraph", "complete"] as const)(
    "publishes semantic %s output and suppresses NO_REPLY",
    async (mode) => {
      for (const answer of ["First\n\nLast", "NO_REPLY"]) {
        const bus = createLilacBus(createInMemoryRawBus());
        const pluginManager = corePrimaryTestPluginManager();
        const settled = deferred<void>();
        const events: NativeOutputEvent[] = [];
        const nativeTranscripts = new TemporaryTranscriptStore();
        const runner = await startBusAgentRunner({
          bus,
          pluginManager,
          transcriptStore: nativeTranscripts,
          config: scriptedModelConfig(),
          subscriptionId: `native-${mode}-${answer}`,
          nativeExecution: {
            validate: () => Result.ok({ safetyMode: "restricted" }),
            settled: async () => Result.ok(undefined),
          },
          reportFatalPanic: throwPanic,
          onRequestSettled: () => settled.resolve(undefined),
          issueControlCapability: () => ({ capability: "native-test", principal: null }),
          createNativeOutput: ({ requestId }) =>
            createNativeOutputPublisher({
              requestId,
              threadId: "thread",
              turnId: "turn",
              generation: 0,
              attemptId: "attempt",
              mode,
              publish: async (event) => {
                events.push(event);
                return Result.ok(undefined);
              },
            }),
          createAgent: scriptedAgent("native-output", async () => {
            settled.resolve(undefined);
            return level1TextStep(answer);
          }),
        });
        try {
          const requestDeliveryId = crypto.randomUUID();
          await publishRunnerRequest({
            bus,
            requestDeliveryId,
            requestId: "native:output:test",
            sessionId: "native:output",
            requestClient: "native",
            text: "answer",
            raw: {
              authenticatedActor: { platform: "native", userId: "starter" },
              authenticatedOrigin: {
                platform: "native",
                userId: "starter",
                messageRef: { platform: "native", channelId: "output", messageId: "test" },
              },
              native: {
                requestId: "native:output:test",
                requestDeliveryId,
                threadId: "output",
                authorUserId: "author",
                starterUserId: "starter",
                turnId: "turn",
                inputId: "test",
                historyGeneration: 0,
              },
            },
          });
          await settled.promise;
          await runner.waitForIdle();
          const chunks = events.flatMap((event) =>
            event.payload.type === "text" ? [event.payload.text] : [],
          );
          const expected =
            answer === "NO_REPLY" ? [] : mode === "paragraph" ? ["First\n\n", "Last"] : [answer];
          expect(chunks).toEqual(expected);
          expect(events.at(-1)?.payload).toEqual({ type: "terminal", state: "complete" });
          const canonical = transcriptResultValue(
            nativeTranscripts.getRequestTranscript({ requestId: "native:output:test" }),
          );
          expect(
            canonical?.messages.some(
              (message) =>
                message.role === "user" && JSON.stringify(message.content).includes("answer"),
            ),
          ).toBe(true);
        } finally {
          await runner.stop();
          nativeTranscripts.close();
          await pluginManager.destroy();
          await bus.close();
        }
      }
    },
  );

  it("keeps output-bearing WAL checkpoints and terminal markers behind durable native publication", async () => {
    const bus = createLilacBus(createInMemoryRawBus());
    const pluginManager = corePrimaryTestPluginManager();
    const settled = deferred<void>();
    const attempted = deferred<void>();
    const release = deferred<void>();
    const checkpoints: AgentRunCheckpointV1[] = [];
    let terminals = 0;
    let outputDurable = false;
    const { store, requestDelivery } = openRequestDelivery();
    const runner = await startBusAgentRunner({
      requestDelivery,
      bus,
      pluginManager,
      config: scriptedModelConfig(),
      subscriptionId: "native-output-barrier",
      reportFatalPanic: throwPanic,
      onRequestSettled: () => settled.resolve(undefined),
      issueControlCapability: () => ({ capability: "native-test", principal: null }),
      agentRunJournal: testJournal({
        writeCheckpoint: (handle, checkpoint) => {
          if (JSON.stringify(checkpoint.messages).includes("visible answer"))
            expect(outputDurable).toBe(true);
          checkpoints.push(checkpoint);
          return advanceJournal(handle);
        },
        markTerminal: (handle) => {
          terminals += 1;
          expect(outputDurable).toBe(true);
          return advanceJournal(handle);
        },
      }),
      createNativeOutput: ({ requestId }) =>
        createNativeOutputPublisher({
          requestId,
          threadId: "thread",
          turnId: "turn",
          generation: 0,
          attemptId: "attempt",
          mode: "complete",
          publish: async () => {
            attempted.resolve(undefined);
            await release.promise;
            outputDurable = true;
            return Result.ok(undefined);
          },
        }),
      createAgent: scriptedAgent("native-output", async () => {
        settled.resolve(undefined);
        return level1TextStep("visible answer");
      }),
    });
    try {
      const requestDeliveryId = crypto.randomUUID();
      prepareGithubRequest(store, {
        requestDeliveryId,
        requestId: "github:native-barrier:test",
        sessionId: "native-barrier",
        messages: [{ role: "user", content: "answer" }],
      });
      await publishRunnerRequest({
        bus,
        requestDeliveryId,
        requestId: "github:native-barrier:test",
        sessionId: "native-barrier",
        text: "answer",
      });
      await attempted.promise;
      expect(
        checkpoints.some((checkpoint) =>
          JSON.stringify(checkpoint.messages).includes("visible answer"),
        ),
      ).toBe(false);
      expect(terminals).toBe(0);
      release.resolve(undefined);
      await settled.promise;
      await runner.waitForIdle();
      expect(
        checkpoints.some((checkpoint) =>
          JSON.stringify(checkpoint.messages).includes("visible answer"),
        ),
      ).toBe(true);
      expect(terminals).toBe(1);
    } finally {
      release.resolve(undefined);
      await runner.stop();
      await pluginManager.destroy();
      store.close();
      await bus.close();
    }
  });

  it("retains the previous WAL boundary and omits terminal markers after native publication failure", async () => {
    const bus = createLilacBus(createInMemoryRawBus());
    const pluginManager = corePrimaryTestPluginManager();
    const settled = deferred<void>();
    const checkpoints: AgentRunCheckpointV1[] = [];
    let terminals = 0;
    const { store, requestDelivery } = openRequestDelivery();
    const runner = await startBusAgentRunner({
      requestDelivery,
      bus,
      pluginManager,
      config: scriptedModelConfig(),
      subscriptionId: "native-output-failure",
      reportFatalPanic: throwPanic,
      onRequestSettled: () => settled.resolve(undefined),
      issueControlCapability: () => ({ capability: "native-test", principal: null }),
      agentRunJournal: testJournal({
        writeCheckpoint: (handle, checkpoint) => {
          checkpoints.push(checkpoint);
          return advanceJournal(handle);
        },
        markTerminal: (handle) => {
          terminals += 1;
          return advanceJournal(handle);
        },
      }),
      createNativeOutput: ({ requestId }) =>
        createNativeOutputPublisher({
          requestId,
          threadId: "thread",
          turnId: "turn",
          generation: 0,
          attemptId: "attempt",
          mode: "complete",
          publish: async () =>
            Result.err(new NativeOutputPublishFailed({ message: "unavailable" })),
        }),
      createAgent: scriptedAgent("native-output", async () => {
        settled.resolve(undefined);
        return level1TextStep("visible answer");
      }),
    });
    try {
      const requestDeliveryId = crypto.randomUUID();
      prepareGithubRequest(store, {
        requestDeliveryId,
        requestId: "github:native-failure:test",
        sessionId: "native-failure",
        messages: [{ role: "user", content: "answer" }],
      });
      await publishRunnerRequest({
        bus,
        requestDeliveryId,
        requestId: "github:native-failure:test",
        sessionId: "native-failure",
        text: "answer",
      });
      await settled.promise;
      await runner.waitForIdle();
      expect(
        checkpoints.some((checkpoint) =>
          JSON.stringify(checkpoint.messages).includes("visible answer"),
        ),
      ).toBe(false);
      expect(terminals).toBe(0);
    } finally {
      await runner.stop();
      await pluginManager.destroy();
      store.close();
      await bus.close();
    }
  });
});

describe("native output WAL recovery frontier", () => {
  it("tells the model about a tool call that a restart interrupted", async () => {
    let prompt: Parameters<MockLanguageModelV4["doStream"]>[0]["prompt"] | undefined;
    await using harness = await startScriptedRunner({
      startPaused: true,
      doStream: async (options) => {
        prompt = options.prompt;
        return level1TextStep("resumed");
      },
    });
    const accepted = acceptedRunnerDelivery({
      requestDeliveryId: crypto.randomUUID(),
      requestId: "github:interrupted-call:request",
      sessionId: "interrupted-call",
      queue: "prompt",
      messages: [{ role: "user", content: "deploy it" }],
    });
    const call = { toolCallId: "deploy-1", toolName: "bash" };
    const head = activeRecoveryHead(accepted, 2, {
      checkpoint: {
        version: 1,
        messages: [
          { role: "user", content: "deploy it" },
          {
            role: "assistant",
            content: [{ type: "tool-call", ...call, input: { command: "deploy" } }],
          },
        ],
        retainedRequestDeliveries: [],
      },
    });
    transcriptResultValue(await harness.runner.resumeAcceptedDelivery(accepted, head));
    harness.runner.activate();
    await harness.runner.waitForIdle();
    expect(prompt?.find((message) => message.role === "assistant")?.content).toMatchObject([call]);
    expect(prompt?.find((message) => message.role === "tool")?.content).toMatchObject([
      { ...call, output: { type: "error-text", value: INTERRUPTED_TOOL_CALL_ERROR } },
    ]);
  });

  it("passes the recovered frontier to publication before resuming provider work", async () => {
    const bus = createLilacBus(createInMemoryRawBus());
    const pluginManager = corePrimaryTestPluginManager();
    const started = deferred<void>();
    const nativeEvents: NativeOutputEvent[] = [];
    let observedFrontier: { ordinal: number; position: number } | undefined;
    const runner = await startBusAgentRunner({
      bus,
      pluginManager,
      startPaused: true,
      subscriptionId: "native-frontier-recovery",
      config: scriptedModelConfig(),
      reportFatalPanic: throwPanic,
      issueControlCapability: () => ({ capability: "native-frontier", principal: null }),
      createNativeOutput: ({ requestId, recoveryOutputFrontier }) => {
        observedFrontier = recoveryOutputFrontier;
        return createNativeOutputPublisher({
          requestId,
          threadId: "thread",
          turnId: "turn",
          generation: 0,
          attemptId: "new-attempt",
          previousAttemptId: "old-attempt",
          recoveryFrontier: recoveryOutputFrontier,
          mode: "complete",
          publish: async (event) => {
            nativeEvents.push(event);
            return Result.ok(undefined);
          },
        });
      },
      createAgent: scriptedAgent("native-frontier", async () => {
        started.resolve(undefined);
        return level1TextStep("resumed");
      }),
    });
    const accepted = acceptedRunnerDelivery({
      requestDeliveryId: crypto.randomUUID(),
      requestId: "github:frontier:request",
      sessionId: "frontier",
      queue: "prompt",
      messages: [{ role: "user", content: "continue" }],
    });
    const head = activeRecoveryHead(accepted, 2, {
      checkpoint: {
        version: 1,
        messages: [{ role: "user", content: "continue" }],
        retainedRequestDeliveries: [],
        nativeOutput: { ordinal: 17, position: 9 },
      },
    });
    try {
      transcriptResultValue(await runner.resumeAcceptedDelivery(accepted, head));
      runner.activate();
      await started.promise;
      await runner.waitForIdle();
      expect(observedFrontier).toEqual({ ordinal: 17, position: 9 });
      expect(nativeEvents[0]?.ordinal).toBe(18);
      expect(nativeEvents[0]?.payload).toEqual({
        type: "reset",
        previousAttemptId: "old-attempt",
        retainThroughOrdinal: 17,
      });
      const firstText = nativeEvents.find((event) => event.payload.type === "text");
      expect(firstText?.payload).toMatchObject({ type: "text", position: 10 });
    } finally {
      await runner.stop();
      await pluginManager.destroy();
      await bus.close();
    }
  });
});

describe("restart after a finished answer", () => {
  const question: StoredMessageV1 = { role: "user", content: "what is the answer?" };

  /** Runs one request, stops the runner and returns the last checkpoint that it stored. */
  async function lastCheckpointOf(input: {
    requestId: string;
    doStream: Parameters<typeof startScriptedRunner>[0]["doStream"];
    modelStarted: Promise<void>;
    messages?: StoredMessageV1[];
    config?: RunnerParams["config"];
  }) {
    const checkpoints: AgentRunCheckpointV1[] = [];
    await using harness = await startScriptedRunner({
      startPaused: true,
      ...(input.config ? { config: input.config } : {}),
      pluginManager: corePrimaryTestPluginManager(undefined, level1TestToolset()),
      agentRunJournal: testJournal({
        writeCheckpoint: (handle, checkpoint) => {
          checkpoints.push(checkpoint);
          return advanceJournal(handle);
        },
      }),
      doStream: input.doStream,
    });
    const accepted = acceptedRunnerDelivery({
      requestDeliveryId: crypto.randomUUID(),
      requestId: input.requestId,
      sessionId: "restarted",
      queue: "prompt",
      messages: input.messages ?? [question],
    });
    transcriptResultValue(await harness.runner.resumeAcceptedDelivery(accepted));
    harness.runner.activate();
    await input.modelStarted;
    await harness.runner.beginDrain({ deadlineMs: 500 });
    const last = checkpoints.at(-1);
    if (!last) throw new Error("The run stored no checkpoint");
    return last;
  }

  async function resume(input: {
    requestId: string;
    checkpoint: AgentRunCheckpointV1;
    sessionId?: string;
    steer?: string;
    jobs?: RunnerParams["jobs"];
    config?: RunnerParams["config"];
  }) {
    const prompts: string[] = [];
    const finalTexts: string[] = [];
    const nativeEvents: NativeOutputEvent[] = [];
    const checkpoints: AgentRunCheckpointV1[] = [];
    let recoveredTexts: readonly string[] | undefined;
    const transcripts = new TemporaryTranscriptStore();
    await using harness = await startScriptedRunner({
      startPaused: true,
      transcriptStore: transcripts,
      jobs: input.jobs,
      ...(input.config ? { config: input.config } : {}),
      issueHeartbeatCapability: () => "heartbeat-capability",
      agentRunJournal: testJournal({
        writeCheckpoint: (handle, checkpoint) => {
          checkpoints.push(checkpoint);
          return advanceJournal(handle);
        },
      }),
      createNativeOutput: (output) => {
        recoveredTexts = output.recoveredTexts;
        return createNativeOutputPublisher({
          requestId: output.requestId,
          threadId: "thread",
          turnId: "turn",
          generation: 0,
          attemptId: "second-attempt",
          recoveryFrontier: output.recoveryOutputFrontier,
          mode: "complete",
          publish: async (event) => {
            nativeEvents.push(event);
            return Result.ok(undefined);
          },
        });
      },
      doStream: async ({ prompt }) => {
        prompts.push(JSON.stringify(prompt.filter(({ role }) => role !== "system")));
        return level1TextStep("second answer");
      },
    });
    const replies = transcriptResultValue(
      await harness.bus.subscribeTopic(
        outReqTopic(input.requestId),
        { mode: "tail", offset: { type: "now" } },
        async (message) => {
          if (message.type === lilacEventTypes.EvtAgentOutputResponseText)
            finalTexts.push(message.data.finalText);
          return Result.ok(undefined);
        },
        () => "dead-letter",
      ),
    );
    const request = {
      requestId: input.requestId,
      sessionId: input.sessionId ?? "restarted",
    };
    const accepted = acceptedRunnerDelivery({
      ...request,
      requestDeliveryId: crypto.randomUUID(),
      queue: "prompt",
      messages: [question],
    });
    const head = activeRecoveryHead(accepted, 2, { checkpoint: input.checkpoint });
    const lifecycle = await harness.observe(input.requestId);
    transcriptResultValue(await harness.runner.resumeAcceptedDelivery(accepted, head));
    if (input.steer) {
      const steer = acceptedRunnerDelivery({
        ...request,
        requestDeliveryId: crypto.randomUUID(),
        queue: "steer",
        messages: [{ role: "user", content: input.steer }],
      });
      transcriptResultValue(await harness.runner.resumeAcceptedDelivery(steer));
    }
    harness.runner.activate();
    await expect(lifecycle.terminal).resolves.toBe("resolved");
    await harness.runner.waitForIdle();
    await replies.stop();
    const saved = getRequestTranscript(transcripts, { requestId: input.requestId });
    transcripts.close();
    return {
      prompts,
      finalTexts,
      recoveredTexts,
      nativeTexts: nativeEvents.flatMap(({ payload }) =>
        payload.type === "text" ? [payload.text] : [],
      ),
      nativeEnd: nativeEvents.at(-1)?.payload,
      saved,
      checkpoint: checkpoints.at(-1),
    };
  }

  const finishedAnswer = (requestId: string) => {
    const started = deferred<void>();
    return lastCheckpointOf({
      requestId,
      doStream: async () => {
        started.resolve(undefined);
        return level1TextStep("first answer");
      },
      modelStarted: started.promise,
    });
  };

  it("ends the run with the stored answer and does not ask the model again", async () => {
    const requestId = "github:restarted:finished";
    const resumed = await resume({ requestId, checkpoint: await finishedAnswer(requestId) });

    expect(resumed.prompts).toEqual([]);
    expect(resumed.recoveredTexts).toEqual(["first answer", "first answer"]);
    expect(resumed.finalTexts).toEqual(["first answer"]);
    expect(resumed.nativeTexts).toEqual([]);
    expect(resumed.nativeEnd).toEqual({ type: "terminal", state: "complete" });
    expect(resumed.saved?.finalText).toBe("first answer");
    expect(resumed.saved?.messages).toMatchObject([
      { role: "assistant", content: [{ type: "text", text: "first answer" }] },
    ]);
  });

  it("answers a message that arrived after the stored answer", async () => {
    const requestId = "github:restarted:steered";
    const resumed = await resume({
      requestId,
      checkpoint: await finishedAnswer(requestId),
      steer: "and why?",
    });

    expect(resumed.prompts).toHaveLength(1);
    expect(resumed.prompts[0]).toContain("and why?");
    expect(resumed.prompts[0]).not.toContain("the server restarted");
    expect(resumed.finalTexts).toEqual(["first answer\n\nsecond answer"]);
    expect(resumed.nativeTexts).toEqual(["second answer"]);
  });

  it("ends the run with all that it said around a tool call", async () => {
    const requestId = "github:restarted:tool-call";
    const finishing = deferred<void>();
    let step = 0;
    const checkpoint = await lastCheckpointOf({
      requestId,
      doStream: async () => {
        step += 1;
        if (step === 1)
          return level1TextAndToolCallStep("Checking first.", {
            toolCallId: "check",
            toolName: "builtin",
          });
        finishing.resolve(undefined);
        return level1TextStep("Done.");
      },
      modelStarted: finishing.promise,
    });
    const resumed = await resume({ requestId, checkpoint });

    expect(resumed.prompts).toEqual([]);
    expect(resumed.recoveredTexts).toEqual([
      "Checking first.\n\nDone.",
      "Checking first.",
      "Done.",
    ]);
    expect(resumed.finalTexts).toEqual(["Checking first.\n\nDone."]);
    expect(resumed.nativeTexts).toEqual([]);
    expect(resumed.saved?.finalText).toBe("Checking first.\n\nDone.");
    expect(resumed.saved?.messages.map(({ role }) => role)).toEqual([
      "assistant",
      "tool",
      "assistant",
    ]);
  });

  it("ends the run with the commentary that came before the answer", async () => {
    const requestId = "github:restarted:commentary";
    const started = deferred<void>();
    const checkpoint = await lastCheckpointOf({
      requestId,
      doStream: async () => {
        started.resolve(undefined);
        return level1PhasedTextStep();
      },
      modelStarted: started.promise,
    });
    const resumed = await resume({ requestId, checkpoint });

    expect(resumed.prompts).toEqual([]);
    expect(resumed.finalTexts).toEqual(["Commentary.\n\nFinal answer."]);
    expect(resumed.recoveredTexts?.slice(1)).toHaveLength(2);
  });

  it.each([
    { name: "another question", steer: "and why?" },
    { name: "the same question again", steer: "what is the answer?" },
  ])("keeps both answers when a second restart follows $name", async ({ steer }) => {
    const requestId = "github:restarted:steered-twice";
    const steered = await resume({
      requestId,
      checkpoint: await finishedAnswer(requestId),
      steer,
    });
    if (!steered.checkpoint) throw new Error("The resumed run stored no checkpoint");
    const resumed = await resume({ requestId, checkpoint: steered.checkpoint });

    expect(resumed.prompts).toEqual([]);
    expect(resumed.finalTexts).toEqual(["first answer\n\nsecond answer"]);
    expect(resumed.nativeTexts).toEqual([]);
    expect(resumed.saved?.messages).toEqual(steered.saved?.messages);
    expect(resumed.saved?.messages.map(({ role }) => role)).toEqual([
      "assistant",
      "user",
      "assistant",
    ]);
  });

  it("saves only the reply when a compaction shortened the conversation before it", async () => {
    const requestId = "github:restarted:compacted";
    const config = scriptedModelConfig();
    config.models.capability = {
      forceUnknownProviders: ["openrouter"],
      overrides: { "openrouter/openai/gpt-4o": { limit: { context: 4_000, output: 1_000 } } },
    };
    const finishing = deferred<void>();
    let step = 0;
    const checkpoint = await lastCheckpointOf({
      requestId,
      config,
      messages: [
        ...Array.from({ length: 40 }, (_, index): StoredMessageV1 => ({
          role: index % 2 === 0 ? "user" : "assistant",
          content: `earlier message ${index} ${"x".repeat(index % 2 === 0 ? 10_000 : 0)}`,
        })),
        { role: "user", content: "what is the answer?" },
      ],
      doStream: async (options) => {
        if (level1OfferedToolNames(options).length === 0) return level1TextStep("## Summary");
        step += 1;
        if (step === 1)
          return level1TextAndToolCallStep("Checking first.", {
            toolCallId: "check",
            toolName: "builtin",
          });
        finishing.resolve(undefined);
        return level1TextStep("Done.");
      },
      modelStarted: finishing.promise,
    });
    expect(checkpoint.messages.length).toBeLessThan(40);
    const resumed = await resume({ requestId, checkpoint });

    expect(resumed.prompts).toEqual([]);
    expect(resumed.finalTexts).toEqual(["Checking first.\n\nDone."]);
    expect(resumed.saved?.messages.map(({ role }) => role)).toEqual([
      "assistant",
      "tool",
      "assistant",
    ]);
  });

  const finishedCheckpoint = (
    messages: StoredMessageV1[],
    finishedReply: NonNullable<AgentRunCheckpointV1["finishedReply"]>,
  ): AgentRunCheckpointV1 => ({
    version: 1,
    messages,
    retainedRequestDeliveries: [],
    finishedReply,
  });
  const said = (text: string, phase?: "commentary" | "final_answer") => ({
    type: "text" as const,
    text,
    ...(phase ? { providerOptions: { openai: { phase } } } : {}),
  });
  const calledTool = (text: ReturnType<typeof said>): StoredMessageV1[] => {
    const call = { toolCallId: "check", toolName: "builtin" };
    return [
      { role: "assistant", content: [text, { type: "tool-call", ...call, input: {} }] },
      {
        role: "tool",
        content: [{ type: "tool-result", ...call, output: { type: "text", value: "found" } }],
      },
    ];
  };

  it("recognizes a heartbeat acknowledgement that followed commentary", async () => {
    const requestId = "heartbeat:1";
    const context = buildGeneratedMessage({
      kind: "heartbeat_context",
      id: `${requestId}:heartbeat-context`,
      content: "context",
    });
    const resumed = await resume({
      requestId,
      sessionId: HEARTBEAT_SESSION_ID,
      checkpoint: finishedCheckpoint(
        [
          question,
          ...transcriptResultValue(projectStoredMessagesV1([context])),
          ...calledTool(said("Looking.", "commentary")),
          { role: "assistant", content: [said("HEARTBEAT_OK", "final_answer")] },
        ],
        { start: 2, text: "Looking.\n\nHEARTBEAT_OK" },
      ),
    });

    expect(resumed.prompts).toEqual([]);
    expect(resumed.finalTexts).toEqual([""]);
  });

  describe("when the checkpoint lacks the heartbeat context", () => {
    const withHeartbeat = scriptedModelConfig({ surface: { heartbeat: { enabled: true } } });

    it("ends the run with the stored answer", async () => {
      const requestId = "github:restarted:heartbeat";
      const resumed = await resume({
        requestId,
        checkpoint: await finishedAnswer(requestId),
        config: withHeartbeat,
      });

      expect(resumed.prompts).toEqual([]);
      expect(resumed.finalTexts).toEqual(["first answer"]);
      expect(resumed.saved?.messages.map(({ role }) => role)).toEqual(["assistant"]);
    });

    it("saves both answers when a message follows the stored one", async () => {
      const requestId = "github:restarted:heartbeat-steered";
      const resumed = await resume({
        requestId,
        checkpoint: await finishedAnswer(requestId),
        config: withHeartbeat,
        steer: "and why?",
      });

      expect(resumed.prompts).toHaveLength(1);
      expect(resumed.prompts[0]).toContain("heartbeat");
      expect(resumed.finalTexts).toEqual(["first answer\n\nsecond answer"]);
      expect(resumed.saved?.messages.map(({ role }) => role)).toEqual([
        "assistant",
        "user",
        "user",
        "assistant",
      ]);
    });
  });

  it("recovers no text that the run took back", async () => {
    const call = { toolCallId: "skip", toolName: "skip_reply" };
    const resumed = await resume({
      requestId: "github:restarted:taken-back",
      checkpoint: finishedCheckpoint(
        [
          question,
          {
            role: "assistant",
            content: [
              said("Taken back."),
              { type: "tool-call", ...call, input: { reason: "Not for me." } },
            ],
          },
          {
            role: "tool",
            content: [
              { type: "tool-result", ...call, output: { type: "text", value: "Reply skipped." } },
            ],
          },
          { role: "user", content: "and why?" },
          { role: "assistant", content: "an answer" },
        ],
        { start: 1, text: "an answer" },
      ),
    });

    expect(resumed.recoveredTexts).toEqual(["an answer", "an answer"]);
  });

  it("saves the whole reply when a job ended during the restart", async () => {
    let pending = true;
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
    } as unknown as NonNullable<RunnerParams["jobs"]>;
    const resumed = await resume({
      requestId: "github:restarted:job",
      checkpoint: finishedCheckpoint(
        [question, ...calledTool(said("Looking.")), { role: "assistant", content: "an answer" }],
        { start: 1, text: "Looking.\n\nan answer" },
      ),
      jobs,
    });

    expect(resumed.finalTexts).toEqual(["Looking.\n\nan answer\n\nsecond answer"]);
    expect(resumed.saved?.messages.map(({ role }) => role)).toEqual([
      "assistant",
      "tool",
      "assistant",
      "user",
      "assistant",
    ]);
  });

  it("continues an answer that a stop interrupted", async () => {
    const requestId = "github:restarted:interrupted";
    const streaming = deferred<void>();
    const checkpoint = await lastCheckpointOf({
      requestId,
      doStream: async ({ abortSignal }) => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "text-start", id: "text" });
            controller.enqueue({ type: "text-delta", id: "text", delta: "first half" });
            controller.enqueue({ type: "text-end", id: "text" });
            abortSignal?.addEventListener("abort", () => controller.error(abortSignal.reason));
            streaming.resolve(undefined);
          },
        }),
      }),
      modelStarted: streaming.promise,
    });
    expect(JSON.stringify(checkpoint.messages.at(-1))).toContain("first half");
    const resumed = await resume({ requestId, checkpoint });

    expect(resumed.prompts).toHaveLength(1);
    expect(resumed.recoveredTexts).toBeUndefined();
    expect(resumed.prompts[0]).toContain("the server restarted");
    expect(resumed.finalTexts).toEqual(["second answer"]);
  });
});
