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
import { existsSync } from "node:fs";
import {
  buildCoreLineageManifestV2,
  createLilacBus,
  repeatPublications,
  lilacEventTypes,
  outReqTopic,
  type StoredMessageV1,
} from "@stanley2058/lilac-event-bus";
import { parseCoreConfigV2ToUniversal } from "@stanley2058/lilac-utils";
import { APICallError, jsonSchema, tool, type ModelMessage } from "ai";
import { SERVER_COMPACTION_REQUEST_HEADER } from "@stanley2058/lilac-utils/server-compaction-request";
import { MockLanguageModelV4 } from "ai/test";
import { Result } from "better-result";
import { createMemoryBlobStore, type BlobStore } from "@stanley2058/lilac-blob-storage";
import {
  AiSdkPiAgent,
  buildGeneratedMessage,
  generatedMessageMetadata,
  INTERRUPTED_TOOL_CALL_ERROR,
} from "@stanley2058/lilac-agent";
import { type ClaudeNativeSessionStart } from "@stanley2058/lilac-claude-code-bridge";
import {
  buildDeferredSubagentResultMessages,
  type BusAgentRunnerRequestDelivery,
} from "../../../src/surface/bridge/bus-agent-runner";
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
import { AnswerStoreFailed } from "@stanley2058/lilac-request-delivery/answer-store";
import { createTestAnswers } from "../../../../../packages/request-delivery/tests/helpers/answer-store";
import {
  RequestDeliveryCoordinator,
  RequestDeliverySqliteFailure,
  SqliteRequestDeliveryStore,
  coreRequestDeliveryCodecs,
  createCoreRequestDeliveryAdmission,
} from "@stanley2058/lilac-request-delivery";
import type {
  AuthenticatedSurfaceOrigin,
  MsgRef,
} from "@stanley2058/lilac-surface-contracts/types";
import type { JobEvent } from "@stanley2058/lilac-execution/jobs/job-domain";
import type { JobEventReader } from "@stanley2058/lilac-execution/jobs/job-service";
import { buildJobEventMessage } from "@stanley2058/lilac-execution/jobs/job-events";
import { HEARTBEAT_SESSION_ID } from "@stanley2058/lilac-surface-contracts/heartbeat-session";
import { testDeliveriesRemainOpenOnPolicyStop } from "../../../../../packages/event-bus/tests/helpers/result-raw-bus";
import {
  type RunnerParams,
  startScriptedRunner,
  temporaryTranscriptStore,
  scriptedModelConfig,
  temporaryDirectory,
  panicCommand,
  FICTIONAL_OPENAI_MODELS,
  TEST_BLOB_STORE,
  level1PhasedTextStep,
  level1TestToolset,
  level1TextAndToolCallStep,
  level1TextStep,
  level1ToolCallStep,
  level1OfferedToolNames,
  createInMemoryRawBus,
  idleJobs,
  originCapability,
  originRaw,
  acceptedRunnerDelivery,
  corePrimaryTestPluginManager,
  admitPrimarySurface,
  extendPrimaryManifest,
  claudeRun,
} from "./bus-agent-runner-test-support";
import { useTestBlobStore } from "./bus-agent-runner-test-support";
import { fixture as nativeFixture } from "../../../../../packages/surface-native/tests/execution-fixture";
import { nativeDeliveryState } from "@stanley2058/lilac-surface-native/runtime";
import { corePreparedRequestEnvelopeSchema } from "@stanley2058/lilac-request-delivery/core-integration";

useTestBlobStore();

type TestJournal = NonNullable<RunnerParams["agentRunJournal"]>;

function openRequestDelivery(blobStore: BlobStore = TEST_BLOB_STORE, now = Date.now) {
  const store = new SqliteRequestDeliveryStore({
    dbPath: ":memory:",
    codecs: coreRequestDeliveryCodecs,
  });
  const requestDelivery = new RequestDeliveryCoordinator({
    store,
    now,
    blobStore,
    admission: createCoreRequestDeliveryAdmission(blobStore),
  });
  return { store, requestDelivery, [Symbol.dispose]: () => store.close() };
}

async function blobStoreHoldingFirstUpload() {
  const uploadStarted = Promise.withResolvers<void>();
  const releaseUpload = Promise.withResolvers<void>();
  const baseBlobStore = (await createMemoryBlobStore()).unwrap();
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
  return {
    blobStore,
    uploadStarted,
    releaseUpload,
    [Symbol.asyncDispose]: async () => {
      await baseBlobStore.close({ deadlineAtMs: Date.now() + 1_000 });
    },
  };
}

const firstDeliveryAt = Date.now() - 1_000;

type TestDeliveryStore = ReturnType<typeof openRequestDelivery>["store"];
type PreparedRequest = Parameters<TestDeliveryStore["prepare"]>[0];

function prepareGithubRequest(
  store: TestDeliveryStore,
  input: {
    requestDeliveryId: string;
    requestId: string;
    sessionId: string;
    queue?: "prompt" | "steer" | "interrupt";
    messages: PreparedRequest["envelope"]["data"]["messages"];
    raw?: unknown;
    inputHandles?: PreparedRequest["inputHandles"];
    createdAt?: number;
  },
) {
  store
    .prepare({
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
      createdAt: input.createdAt ?? firstDeliveryAt,
    })
    .unwrap();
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
    createdAt: accepted.createdAt,
    updatedAt: accepted.acceptedAt,
    ...checkpoints,
  };
}

function idleLiveParentBridge(
  close: () => Promise<void>,
  cancelAll: (detail: string) => Promise<void> = async () => undefined,
) {
  return {
    registerParent: () => ({
      ready: Promise.resolve(),
      snapshot: () => ({
        signalVersion: 0,
        hasPendingCompletions: false,
        hasOutstandingRuns: false,
      }),
      waitForSignalSince: async () => undefined,
      listUnreadIdentities: () => [],
      listRead: () => [],
      listPendingSettledAsync: async () => [],
      acknowledge: () => undefined,
      isPending: () => false,
      clearMaterializationFailure: () => undefined,
      recordMaterializationFailure: () => 0,
      cancelAll,
      close,
    }),
  } as unknown as NonNullable<RunnerParams["workflowLiveParentBridge"]>;
}

describe("interactive expiry during compaction", () => {
  const day = 24 * 60 * 60_000;
  it.each([
    ["preparation", []],
    ["between chunks", ["summary"]],
    ["before server", ["summary"]],
    ["summary retry", ["summary"]],
    ["server retry", ["summary", "server"]],
    ["still current", ["summary", "server", "main"]],
  ] as const)(
    "checks each dispatch against the last progress time, expiry at %s",
    async (suspension, expected) => {
      let now = Date.now();
      using delivery = openRequestDelivery(TEST_BLOB_STORE, () => now);
      const { store, requestDelivery } = delivery;
      const requestDeliveryId = crypto.randomUUID();
      const sessionId = "compact";
      const requestId = "github:compact:1";
      const messages: StoredMessageV1[] = [];
      for (let i = 0; i < (suspension === "between chunks" ? 3 : 1); i++) {
        messages.push(
          { role: "user", content: `question ${i} ${"word ".repeat(12_500)}` },
          { role: "assistant", content: "earlier answer" },
        );
      }
      messages.push({ role: "user", content: "the next question" });
      prepareGithubRequest(store, {
        requestDeliveryId,
        requestId,
        sessionId,
        messages,
        createdAt: now,
      });
      await requestDelivery.handleDelivery(requestDeliveryId);
      const accepted = requestDelivery.loadAccepted(requestDeliveryId).unwrap()!;
      const config = scriptedModelConfig();
      const model = "openai/test-compaction";
      config.models.main = {
        model,
        ...(suspension === "between chunks" ? {} : { options: { openai_server_compaction: true } }),
      };
      config.models.capability = {
        forceUnknownProviders: ["openai"],
        overrides: { [model]: { limit: { context: 20_000, output: 1_000 } } },
      };
      const calls: string[] = [];
      const clock = spyOn(Date, "now").mockImplementation(() => now);
      try {
        await using harness = await startScriptedRunner({
          config,
          requestDelivery,
          startPaused: true,
          createAgent: (options) =>
            new AiSdkPiAgent({
              ...options,
              beforeStep: async (step) => {
                await options.beforeStep?.(step);
                if (suspension === "preparation") now += day;
                if (suspension === "still current") now += day - 1;
              },
              model: new MockLanguageModelV4({
                doStream: async ({ prompt, headers }) => {
                  const summary = JSON.stringify(prompt).includes("anchored context summarization");
                  const kind = summary
                    ? "summary"
                    : headers?.[SERVER_COMPACTION_REQUEST_HEADER]
                      ? "server"
                      : "main";
                  calls.push(kind);
                  if (suspension === `${kind} retry` && calls.indexOf(kind) === calls.length - 1) {
                    now += day;
                    throw new APICallError({
                      message: "rate limited",
                      url: "https://provider.test",
                      requestBodyValues: {},
                      statusCode: 429,
                      responseHeaders: { "retry-after-ms": "0" },
                      isRetryable: true,
                    });
                  }
                  if (summary && suspension === "between chunks") now += day;
                  if (summary && suspension === "before server") now += day + 1;
                  return level1TextStep("done");
                },
              }),
            }),
        });
        (await harness.runner.resumeAcceptedDelivery(accepted)).unwrap();
        harness.runner.activate();
        await harness.runner.waitForIdle();
        expect(calls).toEqual([...expected]);
        expect(store.load(requestDeliveryId).unwrap()).toMatchObject({
          state: "terminal",
          outcome:
            suspension === "still current"
              ? { kind: "completed" }
              : { kind: "failed", code: "interactive-expired" },
        });
      } finally {
        clock.mockRestore();
      }
    },
  );
});

it("uses the window of the model selected after a config reload during preparation", async () => {
  const config = scriptedModelConfig();
  const bridge = idleLiveParentBridge(async () => undefined);
  const register = bridge.registerParent.bind(bridge);
  bridge.registerParent = (...args) => {
    const model = "openrouter/test/reloaded";
    config.models.main = { model };
    config.models.capability = {
      forceUnknownProviders: ["openrouter"],
      overrides: { [model]: { limit: { context: 8_000, output: 1_000 } } },
    };
    return register(...args);
  };
  let summaries = 0;
  await using harness = await startScriptedRunner({
    config,
    workflowLiveParentBridge: bridge,
    doStream: async ({ prompt }) => {
      if (JSON.stringify(prompt).includes("anchored")) summaries += 1;
      return level1TextStep("done");
    },
  });
  const requestId = "github:reloaded";
  const lifecycle = await harness.observe(requestId);
  await harness.publish({
    requestId,
    sessionId: "reloaded",
    text: "",
    messages: [
      { role: "user", content: "word ".repeat(9_000) },
      { role: "assistant", content: "answer" },
      { role: "user", content: "the next question" },
    ],
  });
  expect(await lifecycle.terminal, JSON.stringify(lifecycle.details)).toBe("resolved");
  expect(summaries).toBeGreaterThan(0);
});

describe("durable accepted runner recovery", () => {
  it.each([false, true])(
    "releases toolset ownership after run completion, cancelled during build=%s",
    async (cancelDuringBuild) => {
      const config = parseCoreConfigV2ToUniversal({});
      config.models.main = { model: "openai/toolset-release" };
      config.models.capability = FICTIONAL_OPENAI_MODELS;
      const buildStarted = Promise.withResolvers<void>();
      const finishBuild = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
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
      await using harness = await startScriptedRunner({
        config,
        pluginManager,
        doStream: async () => {
          modelCalls += 1;
          expect(releases).toBe(0);
          return level1TextStep("finished");
        },
      });
      const { runner } = harness;
      const request = {
        requestId: "github:toolset-release:request",
        sessionId: "toolset-release",
        text: "hold toolset ownership",
      };
      try {
        await harness.publish(request);
        await buildStarted.promise;
        if (cancelDuringBuild) {
          await harness.publish({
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
      }
    },
  );
  it.each(["register", "ready", "terminalize"] as const)(
    "settles preparation failure at parent %s and starts the next session request",
    async (failureStage) => {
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
            listRead: () => [],
            close: async () => {
              closes += 1;
            },
          };
        },
      } as unknown as NonNullable<RunnerParams["workflowLiveParentBridge"]>;
      await using harness = await startScriptedRunner({
        workflowLiveParentBridge,
        onRequestSettled: (id) => {
          settled.push(id);
        },
        requestDelivery: {
          replaceAcceptedWork: () => Result.ok(undefined),
          terminalize: async ({ requestDeliveryId }: { requestDeliveryId: string }) => {
            terminalized.push(requestDeliveryId);
            if (failureStage === "terminalize") {
              return Result.err(new Error("terminal write unavailable"));
            }
            return Result.ok(undefined);
          },
        } as unknown as BusAgentRunnerRequestDelivery,
      });
      const { runner } = harness;
      for (const suffix of ["first", "second"]) {
        const requestDeliveryId = crypto.randomUUID();
        (
          await runner.resumeAcceptedDelivery(
            acceptedRunnerDelivery({
              requestDeliveryId,
              requestId: `github:parent-preparation:${suffix}`,
              sessionId: "parent-preparation",
              queue: "prompt",
              messages: [{ role: "user", content: "exercise preparation cleanup" }],
            }),
          )
        ).unwrap();
        await runner.waitForIdle();
        expect(terminalized).toContain(requestDeliveryId);
        expect(settled).toContain(requestDeliveryId);
      }
      expect(registrations).toBe(2);
      expect(closes).toBe(failureStage === "ready" ? 2 : 0);
      expect(runner.getActiveLevel1Work()).toEqual([]);
    },
  );
  it.each(["handler-throw", "already-accepted"] as const)(
    "does not start provider work for durable admission outcome %s",
    async (failureKind) => {
      const rawBus = createInMemoryRawBus();
      testDeliveriesRemainOpenOnPolicyStop.add(rawBus);
      const bus = createLilacBus(rawBus);
      let modelCalls = 0;
      const requestDelivery = {
        handleDelivery: async () => {
          if (failureKind === "handler-throw") {
            throw new Error("injected delivery handler rejection");
          }
          return { disposition: "commit" as const, reason: "already-accepted" as const };
        },
        replaceAcceptedWork: () => {
          throw new Error("unowned work must not be replaced");
        },
        terminalize: async () => {
          throw new Error("unowned work must not be terminalized");
        },
      } as unknown as BusAgentRunnerRequestDelivery;
      await using harness = await startScriptedRunner({
        bus,
        reportFatalPanic: () => undefined,
        requestDelivery,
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
      const { runner } = harness;
      await harness.publish({
        requestDeliveryId: crypto.randomUUID(),
        requestId: `github:durable-admission:${failureKind}`,
        sessionId: `durable-admission-${failureKind}`,
        text: "must remain parked",
      });
      expect(runner.isSessionBusy(`durable-admission-${failureKind}`)).toBe(false);
      expect(modelCalls).toBe(0);
    },
  );

  it("reconciles accepted work immediately after a post-accept intake failure", async () => {
    using delivery = openRequestDelivery();
    const { store, requestDelivery } = delivery;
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
    await using harness = await startScriptedRunner({
      reportFatalPanic: () => undefined,
      requestDelivery,
      beforeRequestIntake: () => {
        intakeAttempts += 1;
        throw new Error("fail after accepted commit");
      },
      doStream: async () => {
        modelCalls += 1;
        return level1TextStep("reconciled");
      },
    });
    const { runner } = harness;
    const lifecycle = await harness.observe(requestId);
    await harness.publish({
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
    expect(store.load(requestDeliveryId).unwrap().state).toBe("terminal");
  });

  it("retains an applied attached control until the active run terminalizes", async () => {
    using delivery = openRequestDelivery();
    const { store, requestDelivery } = delivery;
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
    const uploaded = (
      await TEST_BLOB_STORE.startUpload({
        source: new TextEncoder().encode("active steering attachment"),
        retention: { kind: "durable" },
      })
    ).unwrap();
    const reference = (await uploaded.completion).unwrap();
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
      createdAt: firstDeliveryAt + 1,
    });
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const steerApplied = Promise.withResolvers<void>();
    const reconciledControlStates: string[] = [];
    const journal = testJournal({
      removeReconciled: () => {
        reconciledControlStates.push(store.load(controlDeliveryId).unwrap().state);
        return Result.ok(undefined);
      },
    });
    let modelCalls = 0;
    await using harness = await startScriptedRunner({
      reportFatalPanic: () => undefined,
      requestDelivery,
      agentRunJournal: journal,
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
    const { runner } = harness;
    const lifecycle = await harness.observe(requestId);
    try {
      await harness.publish({
        requestDeliveryId: activeDeliveryId,
        requestId,
        sessionId,
        text: "stay active",
      });
      await firstStarted.promise;
      (
        await harness.bus.publish(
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
        )
      ).unwrap();
      await steerApplied.promise;
      expect(store.load(controlDeliveryId).unwrap().state).toBe("accepted");
      expect((await TEST_BLOB_STORE.open(reference)).status).toBe("ok");

      releaseFirst.resolve(undefined);
      await expect(lifecycle.terminal).resolves.toBe("resolved");
      await runner.waitForIdle();
      expect(store.load(controlDeliveryId).unwrap().state).toBe("terminal");
      expect(reconciledControlStates).toEqual(["terminal"]);
      (await requestDelivery.maintain()).unwrap();
      expect((await TEST_BLOB_STORE.open(reference)).status).toBe("error");
    } finally {
      releaseFirst.resolve(undefined);
    }
  });

  it("checkpoints a queued control and its retained delivery in the same transition", async () => {
    using delivery = openRequestDelivery();
    const { store, requestDelivery } = delivery;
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
      createdAt: firstDeliveryAt + 1,
    });
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const steerApplied = Promise.withResolvers<void>();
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
    await using harness = await startScriptedRunner({
      reportFatalPanic: () => undefined,
      requestDelivery,
      agentRunJournal: journal,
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
    const { runner } = harness;
    const lifecycle = await harness.observe(requestId);
    try {
      await harness.publish({
        requestDeliveryId: activeDeliveryId,
        requestId,
        sessionId,
        text: "stay active",
      });
      await firstStarted.promise;
      (
        await harness.bus.publish(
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
        )
      ).unwrap();
      await steerApplied.promise;
      expect(store.load(controlDeliveryId).unwrap().state).toBe("accepted");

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
      expect(store.load(controlDeliveryId).unwrap().state).toBe("terminal");
    } finally {
      releaseFirst.resolve(undefined);
    }
  });

  it("continues provider work while a checkpoint blob upload is pending", async () => {
    const order: string[] = [];
    const secondModelStarted = Promise.withResolvers<void>();
    let uploadReleased = false;
    let modelAdvancedBeforeUpload = false;
    using transcriptStore = new TemporaryTranscriptStore();
    await using heldUpload = await blobStoreHoldingFirstUpload();
    const { blobStore, uploadStarted, releaseUpload } = heldUpload;
    const bus = createLilacBus(
      createInMemoryRawBus({
        onPublish: (eventType) => {
          if (eventType === lilacEventTypes.EvtAgentOutputResponseText) order.push("surface-write");
        },
      }),
    );
    using delivery = openRequestDelivery(blobStore);
    const { store, requestDelivery } = delivery;
    const request = {
      requestDeliveryId: crypto.randomUUID(),
      requestId: "github:journal-order:request",
      sessionId: "journal-order",
    };
    prepareGithubRequest(store, {
      ...request,
      messages: [{ role: "user", content: "persist before work" }],
    });
    await using harness = await startScriptedRunner({
      bus,
      reportFatalPanic: () => undefined,
      requestDelivery,
      agentRunJournal: testJournal({
        markTerminal: (handle) => {
          order.push("terminal");
          return advanceJournal(handle);
        },
      }),
      blobStore,
      transcriptStore,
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
    const { runner } = harness;
    const lifecycle = await harness.observe(request.requestId);
    try {
      await harness.publish({ ...request, text: "persist before work" });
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
    }
  });

  it("keeps recovery ownership when the terminal surface publication fails", async () => {
    let terminalSurfaceAttempts = 0;
    const terminalSurfaceFailed = Promise.withResolvers<void>();
    const liveParentClosed = Promise.withResolvers<void>();
    using transcriptStore = new TemporaryTranscriptStore();
    await using heldUpload = await blobStoreHoldingFirstUpload();
    const { blobStore, uploadStarted, releaseUpload } = heldUpload;
    const rawBus = createInMemoryRawBus({
      onPublish: (eventType) => {
        if (eventType !== lilacEventTypes.EvtAgentOutputResponseText) return;
        terminalSurfaceAttempts += 1;
        terminalSurfaceFailed.resolve(undefined);
        throw new Error("injected terminal surface publication failure");
      },
    });
    const bus = createLilacBus(rawBus);
    using delivery = openRequestDelivery(blobStore);
    const { store, requestDelivery } = delivery;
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
    await using harness = await startScriptedRunner({
      bus,
      reportFatalPanic: () => undefined,
      requestDelivery,
      agentRunJournal: journal,
      blobStore,
      transcriptStore,
      workflowLiveParentBridge,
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
    const { runner } = harness;
    const lifecycle = await harness.observe(requestId);
    try {
      await harness.publish({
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

      expect(terminalSurfaceAttempts).toBe(1);
      expect(terminalMarks).toBe(0);
      expect(reconciliations).toBe(0);
      expect(store.load(requestDeliveryId).unwrap().state).toBe("accepted");
    } finally {
      releaseUpload.resolve(undefined);
    }
  });

  describe("when the bus refuses events of a run", () => {
    type PublishedEvent = { type: string; state?: string; finalText?: string };
    const outage = () => new Error("Connection is closed.");
    const refusal = () => new Error("WRONGTYPE Operation against a key");

    async function answerWhile(
      refuse: (event: PublishedEvent, stop: () => void) => Error | undefined,
      answer = () => level1TextStep("the answer"),
    ) {
      const events: PublishedEvent[] = [];
      const attempted: string[] = [];
      const taken = Promise.withResolvers<void>();
      const publications = new AbortController();
      const bus = repeatPublications(
        createLilacBus(
          createInMemoryRawBus({
            onPublish: (type, data) => {
              const event = { ...(data as object), type } as PublishedEvent;
              if (event.state === "running") taken.resolve();
              if (event.finalText !== undefined) attempted.push(event.finalText);
              const failure = refuse(event, () => publications.abort());
              if (failure) throw failure;
              events.push(event);
            },
          }),
        ),
        publications.signal,
      );
      using delivery = openRequestDelivery();
      const requestDeliveryId = crypto.randomUUID();
      const request = { requestId: "github:refused-end:request", sessionId: "refused-end" };
      prepareGithubRequest(delivery.store, {
        ...request,
        requestDeliveryId,
        messages: [{ role: "user", content: "question" }],
      });
      await using harness = await startScriptedRunner({
        bus,
        requestDelivery: delivery.requestDelivery,
        reportFatalPanic: () => undefined,
        doStream: async () => answer(),
      });
      await harness.publish({ ...request, requestDeliveryId, text: "question" });
      await taken.promise;
      await harness.runner.waitForIdle();
      return {
        attempted,
        published: events.map(({ type }) => type),
        finalTexts: events.flatMap(({ finalText }) => (finalText === undefined ? [] : [finalText])),
        ends: events.flatMap(({ state }) =>
          state === "resolved" || state === "failed" || state === "cancelled" ? [state] : [],
        ),
        delivery: delivery.store.load(requestDeliveryId).unwrap().state,
      };
    }

    const times = (count: number, matches: (event: PublishedEvent) => boolean) => {
      let left = count;
      return (event: PublishedEvent) => (matches(event) && left-- > 0 ? outage() : undefined);
    };
    const isEnd = ({ state }: PublishedEvent) => state === "resolved" || state === "failed";
    const isFinalText = ({ finalText }: PublishedEvent) => finalText !== undefined;

    it.each([
      { name: "its end", matches: isEnd },
      { name: "its answer", matches: isFinalText },
      {
        name: "the start of its reply",
        matches: ({ type }: PublishedEvent) => type === lilacEventTypes.EvtRequestReply,
      },
      {
        name: "its start",
        matches: ({ state }: PublishedEvent) => state === "running",
      },
    ])("sends $name again until Redis takes it", async ({ matches }) => {
      expect(await answerWhile(times(2, matches))).toMatchObject({
        published: expect.arrayContaining([lilacEventTypes.EvtRequestReply]),
        finalTexts: ["the answer"],
        ends: ["resolved"],
        delivery: "terminal",
      });
    });

    it("sends the error of a failed run again until Redis takes it", async () => {
      const failing = (): never => {
        throw new Error("synthetic model failure");
      };
      const sent = await answerWhile(
        times(3, (event) => isEnd(event) || isFinalText(event)),
        failing,
      );
      expect(sent.finalTexts).toEqual([expect.stringContaining("synthetic model failure")]);
      expect(sent).toMatchObject({ ends: ["failed"], delivery: "terminal" });
    });

    it("ends a run whose text cannot be taken back", async () => {
      let resets = 0;
      const refuses = ({ type }: PublishedEvent) => {
        if (type !== lilacEventTypes.EvtAgentOutputTextReset) return undefined;
        resets += 1;
        return refusal();
      };
      expect(await answerWhile(refuses, () => level1TextStep("NO_REPLY"))).toMatchObject({
        ends: ["resolved"],
        delivery: "terminal",
      });
      expect(resets).toBeGreaterThan(0);
    });

    it("sends the answer when no end can be sent", async () => {
      expect(await answerWhile((event) => (isEnd(event) ? refusal() : undefined))).toMatchObject({
        finalTexts: ["the answer"],
        ends: [],
        delivery: "terminal",
      });
    });

    it("keeps the request for the next start when the answer cannot be sent", async () => {
      const refuses = (event: PublishedEvent) => (isFinalText(event) ? refusal() : undefined);
      expect(await answerWhile(refuses)).toMatchObject({
        attempted: ["the answer"],
        finalTexts: [],
        delivery: "accepted",
      });
    });

    it.each([
      { name: "answer", matches: isFinalText },
      {
        name: "first event",
        matches: ({ state }: PublishedEvent) => state === "running",
      },
    ])(
      "keeps the request for the next start when Core stops before its $name is sent",
      async ({ matches }) => {
        const sent = await answerWhile((event, stop) => {
          if (!matches(event)) return undefined;
          stop();
          return outage();
        });
        expect(sent).toMatchObject({ finalTexts: [], delivery: "accepted" });
      },
    );
  });

  describe("when a checkpoint that holds a steer cannot be loaded", () => {
    const missingBlob = {
      type: "blob" as const,
      blob: {
        version: 1 as const,
        objectId: `b1_${"11".repeat(16)}`,
        sha256: "22".repeat(32),
        byteLength: 1,
      },
      mediaType: "image/png",
      filename: "missing.png",
    };
    const original: StoredMessageV1 = { role: "user", content: "original question" };

    async function recoverSteeredRun(
      input: { previousMessages?: StoredMessageV1[]; lostAttachment?: boolean } = {},
    ) {
      const attachment = input.lostAttachment
        ? (
            await TEST_BLOB_STORE.startUpload({
              source: new TextEncoder().encode("attachment"),
              retention: { kind: "durable" },
            })
          ).unwrap()
        : undefined;
      const attachmentRef = attachment ? (await attachment.completion).unwrap() : undefined;
      using delivery = openRequestDelivery();
      const { store, requestDelivery } = delivery;
      const request = { requestId: "github:lost-steer:request", sessionId: "lost-steer" };
      const ownerId = crypto.randomUUID();
      const steerId = crypto.randomUUID();
      prepareGithubRequest(store, {
        ...request,
        requestDeliveryId: ownerId,
        messages: [original],
      });
      prepareGithubRequest(store, {
        ...request,
        requestDeliveryId: steerId,
        queue: "steer",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "steer text" },
              ...(attachment
                ? [{ type: "blob" as const, blob: attachment.handle, mediaType: "text/plain" }]
                : []),
            ],
          },
        ],
        raw: { requiresActive: true },
        inputHandles: attachment ? [attachment.handle] : [],
        createdAt: firstDeliveryAt + 1,
      });
      await requestDelivery.handleDelivery(ownerId, "1-0");
      await requestDelivery.handleDelivery(steerId, "2-0");
      const owner = requestDelivery.loadAccepted(ownerId).unwrap();
      if (!owner) throw new Error("The request is not accepted");
      if (attachmentRef) (await TEST_BLOB_STORE.delete(attachmentRef)).unwrap();

      const prompts: string[] = [];
      const notices: string[] = [];
      const bus = createLilacBus(
        createInMemoryRawBus({
          onPublish: (_type, data) => {
            const { error } = data as { error?: string };
            if (error !== undefined) notices.push(error);
          },
        }),
      );
      await using harness = await startScriptedRunner({
        bus,
        startPaused: true,
        requestDelivery,
        agentRunJournal: testJournal({ promotePreviousCheckpoint: advanceJournal }),
        reportFatalPanic: () => undefined,
        doStream: async ({ prompt }) => {
          prompts.push(JSON.stringify(prompt.filter(({ role }) => role !== "system")));
          return level1TextStep("done");
        },
      });
      const lost: AgentRunCheckpointV1 = {
        version: 1,
        messages: [original, { role: "user", content: [missingBlob] }],
        retainedRequestDeliveries: [
          {
            requestDeliveryId: steerId,
            outcome: { kind: "completed", code: "active-input-applied" },
          },
        ],
      };
      const head = activeRecoveryHead(owner, 3, {
        checkpoint: lost,
        ...(input.previousMessages
          ? {
              previousCheckpoint: {
                version: 1,
                messages: input.previousMessages,
                retainedRequestDeliveries: [],
              },
            }
          : {}),
      });
      const lifecycle = await harness.observe(request.requestId);
      (await harness.runner.resumeAcceptedDelivery(owner, head)).unwrap();
      harness.runner.activate();
      await lifecycle.terminal;
      await harness.runner.waitForIdle();
      return {
        prompts,
        notices,
        owner: store.load(ownerId).unwrap().state,
        steer: store.load(steerId).unwrap().state,
      };
    }

    it("gives the steer to the run that starts again from its accepted message", async () => {
      const recovered = await recoverSteeredRun();
      expect(recovered.prompts.at(-1)).toContain("original question");
      expect(recovered.prompts.at(-1)?.split("steer text")).toHaveLength(2);
      expect(recovered).toMatchObject({ owner: "terminal", steer: "terminal" });
    });

    it("gives the steer to the run that continues from the checkpoint before it", async () => {
      const recovered = await recoverSteeredRun({
        previousMessages: [original, { role: "assistant", content: "earlier work" }],
      });
      expect(recovered.prompts.at(-1)).toContain("earlier work");
      expect(recovered.prompts.at(-1)?.split("steer text")).toHaveLength(2);
      expect(recovered).toMatchObject({ owner: "terminal", steer: "terminal" });
    });

    it("tells the user when the steer itself cannot be loaded", async () => {
      const recovered = await recoverSteeredRun({ lostAttachment: true });
      expect(recovered.prompts.at(-1)).toContain("original question");
      expect(recovered.notices).toHaveLength(1);
      expect(recovered).toMatchObject({ owner: "terminal", steer: "terminal" });
    });
  });

  it("ends a native steer first delivered after its target expired", async () => {
    using delivery = openRequestDelivery();
    const { store, requestDelivery } = delivery;
    const native = nativeFixture(undefined, false, (id) =>
      store.state(id).map(nativeDeliveryState),
    );
    const prepare = async () => {
      (await native.execution.kick(native.thread.id)).unwrap();
      const envelope = corePreparedRequestEnvelopeSchema.parse(native.published.at(-1));
      const request = native.request();
      store
        .prepare({
          requestDeliveryId: request.requestDeliveryId,
          requestId: request.requestId,
          envelope,
          inputHandles: [],
          createdAt: Date.now(),
        })
        .unwrap();
      return request;
    };
    try {
      native.submit("first");
      const first = await prepare();
      await requestDelivery.handleDelivery(first.requestDeliveryId);
      const input = native.submit("only while running", "steer");
      const late = await prepare();
      (
        await requestDelivery.terminalize({
          requestDeliveryId: first.requestDeliveryId,
          outcome: { kind: "failed", code: "interactive-expired" },
          transportCommitRequired: false,
        })
      ).unwrap();
      (await native.execution.runnerLifecycle.settled(first, "failed")).unwrap();
      await using harness = await startScriptedRunner({
        requestDelivery,
        nativeExecution: native.execution.runnerLifecycle,
      });
      await harness.publish({
        ...late,
        queue: "steer",
        requestClient: "native",
        text: "only while running",
      });
      await harness.runner.waitForIdle();
      (await native.execution.kick()).unwrap();
      expect(store.state(late.requestDeliveryId).unwrap()).toMatchObject({
        state: "terminal",
        outcome: { kind: "abandoned", code: "target-expired" },
      });
      expect(native.store.getInput(input.inputId).unwrap()).toMatchObject({
        state: "target-ended",
        mode: "steer",
        deliveryId: late.requestDeliveryId,
      });
      expect(native.published).toHaveLength(2);
    } finally {
      native.close();
    }
  });

  it("ends a redelivered control of an expired target without starting a model turn", async () => {
    using delivery = openRequestDelivery();
    const { store, requestDelivery } = delivery;
    const sessionId = "expired-target";
    const target = { requestId: `github:${sessionId}:target`, sessionId };
    const prompt = { ...target, requestDeliveryId: crypto.randomUUID() };
    const steer = { ...target, requestDeliveryId: crypto.randomUUID(), queue: "steer" as const };
    const independent = {
      requestId: `github:${sessionId}:next`,
      requestDeliveryId: crypto.randomUUID(),
      sessionId,
    };
    for (const input of [prompt, steer, independent]) {
      prepareGithubRequest(store, {
        ...input,
        createdAt: Date.now(),
        messages: [{ role: "user", content: input.requestId }],
      });
      await requestDelivery.handleDelivery(input.requestDeliveryId);
    }
    (
      await requestDelivery.terminalize({
        requestDeliveryId: prompt.requestDeliveryId,
        outcome: { kind: "failed", code: "interactive-expired" },
        transportCommitRequired: false,
      })
    ).unwrap();
    const prompts: string[] = [];
    await using harness = await startScriptedRunner({
      requestDelivery,
      startPaused: true,
      doStream: async ({ prompt }) => {
        prompts.push(JSON.stringify(prompt));
        return level1TextStep("done");
      },
    });
    for (const { requestDeliveryId } of [steer, independent]) {
      const record = requestDelivery.loadAccepted(requestDeliveryId).unwrap()!;
      (await harness.runner.resumeAcceptedDelivery(record)).unwrap();
    }
    harness.runner.activate();
    await harness.runner.waitForIdle();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(independent.requestId);
    expect(store.load(steer.requestDeliveryId).unwrap()).toMatchObject({
      state: "terminal",
      outcome: { kind: "abandoned", code: "target-expired" },
    });
  });

  it("waits for an active-only cancel still in transit before resuming a run", async () => {
    using delivery = openRequestDelivery();
    const { store, requestDelivery } = delivery;
    const sessionId = "cancel-in-transit";
    const request = { requestId: `github:${sessionId}:one`, sessionId };
    const prompt = { ...request, requestDeliveryId: crypto.randomUUID() };
    const cancel = {
      ...request,
      requestDeliveryId: crypto.randomUUID(),
      queue: "interrupt" as const,
      raw: { cancel: true, requiresActive: true },
    };
    prepareGithubRequest(store, {
      ...prompt,
      messages: [{ role: "user", content: "first" }],
      createdAt: Date.now(),
    });
    await requestDelivery.handleDelivery(prompt.requestDeliveryId);
    const accepted = requestDelivery.loadAccepted(prompt.requestDeliveryId).unwrap()!;
    prepareGithubRequest(store, { ...cancel, messages: [], createdAt: Date.now() });
    let calls = 0;
    await using harness = await startScriptedRunner({
      requestDelivery,
      startPaused: true,
      doStream: async () => {
        calls++;
        return level1TextStep("unexpected");
      },
    });
    const lifecycle = await harness.observe(request.requestId);
    (
      await harness.runner.resumeAcceptedDelivery(accepted, activeRecoveryHead(accepted, 1, {}))
    ).unwrap();
    harness.runner.activate();
    await harness.publish({ ...cancel, text: "" });
    await lifecycle.terminal;
    await harness.runner.waitForIdle();
    expect(calls).toBe(0);
    expect(store.load(prompt.requestDeliveryId).unwrap()).toMatchObject({
      state: "terminal",
      outcome: { kind: "cancelled" },
    });
    expect(store.load(cancel.requestDeliveryId).unwrap()).toMatchObject({
      state: "terminal",
      outcome: { kind: "completed" },
    });
  });

  it("honors a cancel delivered before Redis reclaims the older prompt", async () => {
    using delivery = openRequestDelivery();
    const { store, requestDelivery } = delivery;
    const sessionId = "reclaimed-after-cancel";
    const request = { requestId: `github:${sessionId}:one`, sessionId };
    const prompt = { ...request, requestDeliveryId: crypto.randomUUID() };
    const cancel = {
      ...request,
      requestDeliveryId: crypto.randomUUID(),
      queue: "interrupt" as const,
      raw: { cancel: true, cancelQueued: true },
    };
    prepareGithubRequest(store, {
      ...prompt,
      messages: [{ role: "user", content: "first" }],
      createdAt: Date.now(),
    });
    prepareGithubRequest(store, { ...cancel, messages: [], createdAt: Date.now() });
    let calls = 0;
    await using harness = await startScriptedRunner({
      requestDelivery,
      doStream: async () => {
        calls++;
        return level1TextStep("unexpected");
      },
    });
    const lifecycle = await harness.observe(request.requestId);
    await harness.publish({ ...cancel, text: "" });
    await harness.publish({ ...prompt, text: "first" });
    await lifecycle.terminal;
    await harness.runner.waitForIdle();
    expect(calls).toBe(0);
    expect(store.load(prompt.requestDeliveryId).unwrap()).toMatchObject({
      state: "terminal",
      outcome: { kind: "cancelled" },
    });
    expect(store.load(cancel.requestDeliveryId).unwrap()).toMatchObject({
      state: "terminal",
      outcome: { kind: "completed" },
    });
  });

  it("ends what a resumed run had taken when a cancel takes it out of the queue", async () => {
    using delivery = openRequestDelivery();
    const { store, requestDelivery } = delivery;
    const sessionId = "cancelled-resumed-run";
    const working = { requestId: `github:${sessionId}:working`, sessionId };
    const waiting = { requestId: `github:${sessionId}:waiting`, sessionId };
    const workingId = crypto.randomUUID();
    const waitingId = crypto.randomUUID();
    const steerId = crypto.randomUUID();
    const cancelId = crypto.randomUUID();
    const messages: StoredMessageV1[] = [{ role: "user", content: "request" }];
    const inputs = [
      { ...working, requestDeliveryId: workingId, messages },
      { ...waiting, requestDeliveryId: waitingId, messages },
      {
        ...waiting,
        requestDeliveryId: steerId,
        queue: "steer" as const,
        messages,
        raw: { requiresActive: true },
      },
    ];
    for (const [index, input] of inputs.entries()) {
      prepareGithubRequest(store, { ...input, createdAt: firstDeliveryAt + index });
      await requestDelivery.handleDelivery(input.requestDeliveryId, `${index + 1}-0`);
    }
    const cancel = {
      ...waiting,
      requestDeliveryId: cancelId,
      queue: "interrupt" as const,
      messages: [],
      raw: { cancel: true, cancelQueued: true },
    };
    prepareGithubRequest(store, { ...cancel, createdAt: firstDeliveryAt + 3 });
    const removed: string[] = [];
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await using harness = await startScriptedRunner({
      startPaused: true,
      requestDelivery,
      agentRunJournal: testJournal({
        removeReconciled: (runId) => {
          removed.push(runId);
          return Result.ok(undefined);
        },
      }),
      doStream: async () => {
        started.resolve();
        await release.promise;
        return level1TextStep("done");
      },
    });
    const accepted = (id: string) => requestDelivery.loadAccepted(id).unwrap()!;
    const resume = async (id: string, retainedIds: readonly string[]) => {
      const record = accepted(id);
      const head = activeRecoveryHead(record, 1, {
        checkpoint: {
          version: 1,
          messages,
          retainedRequestDeliveries: retainedIds.map((requestDeliveryId) => ({
            requestDeliveryId,
            outcome: { kind: "completed" as const, code: "active-input-applied" },
          })),
        },
      });
      (await harness.runner.resumeAcceptedDelivery(record, head)).unwrap();
    };
    await resume(workingId, []);
    await resume(waitingId, [steerId]);
    harness.runner.activate();
    await started.promise;
    await harness.publish({ ...cancel, text: "" });
    release.resolve();
    await harness.runner.waitForIdle();
    const endOf = (id: string) => {
      const record = store.load(id).unwrap();
      return record.state === "terminal" ? record.outcome : record.state;
    };
    expect(endOf(waitingId)).toEqual({ kind: "cancelled", code: "cancelled-while-queued" });
    expect(endOf(steerId)).toEqual({ kind: "completed", code: "active-input-applied" });
    expect(removed).toContain(waitingId);
  });

  it("stores when the prompt of the request was put together", async () => {
    using delivery = openRequestDelivery();
    using transcripts = new TemporaryTranscriptStore();
    const request = {
      requestDeliveryId: crypto.randomUUID(),
      requestId: "github:prompt-composed:request",
      sessionId: "prompt-composed",
    };
    prepareGithubRequest(delivery.store, {
      ...request,
      messages: [{ role: "user", content: "what is the answer?" }],
    });
    const { createdAt } = delivery.store.load(request.requestDeliveryId).unwrap();
    await using harness = await startScriptedRunner({
      requestDelivery: delivery.requestDelivery,
      transcriptStore: transcripts,
      doStream: async () => level1TextStep("the answer"),
    });
    const lifecycle = await harness.observe(request.requestId);
    await harness.publish({ ...request, text: "what is the answer?" });
    expect(await lifecycle.terminal).toBe("resolved");
    await harness.runner.waitForIdle();

    const saved = transcripts.getRequestTranscript(request).unwrap();
    expect(saved?.promptComposedTs).toBe(createdAt);
  });

  it("marks the terminal journal head before a blocked live-parent cleanup", async () => {
    const order: string[] = [];
    const cleanupStarted = Promise.withResolvers<void>();
    const releaseCleanup = Promise.withResolvers<void>();
    const terminalMarked = Promise.withResolvers<void>();
    const rawBus = createInMemoryRawBus({
      onPublish: (eventType) => {
        if (eventType === lilacEventTypes.EvtAgentOutputResponseText) order.push("surface-write");
      },
    });
    const bus = createLilacBus(rawBus);
    using delivery = openRequestDelivery();
    const { store, requestDelivery } = delivery;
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
    await using harness = await startScriptedRunner({
      bus,
      reportFatalPanic: () => undefined,
      requestDelivery,
      agentRunJournal: journal,
      workflowLiveParentBridge,
      doStream: async () => level1TextStep("marked"),
    });
    const { runner } = harness;
    try {
      await harness.publish({
        requestDeliveryId,
        requestId,
        sessionId,
        text: "mark before cleanup",
      });
      await terminalMarked.promise;
      await cleanupStarted.promise;
      expect(order).toEqual(["surface-write", "terminal", "cleanup"]);
      expect(store.load(requestDeliveryId).unwrap().state).toBe("accepted");
      releaseCleanup.resolve(undefined);
      await runner.waitForIdle();
      expect(store.load(requestDeliveryId).unwrap().state).toBe("terminal");
    } finally {
      releaseCleanup.resolve(undefined);
    }
  });

  async function runWithConflictedCheckpoints(overrides: Partial<TestJournal>) {
    using delivery = openRequestDelivery();
    const { store, requestDelivery } = delivery;
    const calls = { model: 0, open: 0, checkpoint: 0, reset: 0, terminal: 0, remove: 0 };
    const base = testJournal(overrides);
    await using harness = await startScriptedRunner({
      reportFatalPanic: () => undefined,
      requestDelivery,
      agentRunJournal: {
        openRun: (owner) => {
          calls.open += 1;
          return base.openRun(owner);
        },
        writeCheckpoint: () => {
          calls.checkpoint += 1;
          return Result.err(
            new AgentRunJournalConflict({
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
      doStream: async () => {
        calls.model += 1;
        return level1TextStep("continued without journal");
      },
    });
    const { runner } = harness;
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
        createdAt: firstDeliveryAt + index,
      });
    }
    for (const request of requests) {
      const lifecycle = await harness.observe(request.requestId);
      await harness.publish(request);
      await expect(lifecycle.terminal).resolves.toBe("resolved");
      await runner.waitForIdle();
    }
    return calls;
  }

  it("stops checkpoint writes for each run after a conflict and still marks it terminal", async () => {
    const calls = await runWithConflictedCheckpoints({
      resetRun: () =>
        Result.err(
          new AgentRunJournalSqliteFailure({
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
            message: "injected journal reopen failure",
          }),
        );
      },
    });

    expect(calls).toMatchObject({ model: 2, open: 5, checkpoint: 2, reset: 1, terminal: 2 });
  });

  it.each(["accepted", "legacy", "current"] as const)(
    "keeps the %s progress time when checkpointing before the first resumed call",
    async (kind) => {
      const checkpoints: AgentRunCheckpointV1[] = [];
      await using harness = await startScriptedRunner({
        startPaused: true,
        agentRunJournal: testJournal({
          writeCheckpoint: (handle, checkpoint) => {
            checkpoints.push(checkpoint);
            return advanceJournal(handle);
          },
        }),
        doStream: async () => level1TextStep("done"),
      });
      const messages: StoredMessageV1[] = [{ role: "user", content: "continue" }];
      const now = Date.now();
      const accepted = {
        ...acceptedRunnerDelivery({
          requestDeliveryId: crypto.randomUUID(),
          requestId: "github:progress:1",
          sessionId: "progress",
          queue: "prompt",
          messages,
        }),
        createdAt: now - (kind === "accepted" ? 60_000 : 26 * 60 * 60_000),
        acceptedAt: now - (kind === "accepted" ? 50_000 : 25 * 60 * 60_000),
      };
      const lastProgressAt = now - 30_000;
      const head = {
        ...activeRecoveryHead(accepted, 2, {
          checkpoint: {
            version: 1,
            messages,
            ...(kind === "current" ? { lastProgressAt } : {}),
            retainedRequestDeliveries: [],
          },
        }),
        updatedAt: now - 10_000,
      };
      const expected = {
        accepted: accepted.createdAt,
        legacy: head.updatedAt,
        current: lastProgressAt,
      };
      (
        await harness.runner.resumeAcceptedDelivery(
          accepted,
          kind === "accepted" ? undefined : head,
        )
      ).unwrap();
      harness.runner.activate();
      await harness.runner.waitForIdle();
      expect(checkpoints[0]?.lastProgressAt).toBe(expected[kind]);
      expect(checkpoints.at(-1)?.lastProgressAt).toBeGreaterThanOrEqual(now);
    },
  );

  it.each(["rewritten checkpoint", "missing input attachment"])(
    "interrupts a stale request before retrying its %s",
    async (kind) => {
      const lastProgressAt = Date.now() - 25 * 60 * 60_000;
      let now = lastProgressAt - 1_000;
      using delivery = openRequestDelivery(TEST_BLOB_STORE, () => now);
      const { store, requestDelivery } = delivery;
      const requestDeliveryId = crypto.randomUUID();
      const requestId = "github:progress:expired";
      const sessionId = "progress";
      const messages: StoredMessageV1[] = [{ role: "user", content: "continue" }];
      prepareGithubRequest(store, {
        requestDeliveryId,
        requestId,
        sessionId,
        messages,
        createdAt: now,
      });
      await requestDelivery.handleDelivery(requestDeliveryId);
      const accepted = requestDelivery.loadAccepted(requestDeliveryId).unwrap()!;
      now = Date.now();
      if (kind === "missing input attachment") {
        accepted.work.data.messages = [
          {
            role: "user",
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
        ];
      }
      const head =
        kind === "missing input attachment"
          ? undefined
          : {
              ...activeRecoveryHead(accepted, 2, {
                checkpoint: { version: 1, messages, lastProgressAt, retainedRequestDeliveries: [] },
              }),
              updatedAt: now,
            };
      let calls = 0;
      await using harness = await startScriptedRunner({
        requestDelivery,
        startPaused: true,
        doStream: async () => {
          calls += 1;
          return level1TextStep("unexpected");
        },
      });
      (await harness.runner.resumeAcceptedDelivery(accepted, head)).unwrap();
      harness.runner.activate();
      await harness.runner.waitForIdle();
      expect(calls).toBe(0);
      expect(store.load(requestDeliveryId).unwrap()).toMatchObject({
        state: "terminal",
        outcome: { kind: "failed", code: "interactive-expired" },
      });
      expect(harness.runner.isSessionBusy(sessionId)).toBe(false);
    },
  );

  it("reconstructs original and checkpointed work across sessions and skips terminal heads", async () => {
    const observedModelPrompts: string[] = [];
    const bothCalled = Promise.withResolvers<void>();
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
      createdAt: terminal.createdAt,
      updatedAt: terminal.acceptedAt,
    };

    (await runner.resumeAcceptedDelivery(original)).unwrap();
    (await runner.resumeAcceptedDelivery(checkpointed, activeHead)).unwrap();
    (await runner.resumeAcceptedDelivery(terminal, terminalHead)).unwrap();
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
    using store = new TemporaryTranscriptStore();
    const pluginManager = corePrimaryTestPluginManager();
    pluginManager.buildLevel1ToolsetResult = async () => Result.ok(level1TestToolset());
    const offered: string[][] = [];
    await using harness = await startScriptedRunner({
      startPaused: true,
      reportFatalPanic: () => undefined,
      pluginManager,
      transcriptStore: store,
      resolveDiscordSessionContext: () => ({ parentChannelId: null, guildId: null }),
      doStream: async (modelOptions) => {
        offered.push(level1OfferedToolNames(modelOptions));
        return level1TextStep("recovered");
      },
    });
    const { runner } = harness;

    const sessionId = "tool-authority-recovery";
    const inputMessageId = "recovered-input";
    const recoveredRequestId = `discord:${sessionId}:${inputMessageId}`;
    const recoveredMessages = [
      { role: "user", content: "resume after crash" },
    ] satisfies ModelMessage[];
    const recoveredLineage = buildCoreLineageManifestV2([
      admitPrimarySurface(store, sessionId, inputMessageId, recoveredMessages),
    ]).unwrap();
    const accepted = acceptedRunnerDelivery({
      requestDeliveryId: crypto.randomUUID(),
      requestId: recoveredRequestId,
      sessionId,
      requestClient: "discord",
      queue: "prompt",
      messages: projectStoredMessagesV1(recoveredMessages).unwrap(),
      corePrimaryLineage: recoveredLineage,
      raw: originRaw("discord", "recovery-user", sessionId, inputMessageId),
    });
    const recoveryHead = activeRecoveryHead(accepted, 2, {
      checkpoint: {
        version: 1,
        messages: projectStoredMessagesV1(recoveredMessages).unwrap(),
        corePrimaryLineage: recoveredLineage,
        loadedCatalogIds: ["catalog-id"],
        retainedRequestDeliveries: [],
      },
    });
    const recoveredLifecycle = await harness.observe(recoveredRequestId);

    (await runner.resumeAcceptedDelivery(accepted, recoveryHead)).unwrap();
    runner.activate();
    await expect(recoveredLifecycle.terminal).resolves.toBe("resolved");

    expect(
      store.getRequestTranscript({ requestId: recoveredRequestId }).unwrap()?.loadedCatalogIds,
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
    const descendantLifecycle = await harness.observe(descendantRequestId);
    await harness.publish({
      requestId: descendantRequestId,
      sessionId,
      requestClient: "discord",
      text: "continue after recovery",
      messages: descendantLineage.segments.flatMap((segment) => segment.canonicalMessages),
      corePrimaryLineage: descendantLineage,
    });
    await expect(descendantLifecycle.terminal).resolves.toBe("resolved");

    expect(offered).toEqual([
      ["builtin", "find_tools", "deferred_tool"],
      ["builtin", "find_tools", "deferred_tool"],
    ]);
  });

  it("saves only the response when a recovered run fails before it starts", async () => {
    await using transcripts = await temporaryTranscriptStore();
    const { store } = transcripts;
    const sessionId = "recovered-setup-failure";
    const requestId = `discord:${sessionId}:first`;
    const question = { role: "user" as const, content: "question" };
    const lineage = buildCoreLineageManifestV2([
      admitPrimarySurface(store, sessionId, "input-first", [question]),
    ]).unwrap();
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
    (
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
      )
    ).unwrap();
    harness.runner.activate();
    await expect(lifecycle.terminal).resolves.toBe("failed");
    await harness.runner.waitForIdle();
    const saved = store.getRequestTranscript({ requestId }).unwrap();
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
    ]).unwrap();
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
        ]).unwrap(),
      });
    const accepted = work("prompt", "input-first", request);
    const lifecycle = await harness.observe(requestId);
    (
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
      )
    ).unwrap();
    (
      await harness.runner.resumeAcceptedDelivery(work("steer", "input-steer", "a late steer"))
    ).unwrap();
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
      using store = new TemporaryTranscriptStore();
      const sessionId = "deleted-grouped-message";
      const requestId = `discord:${sessionId}:current`;
      const keptMessages = [{ role: "user" as const, content: "kept" }];
      store
        .admitCoreSurfaceProjection({
          requestClient: "discord",
          surfaceId: `discord:${sessionId}`,
          sessionId,
          messageId: "kept",
          projectionFormatVersion: CORE_SURFACE_PROJECTION_FORMAT_VERSION,
          canonicalMessages: keptMessages,
          sourceFacts: {
            segmentMessageIds: ["kept", "deleted"],
            segmentDigest: hashCanonicalStoredMessagesV2([
              { role: "user", content: "kept\n\ndeleted" },
            ]).unwrap().hash,
          },
          ownedBlobs: [],
        })
        .unwrap();
      const priorRequestId = `discord:${sessionId}:prior`;
      const priorAnswer = "prior answer ".repeat(40);
      store
        .saveRequestTranscript({
          requestId: priorRequestId,
          sessionId,
          requestClient: "discord",
          messages: [{ role: "assistant", content: priorAnswer }],
          finalText: priorAnswer,
          providerState: { lastFamily: "ai-sdk", containsCrossFamilyTurns: false },
          loadedCatalogIds: ["catalog-id"],
        })
        .unwrap();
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
        ]).unwrap(),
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
      const messages = projectStoredMessagesV1(
        lineage.segments.flatMap((segment) => segment.canonicalMessages),
      ).unwrap();
      const accepted = acceptedRunnerDelivery({
        requestDeliveryId: crypto.randomUUID(),
        requestId,
        sessionId,
        requestClient: "discord",
        queue: "prompt",
        messages,
        corePrimaryLineage: lineage,
      });
      await using harness = await startScriptedRunner({
        transcriptStore: store,
        agentRunJournal: journal,
        requestDelivery: {
          replaceAcceptedWork: () => Result.ok(undefined),
          handleDelivery: async () => ({ disposition: "accepted", record: accepted }),
          terminalize: async () => Result.ok(undefined),
        } as unknown as BusAgentRunnerRequestDelivery,
        doStream: async (call) => {
          prompts.push(JSON.stringify(call.prompt));
          return level1TextStep("answer");
        },
      });
      const { runner } = harness;
      const lifecycle = await harness.observe(requestId);
      if (intake === "restart") {
        (await runner.resumeAcceptedDelivery(accepted)).unwrap();
      } else {
        await harness.publish({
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
      expect(store.getRequestTranscript({ requestId }).unwrap()).toMatchObject({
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
    },
  );

  it.each([false, true])(
    "keeps repair consumed on unavailable checkpoint (%s)",
    async (repaired) => {
      let level1RequestContext:
        | Parameters<CoreToolPluginManager["buildLevel1ToolsetResult"]>[0]["requestContext"]
        | undefined;
      const pluginManager = corePrimaryTestPluginManager((requestContext) => {
        level1RequestContext = requestContext;
      });
      const modelCalled = Promise.withResolvers<void>();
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
      await using harness = await startScriptedRunner({
        startPaused: true,
        reportFatalPanic: () => undefined,
        pluginManager,
        agentRunJournal: journal,
        resolveDiscordSessionContext: () => ({ parentChannelId: null, guildId: null }),
        doStream: async (call) => {
          observedPrompt = JSON.stringify(call.prompt);
          observedTools = level1OfferedToolNames(call);
          modelCalled.resolve(undefined);
          return level1TextStep("recovered previous checkpoint");
        },
      });
      const { runner } = harness;
      const sessionId = "journal-previous-checkpoint";
      const originalMessageId = "accepted-message";
      const accepted = acceptedRunnerDelivery({
        requestDeliveryId: crypto.randomUUID(),
        requestId: `discord:${sessionId}:${originalMessageId}`,
        sessionId,
        requestClient: "discord",
        queue: "prompt",
        messages: [{ role: "user", content: "accepted floor" }],
        raw: originRaw("discord", "accepted-user", sessionId, originalMessageId),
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
      const lifecycle = await harness.observe(accepted.requestId);
      (await runner.resumeAcceptedDelivery(accepted, head)).unwrap();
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
    },
  );

  it("restores the accepted message relation when no recovery checkpoint can be loaded", async () => {
    let level1RequestContext:
      | Parameters<CoreToolPluginManager["buildLevel1ToolsetResult"]>[0]["requestContext"]
      | undefined;
    const pluginManager = corePrimaryTestPluginManager((requestContext) => {
      level1RequestContext = requestContext;
    });
    const modelCalled = Promise.withResolvers<void>();
    let observedPrompt = "";
    let resets = 0;
    const journal = testJournal({
      resetRun: () => {
        resets += 1;
        return Result.ok(undefined);
      },
    });
    await using harness = await startScriptedRunner({
      startPaused: true,
      reportFatalPanic: () => undefined,
      pluginManager,
      agentRunJournal: journal,
      resolveDiscordSessionContext: () => ({ parentChannelId: null, guildId: null }),
      doStream: async (call) => {
        observedPrompt = JSON.stringify(call.prompt);
        modelCalled.resolve(undefined);
        return level1TextStep("recovered accepted work");
      },
    });
    const { runner } = harness;
    const sessionId = "journal-accepted-fallback";
    const originalMessageId = "accepted-message";
    const accepted = acceptedRunnerDelivery({
      requestDeliveryId: crypto.randomUUID(),
      requestId: `discord:${sessionId}:${originalMessageId}`,
      sessionId,
      requestClient: "discord",
      queue: "prompt",
      messages: [{ role: "user", content: "accepted floor" }],
      raw: originRaw("discord", "accepted-user", sessionId, originalMessageId),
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
    (await runner.resumeAcceptedDelivery(accepted, head)).unwrap();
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
  });

  async function recoverDiscordWork(input: {
    provenMessageId: string;
    savedMode?: "trusted" | "restricted" | "missing";
    currentMode?: "trusted" | "restricted";
    currentTurnUserId?: string;
    queue?: "prompt" | "steer";
  }) {
    const sessionId = "recovered-authority-session";
    const requestId = `discord:${sessionId}:accepted-message`;
    const requestMessageCache = createRequestMessageCache();
    let issuedSafetyMode: string | undefined;
    let issuedOrigin: AuthenticatedSurfaceOrigin | undefined;
    let cachedOriginAtIssue: ReturnType<typeof requestMessageCache.getOrigin>;
    let turnMessageRef: MsgRef | undefined;
    await using harness = await startScriptedRunner({
      config: scriptedModelConfig({
        surface: {
          router: { sessionModes: { [sessionId]: { safetyMode: input.currentMode ?? "trusted" } } },
        },
      }),
      startPaused: true,
      reportFatalPanic: () => undefined,
      requestMessageCache,
      pluginManager: corePrimaryTestPluginManager((requestContext) => {
        turnMessageRef = requestContext?.currentTurnMessageRef;
      }),
      resolveDiscordSessionContext: () => ({ parentChannelId: null, guildId: null }),
      issueControlCapability: (issued) => {
        issuedSafetyMode = issued.safetyMode;
        issuedOrigin = issued.authenticatedOrigin;
        cachedOriginAtIssue = requestMessageCache.getOrigin(requestId);
        return originCapability(issued);
      },
      doStream: async () => level1TextStep("recovered"),
    });
    const { runner } = harness;
    const accepted = acceptedRunnerDelivery({
      requestDeliveryId: crypto.randomUUID(),
      requestId,
      sessionId,
      requestClient: "discord",
      queue: input.queue ?? "prompt",
      messages: [{ role: "user", content: "recover authority" }],
      raw: originRaw("discord", "recovered-authority-user", sessionId, input.provenMessageId),
    });
    if (input.savedMode !== "missing") accepted.work.safetyMode = input.savedMode ?? "trusted";
    const activeHead = activeRecoveryHead(accepted, 2, {
      checkpoint: {
        version: 1,
        messages: [{ role: "user", content: "durable checkpoint" }],
        ...(input.currentTurnUserId ? { currentTurnUserId: input.currentTurnUserId } : {}),
        retainedRequestDeliveries: [],
      },
    });
    const lifecycle = await harness.observe(requestId);
    (await runner.resumeAcceptedDelivery(accepted, activeHead)).unwrap();
    runner.activate();
    await expect(lifecycle.terminal).resolves.toBe("resolved");
    await runner.waitForIdle();
    expect(requestMessageCache.getOrigin(requestId)).toBeUndefined();
    return {
      sessionId,
      requestId,
      issuedSafetyMode,
      issuedOrigin,
      cachedOriginAtIssue,
      turnMessageRef,
    };
  }

  it("does not take what a repeated subagent stored itself for an earlier conversation", async () => {
    await using transcripts = await temporaryTranscriptStore();
    const sessionId = "sub:channel:repeated";
    const requestId = "sub:repeated-request";
    const save = (savedId: string, text: string) =>
      transcripts.store
        .saveRequestTranscript({
          requestId: savedId,
          sessionId,
          requestClient: "github",
          messages: [{ role: "assistant", content: text }],
          finalText: text,
        })
        .unwrap();
    save("sub:earlier-request", "earlier answer");
    save(requestId, "own answer");
    const prompts: string[] = [];
    await using harness = await startScriptedRunner({
      startPaused: true,
      transcriptStore: transcripts.store,
      doStream: async ({ prompt }) => {
        prompts.push(JSON.stringify(prompt));
        return level1TextStep("again");
      },
    });
    const accepted = acceptedRunnerDelivery({
      requestDeliveryId: crypto.randomUUID(),
      requestId,
      sessionId,
      queue: "prompt",
      messages: [{ role: "user", content: "task" }],
      raw: { subagent: { profile: "explore", depth: 1 } },
    });
    const lifecycle = await harness.observe(requestId);
    (await harness.runner.resumeAcceptedDelivery(accepted)).unwrap();
    harness.runner.activate();
    await lifecycle.terminal;
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("earlier answer");
    expect(prompts[0]).not.toContain("own answer");
  });

  it.each([
    ["with its run", true],
    ["without its run", false],
  ])("ends a steer resumed %s when a follow-up has it", async (_, hasRun) => {
    const outcomes = new Map<string, unknown>();
    const prompts: string[] = [];
    const followUps: unknown[] = [];
    const run = { runId: "run", revisionId: "revision", completionTarget: { kind: "deferred" } };
    await using harness = await startScriptedRunner({
      startPaused: true,
      requestDelivery: {
        replaceAcceptedWork: () => Result.ok(undefined),
        terminalize: async (input: { requestDeliveryId: string; outcome: unknown }) => {
          outcomes.set(input.requestDeliveryId, input.outcome);
          return Result.ok(undefined);
        },
      } as unknown as BusAgentRunnerRequestDelivery,
      durableWorkflowStore: {
        getOperationByRequestId: () => Result.ok({ runId: "run" }),
        getRun: () => Result.ok(run),
        getRevision: () => Result.ok({}),
        getWorkflowRequestDispatchPolicy: () => Result.ok(null),
      } as unknown as RunnerParams["durableWorkflowStore"],
      workflowSubagentDispatcher: {
        hasContinued: () => Result.ok(hasRun),
        reportUndelivered: (input: unknown) => {
          followUps.push(input);
          return Result.ok("continued");
        },
      } as unknown as RunnerParams["workflowSubagentDispatcher"],
      doStream: async ({ prompt }) => {
        prompts.push(JSON.stringify(prompt));
        return level1TextStep("done");
      },
    });
    const sessionId = "sub:channel:resumed";
    const requestId = "sub:resumed-request";
    const deliver = (requestDeliveryId: string, queue: "prompt" | "steer", raw: object) =>
      harness.runner.resumeAcceptedDelivery(
        acceptedRunnerDelivery({
          requestDeliveryId,
          requestId,
          sessionId,
          queue,
          messages: [{ role: "user", content: `text of ${requestDeliveryId}` }],
          raw: { ...raw, subagent: { profile: "explore", depth: 1 } },
        }),
      );
    const lifecycle = await harness.observe(requestId);
    if (hasRun) (await deliver("task", "prompt", {})).unwrap();
    (
      await deliver("note", "steer", {
        requiresActive: true,
        autoFollowUp: { parentRequestId: "parent", parentToolCallId: "call" },
      })
    ).unwrap();
    harness.runner.activate();
    if (hasRun) await lifecycle.terminal;
    await harness.runner.waitForIdle();
    expect(outcomes.get("note")).toEqual({ kind: "completed", code: "continued-as-follow-up" });
    expect(followUps).toHaveLength(hasRun ? 0 : 1);
    expect(prompts).toHaveLength(hasRun ? 1 : 0);
    expect(prompts.join()).not.toContain("text of note");
  });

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
    expect(recovered.turnMessageRef).toEqual({
      platform: "discord",
      channelId: sessionId,
      messageId: "accepted-message",
    });
  });

  it("trusts recovered Discord work that another message has joined", async () => {
    const recovered = await recoverDiscordWork({ provenMessageId: "joining", queue: "steer" });

    expect(recovered.issuedSafetyMode).toBe("trusted");
    expect(recovered.issuedOrigin?.messageRef?.messageId).toBe("joining");
  });

  it.each([true, false])(
    "persists safety mode before model work, storage available: %s",
    async (available) => {
      let persisted = false;
      let modelCalls = 0;
      const requestId = "discord:safety-session:safety-message";
      await using harness = await startScriptedRunner({
        startPaused: true,
        requestDelivery: {
          replaceAcceptedWork: ({ work }: { work: { safetyMode?: string } }) => {
            expect(work.safetyMode).toBe("restricted");
            persisted = available;
            return available ? Result.ok(undefined) : Result.err(new Error("database is full"));
          },
          terminalize: async () => Result.ok(undefined),
        } as unknown as BusAgentRunnerRequestDelivery,
        resolveDiscordSessionContext: () => ({ parentChannelId: null, guildId: null }),
        doStream: async () => {
          expect(persisted).toBe(true);
          modelCalls += 1;
          return level1TextStep("finished");
        },
      });
      const accepted = acceptedRunnerDelivery({
        requestDeliveryId: crypto.randomUUID(),
        requestId,
        sessionId: "safety-session",
        requestClient: "discord",
        queue: "prompt",
        messages: [{ role: "user", content: "task" }],
        raw: originRaw("discord", "user", "safety-session", "safety-message"),
      });
      accepted.work.safetyMode = "restricted";
      const lifecycle = await harness.observe(requestId);
      (await harness.runner.resumeAcceptedDelivery(accepted)).unwrap();
      harness.runner.activate();
      await lifecycle.terminal;
      await harness.runner.waitForIdle();
      expect(modelCalls).toBe(available ? 1 : 0);
    },
  );

  it.each(["restricted", "missing"] as const)(
    "does not grant current trusted mode to recovered %s work",
    async (savedMode) => {
      const recovered = await recoverDiscordWork({
        provenMessageId: "accepted-message",
        savedMode,
      });
      expect(recovered.issuedSafetyMode).toBe("restricted");
    },
  );

  it("keeps recovered Discord work restricted when its durable message proof is invalid", async () => {
    const recovered = await recoverDiscordWork({ provenMessageId: "different-message" });

    expect(recovered.issuedSafetyMode).toBe("restricted");
    expect(recovered.issuedOrigin).toBeUndefined();
  });

  it("retains the original trusted mode when the channel becomes restricted during downtime", async () => {
    const recovered = await recoverDiscordWork({
      provenMessageId: "accepted-message",
      savedMode: "trusted",
      currentMode: "restricted",
    });
    expect(recovered.issuedSafetyMode).toBe("trusted");
  });

  it("recovers a Core-primary Claude WAL checkpoint without resuming the crash-left native attempt", async () => {
    await using cleanup = new AsyncDisposableStack();
    const { dataDir } = cleanup.use(await temporaryDirectory());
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
    ]).unwrap();
    firstStore
      .reserveCorePrimaryClaudeSessionAttempt({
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
      })
      .unwrap();
    firstStore.close();

    const store = cleanup.adopt(new SqliteTranscriptStore(migratedTranscriptDb(dbPath)), (opened) =>
      opened.close(),
    );
    expect(
      store.getCorePrimaryClaudeSessionAttempt({
        providerId: "claude-code",
        requestClient: "discord",
        lilacSessionId: sessionId,
        requestId,
        attemptIndex: 0,
      })?.state,
    ).toBe("uncertain");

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
    await using harness = await startScriptedRunner({
      startPaused: true,
      reportFatalPanic: () => undefined,
      config,
      cwd: dataDir,
      transcriptStore: store,
      materializeClaudeCodeRun: async (options) => {
        const start = options.nativeSession;
        if (!start || start.mode === "ephemeral") {
          throw new Error("expected persistent Claude start");
        }
        starts.push(start);
        return claudeRun({
          options,
          start,
          runIndex: 0,
          contextTokens: () => 100,
          doStream: async (call) => {
            modelPrompts.push([...call.prompt]);
            return level1TextStep("recovered from portable checkpoint");
          },
        });
      },
    });
    const { runner } = harness;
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
        messages: projectStoredMessagesV1(portableMessages).unwrap(),
        corePrimaryLineage: lineage,
        retainedRequestDeliveries: [],
      },
    });
    const lifecycle = await harness.observe(requestId);
    (await runner.resumeAcceptedDelivery(accepted, activeHead)).unwrap();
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
  });
});

describe("native output runner durability", () => {
  it.each(["paragraph", "complete"] as const)(
    "publishes semantic %s output and suppresses NO_REPLY",
    async (mode) => {
      for (const answer of ["First\n\nLast", "NO_REPLY"]) {
        const settled = Promise.withResolvers<void>();
        const events: NativeOutputEvent[] = [];
        using nativeTranscripts = new TemporaryTranscriptStore();
        await using harness = await startScriptedRunner({
          transcriptStore: nativeTranscripts,
          nativeExecution: {
            validate: () => Result.ok({ safetyMode: "restricted" }),
            settled: async () => Result.ok(undefined),
          },
          onRequestSettled: () => settled.resolve(undefined),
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
          doStream: async () => {
            settled.resolve(undefined);
            return level1TextStep(answer);
          },
        });
        const { runner } = harness;
        const requestDeliveryId = crypto.randomUUID();
        await harness.publish({
          requestDeliveryId,
          requestId: "native:output:test",
          sessionId: "native:output",
          requestClient: "native",
          text: "answer",
          raw: {
            authenticatedActor: { platform: "native", userId: "starter" },
            ...originRaw("native", "starter", "output", "test"),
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
        const canonical = nativeTranscripts
          .getRequestTranscript({ requestId: "native:output:test" })
          .unwrap();
        expect(
          canonical?.messages.some(
            (message) =>
              message.role === "user" && JSON.stringify(message.content).includes("answer"),
          ),
        ).toBe(true);
      }
    },
  );

  it("keeps output-bearing WAL checkpoints and terminal markers behind durable native publication", async () => {
    const settled = Promise.withResolvers<void>();
    const attempted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const checkpoints: AgentRunCheckpointV1[] = [];
    let terminals = 0;
    let outputDurable = false;
    using delivery = openRequestDelivery();
    const { store, requestDelivery } = delivery;
    await using harness = await startScriptedRunner({
      requestDelivery,
      onRequestSettled: () => settled.resolve(undefined),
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
      doStream: async () => {
        settled.resolve(undefined);
        return level1TextStep("visible answer");
      },
    });
    const { runner } = harness;
    try {
      const requestDeliveryId = crypto.randomUUID();
      prepareGithubRequest(store, {
        requestDeliveryId,
        requestId: "github:native-barrier:test",
        sessionId: "native-barrier",
        messages: [{ role: "user", content: "answer" }],
      });
      await harness.publish({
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
    }
  });

  it("retains the previous WAL boundary and omits terminal markers after native publication failure", async () => {
    const settled = Promise.withResolvers<void>();
    const checkpoints: AgentRunCheckpointV1[] = [];
    let terminals = 0;
    using delivery = openRequestDelivery();
    const { store, requestDelivery } = delivery;
    await using harness = await startScriptedRunner({
      requestDelivery,
      onRequestSettled: () => settled.resolve(undefined),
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
      doStream: async () => {
        settled.resolve(undefined);
        return level1TextStep("visible answer");
      },
    });
    const { runner } = harness;
    const requestDeliveryId = crypto.randomUUID();
    prepareGithubRequest(store, {
      requestDeliveryId,
      requestId: "github:native-failure:test",
      sessionId: "native-failure",
      messages: [{ role: "user", content: "answer" }],
    });
    await harness.publish({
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
    (await harness.runner.resumeAcceptedDelivery(accepted, head)).unwrap();
    harness.runner.activate();
    await harness.runner.waitForIdle();
    expect(prompt?.find((message) => message.role === "assistant")?.content).toMatchObject([call]);
    expect(prompt?.find((message) => message.role === "tool")?.content).toMatchObject([
      { ...call, output: { type: "error-text", value: INTERRUPTED_TOOL_CALL_ERROR } },
    ]);
  });

  it("passes the recovered frontier to publication before resuming provider work", async () => {
    const started = Promise.withResolvers<void>();
    const nativeEvents: NativeOutputEvent[] = [];
    let observedFrontier: { ordinal: number; position: number } | undefined;
    await using harness = await startScriptedRunner({
      startPaused: true,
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
      doStream: async () => {
        started.resolve(undefined);
        return level1TextStep("resumed");
      },
    });
    const { runner } = harness;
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
    (await runner.resumeAcceptedDelivery(accepted, head)).unwrap();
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
    (await harness.runner.resumeAcceptedDelivery(accepted)).unwrap();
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
    workflowLiveParentBridge?: RunnerParams["workflowLiveParentBridge"];
    config?: RunnerParams["config"];
    answers?: RunnerParams["answers"];
    retryClock?: RunnerParams["retryClock"];
  }) {
    const prompts: string[] = [];
    const outputRuns = new Set<number | undefined>();
    const finalTexts: string[] = [];
    const publishedTexts: Array<{ delta: string } | { reset: string }> = [];
    const nativeEvents: NativeOutputEvent[] = [];
    const checkpoints: AgentRunCheckpointV1[] = [];
    let recoveredTexts: readonly string[] | undefined;
    using transcripts = new TemporaryTranscriptStore();
    await using harness = await startScriptedRunner({
      startPaused: true,
      transcriptStore: transcripts,
      jobs: input.jobs,
      ...(input.workflowLiveParentBridge
        ? { workflowLiveParentBridge: input.workflowLiveParentBridge }
        : {}),
      answers: input.answers,
      retryClock: input.retryClock,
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
    const replies = (
      await harness.bus.subscribeTopic(
        outReqTopic(input.requestId),
        { mode: "tail", offset: { type: "now" } },
        async (message) => {
          if ("run" in message.data) outputRuns.add(message.data.run);
          if (message.type === lilacEventTypes.EvtAgentOutputResponseText)
            finalTexts.push(message.data.finalText);
          if (message.type === lilacEventTypes.EvtAgentOutputDeltaText)
            publishedTexts.push({ delta: message.data.delta });
          if (message.type === lilacEventTypes.EvtAgentOutputTextReset)
            publishedTexts.push({ reset: message.data.text });
          return Result.ok(undefined);
        },
        () => "dead-letter",
      )
    ).unwrap();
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
    accepted.work.safetyMode = "trusted";
    const head = activeRecoveryHead(accepted, 2, { checkpoint: input.checkpoint });
    const lifecycle = await harness.observe(input.requestId);
    (await harness.runner.resumeAcceptedDelivery(accepted, head)).unwrap();
    if (input.steer) {
      const steer = acceptedRunnerDelivery({
        ...request,
        requestDeliveryId: crypto.randomUUID(),
        queue: "steer",
        messages: [{ role: "user", content: input.steer }],
      });
      (await harness.runner.resumeAcceptedDelivery(steer)).unwrap();
    }
    harness.runner.activate();
    await expect(lifecycle.terminal).resolves.toBe("resolved");
    await harness.runner.waitForIdle();
    await replies.stop();
    const saved = transcripts.getRequestTranscript({ requestId: input.requestId }).unwrap();
    return {
      createdAt: accepted.createdAt,
      prompts,
      finalTexts,
      publishedTexts,
      outputRuns: [...outputRuns],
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
    const started = Promise.withResolvers<void>();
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
    expect(resumed.prompts[0]).toContain("after a confirmed answer");
    expect(resumed.finalTexts).toEqual(["first answer\n\nsecond answer"]);
    expect(resumed.nativeTexts).toEqual(["second answer"]);
  });

  it("ends the run with all that it said around a tool call", async () => {
    const requestId = "github:restarted:tool-call";
    const finishing = Promise.withResolvers<void>();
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
    const started = Promise.withResolvers<void>();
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
    expect(generatedMessageMetadata(resumed.saved!.messages[2]!)?.kind).toBe("restart_notice");
    expect(resumed.saved?.messages.map(({ role }) => role)).toEqual([
      "assistant",
      "user",
      "user",
      "assistant",
    ]);
  });

  it("saves the whole conversation when a compaction shortened it before the restart", async () => {
    const requestId = "github:restarted:compacted";
    const config = scriptedModelConfig();
    config.models.capability = {
      forceUnknownProviders: ["openrouter"],
      overrides: { "openrouter/openai/gpt-4o": { limit: { context: 4_000, output: 1_000 } } },
    };
    const finishing = Promise.withResolvers<void>();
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
    expect(resumed.saved?.messages).toEqual(checkpoint.messages);
    expect(JSON.stringify(resumed.saved?.messages[0])).toContain("## Summary");
    expect(resumed.saved?.contextMeta?.type).toBe("compaction");
    expect(resumed.saved?.promptComposedTs).toBe(resumed.createdAt);
  });

  it("saves the work from before the restart when the lineage does not say where it began", async () => {
    const requestId = "github:restarted:early-work";
    const finishing = Promise.withResolvers<void>();
    let step = 0;
    const checkpoint = await lastCheckpointOf({
      requestId,
      messages: [
        { role: "user", content: "earlier question" },
        { role: "assistant", content: "earlier answer" },
        { role: "user", content: "what is the answer?" },
      ],
      doStream: async () => {
        step += 1;
        if (step === 1)
          return level1TextAndToolCallStep("Checking first.", {
            toolCallId: "check",
            toolName: "builtin",
          });
        finishing.resolve(undefined);
        return await new Promise<never>(() => {});
      },
      modelStarted: finishing.promise,
    });
    expect(generatedMessageMetadata(checkpoint.messages[3]!)?.kind).toBe("restart_notice");
    expect(checkpoint.response).toEqual({ start: 4, compactionCount: 0 });
    const resumed = await resume({ requestId, checkpoint });

    expect(resumed.prompts).toHaveLength(1);
    expect(resumed.saved?.messages.map(({ role }) => role)).toEqual([
      "assistant",
      "tool",
      "user",
      "assistant",
    ]);
  });

  it("shows the model the text that the restart interrupted, and stores it once", async () => {
    const resumed = await resume({
      requestId: "github:restarted:interrupted-text",
      checkpoint: {
        version: 1,
        messages: [question, ...calledTool(said("Checking first."))],
        publishedText: "Checking first.\n\nThe answer is",
        response: { start: 1, compactionCount: 0 },
        retainedRequestDeliveries: [],
      },
    });

    expect(resumed.prompts).toHaveLength(1);
    expect(resumed.prompts[0]?.split("Checking first.")).toHaveLength(2);
    expect(resumed.prompts[0]?.split("The answer is")).toHaveLength(2);
    expect(resumed.finalTexts).toEqual(["Checking first.\n\nThe answer is\n\nsecond answer"]);
    expect(resumed.saved?.messages.map(({ role }) => role)).toEqual([
      "assistant",
      "tool",
      "assistant",
      "user",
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
          ...projectStoredMessagesV1([context]).unwrap(),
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
      expect(generatedMessageMetadata(resumed.saved!.messages[3]!)?.kind).toBe("restart_notice");
      expect(resumed.saved?.messages.map(({ role }) => role)).toEqual([
        "assistant",
        "user",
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
    const jobs = idleJobs({
      hasPendingEvents: () => pending,
      pendingEvents: async () => [{ job: { jobId: "job-1", status: "exited", exitCode: 0 } }],
      acknowledgeEvents: (jobIds: readonly string[]) => {
        if (jobIds.length > 0) pending = false;
        return true;
      },
    });
    const resumed = await resume({
      requestId: "github:restarted:job",
      checkpoint: finishedCheckpoint(
        [question, ...calledTool(said("Looking.")), { role: "assistant", content: "an answer" }],
        { start: 1, text: "Looking.\n\nan answer" },
      ),
      jobs,
    });

    expect(resumed.finalTexts).toEqual(["Looking.\n\nan answer\n\nsecond answer"]);
    expect(generatedMessageMetadata(resumed.saved!.messages[3]!)?.kind).toBe("restart_notice");
    expect(resumed.saved?.messages.map(({ role }) => role)).toEqual([
      "assistant",
      "tool",
      "assistant",
      "user",
      "user",
      "assistant",
    ]);
  });

  it("asks nothing more about a job and a report that it had answered before the restart", async () => {
    const event = {
      job: { jobId: "job-1", label: "build", status: "exited", exitCode: 0 },
      outputTail: "built",
      outputTailTruncated: false,
    } as unknown as JobEvent;
    const completion = {
      runId: "run-1",
      parentToolCallId: "delegate",
      childRequestId: "child",
      profile: "explore",
      sessionName: "audit",
      status: "resolved" as const,
      ok: true,
      finalText: "audited",
    };
    const acknowledged: string[] = [];
    const read = new Set<string>();
    const isUnread = () => !read.has(completion.runId);
    const resumed = await resume({
      requestId: "github:restarted:told",
      checkpoint: finishedCheckpoint(
        projectStoredMessagesV1([
          { role: "user", content: "what is the answer?" },
          buildJobEventMessage(event),
          ...buildDeferredSubagentResultMessages(completion),
          { role: "assistant", content: "an answer" },
        ]).unwrap(),
        { start: 3, text: "an answer" },
      ),
      jobs: idleJobs({
        hasPendingEvents: (_sessionId: string, reader: JobEventReader) => !reader.read.has("job-1"),
        pendingEvents: async () => [event],
        acknowledgeEvents: (jobIds: readonly string[]) => {
          acknowledged.push(...jobIds);
          return true;
        },
      }),
      workflowLiveParentBridge: {
        registerParent: () => ({
          ready: Promise.resolve(),
          snapshot: () => ({
            signalVersion: 0,
            hasPendingCompletions: isUnread(),
            hasOutstandingRuns: false,
          }),
          waitForSignalSince: async () => undefined,
          listUnreadIdentities: () => (isUnread() ? [completion] : []),
          listPendingSettledAsync: async () => (isUnread() ? [{ loaded: true, completion }] : []),
          isPending: isUnread,
          clearMaterializationFailure: () => undefined,
          read: async (runIds: readonly string[]) => {
            for (const runId of runIds) read.add(runId);
          },
          listRead: () => [...read],
          acknowledge: (runIds: readonly string[]) => {
            acknowledged.push(...runIds);
          },
          cancelAll: async () => undefined,
          close: async () => undefined,
        }),
      } as unknown as NonNullable<RunnerParams["workflowLiveParentBridge"]>,
    });

    expect(resumed.prompts).toEqual([]);
    expect(resumed.finalTexts).toEqual(["an answer"]);
    expect(acknowledged.sort()).toEqual(["job-1", "run-1"]);
  });

  it.each([
    { stored: "each checkpoint", expected: ["checkpoint", "acknowledged", "end"] },
    { stored: "only the end", expected: ["end", "acknowledged"] },
    { stored: "nothing", expected: ["end"] },
  ])(
    "acknowledges the end of a job with the conversation that has it when Core stores $stored",
    async ({ stored: writes, expected }) => {
      const order: string[] = [];
      const note = (what: string) => {
        if (!order.includes(what)) order.push(what);
      };
      const event = {
        job: { jobId: "job-1", label: "build", status: "exited", exitCode: 0 },
        outputTail: "built",
        outputTailTruncated: false,
      };
      let modelCalls = 0;
      await using harness = await startScriptedRunner({
        pluginManager: corePrimaryTestPluginManager(undefined, level1TestToolset()),
        jobs: idleJobs({
          hasPendingEvents: (_sessionId: string, reader: JobEventReader) =>
            !reader.read.has("job-1"),
          pendingEvents: async () => [event],
          acknowledgeEvents: (jobIds: readonly string[]) => {
            if (jobIds.length > 0) note("acknowledged");
            return true;
          },
        }),
        requestDelivery: {
          replaceAcceptedWork: () => Result.ok(undefined),
          terminalize: async () => {
            note("end");
            return writes === "nothing"
              ? Result.err(new Error("disk I/O error"))
              : Result.ok(undefined);
          },
        } as unknown as BusAgentRunnerRequestDelivery,
        agentRunJournal: testJournal({
          writeCheckpoint: (handle, checkpoint) => {
            if (writes !== "each checkpoint")
              return Result.err(
                new AgentRunJournalSqliteFailure({
                  code: "SQLITE_IOERR",
                  message: "disk I/O error",
                }),
              );
            const stored = JSON.stringify(checkpoint.messages);
            if (stored.includes("job-1") && stored.includes("check-1")) note("checkpoint");
            return advanceJournal(handle);
          },
        }),
        doStream: async () => {
          modelCalls += 1;
          if (modelCalls > 2) return level1TextStep("done");
          return level1ToolCallStep([
            { toolCallId: `check-${modelCalls}`, toolName: "builtin", input: "{}" },
          ]);
        },
      });
      (
        await harness.runner.resumeAcceptedDelivery(
          acceptedRunnerDelivery({
            requestDeliveryId: crypto.randomUUID(),
            requestId: "github:told",
            sessionId: "told",
            queue: "prompt",
            messages: [question],
          }),
        )
      ).unwrap();
      await harness.runner.waitForIdle();

      expect(order).toEqual([...expected]);
    },
  );

  it.each([
    {
      name: "cancels the subagents of a failed run once its end is stored",
      isEndStored: true,
      expected: ["end", "parent run failed: the model is gone"],
    },
    {
      name: "keeps the subagents of a failed run whose end cannot be stored",
      isEndStored: false,
      expected: ["end"],
    },
  ])("$name", async ({ isEndStored, expected }) => {
    const order: string[] = [];
    await using harness = await startScriptedRunner({
      requestDelivery: {
        replaceAcceptedWork: () => Result.ok(undefined),
        terminalize: async () => {
          order.push("end");
          return isEndStored ? Result.ok(undefined) : Result.err(new Error("disk I/O error"));
        },
      } as unknown as BusAgentRunnerRequestDelivery,
      agentRunJournal: testJournal(),
      workflowLiveParentBridge: idleLiveParentBridge(
        async () => undefined,
        async (detail) => {
          order.push(detail);
        },
      ),
      doStream: async () => {
        throw new Error("the model is gone");
      },
    });
    (
      await harness.runner.resumeAcceptedDelivery(
        acceptedRunnerDelivery({
          requestDeliveryId: crypto.randomUUID(),
          requestId: "github:failed-parent",
          sessionId: "failed-parent",
          queue: "prompt",
          messages: [question],
        }),
      )
    ).unwrap();
    await harness.runner.waitForIdle();

    expect(order).toEqual([...expected]);
  });

  it("retains the interruption when recovery fails before a model step completes", async () => {
    const { answers, database } = createTestAnswers();
    try {
      await using harness = await startScriptedRunner({
        answers,
        agentRunJournal: testJournal(),
        createAgent: () => {
          throw new Error("saved model unavailable");
        },
      });
      const requestId = "github:restarted:unavailable";
      const accepted = acceptedRunnerDelivery({
        requestDeliveryId: crypto.randomUUID(),
        requestId,
        sessionId: "restarted",
        queue: "prompt",
        messages: [question],
      });
      (await harness.runner.resumeAcceptedDelivery(accepted)).unwrap();
      await harness.runner.waitForIdle();
      const pending = answers.pendingDisruptions("restarted").unwrap();
      expect(pending).toHaveLength(1);
      expect(pending[0]?.text).toContain(requestId);
      expect(pending[0]?.text).toContain("Verify");
    } finally {
      database.close();
    }
  });

  for (const stage of ["start publication", "module import"]) {
    it(`does not execute a custom command that expires during its ${stage}`, async () => {
      await using temporary = await temporaryDirectory();
      const customCommands = await panicCommand(temporary.dataDir);
      const loaded = path.join(temporary.dataDir, "loaded");
      const executed = path.join(temporary.dataDir, "executed");
      await Bun.write(
        customCommands.get("panic")!.entrypointPath,
        `
      await Bun.write(${JSON.stringify(loaded)}, "loaded");
      export async function execute() {
        await Bun.write(${JSON.stringify(executed)}, "executed");
        return { type: "json", value: null };
      }
    `,
      );
      const start = Date.now();
      let published = false;
      using _clock = spyOn(Date, "now").mockImplementation(() =>
        (stage === "start publication" ? published : existsSync(loaded))
          ? start + 25 * 3_600_000
          : start,
      );
      const bus = createLilacBus(
        createInMemoryRawBus({
          onPublish: (type) => {
            if (type === lilacEventTypes.EvtAgentOutputToolCall) published = true;
          },
        }),
      );
      await using harness = await startScriptedRunner({
        bus,
        customCommands,
        agentRunJournal: testJournal(),
      });
      const accepted = acceptedRunnerDelivery({
        requestDeliveryId: crypto.randomUUID(),
        requestId: "github:restarted:command",
        sessionId: "restarted",
        queue: "prompt",
        messages: [question],
        raw: { customCommand: { name: "panic", args: [], text: "/lilac:panic", source: "text" } },
      });
      (await harness.runner.resumeAcceptedDelivery(accepted)).unwrap();
      await harness.runner.waitForIdle();
      expect(published).toBe(true);
      expect(existsSync(loaded)).toBe(stage === "module import");
      expect(existsSync(executed)).toBe(false);
    });
  }

  it("continues an answer that a stop interrupted", async () => {
    const requestId = "github:restarted:interrupted";
    const streaming = Promise.withResolvers<void>();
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
    expect(
      resumed.checkpoint?.messages.map((one) => generatedMessageMetadata(one)?.kind),
    ).toContain("restart_notice");
    expect(resumed.finalTexts).toEqual(["first half\n\nsecond answer"]);
    expect(resumed.publishedTexts).toEqual([
      { reset: "first half" },
      { delta: "\n\nsecond answer" },
    ]);
  });

  it("takes back what the ended process published after its last checkpoint", async () => {
    const requestId = "github:restarted:after-checkpoint";
    const answering = Promise.withResolvers<void>();
    let step = 0;
    const checkpoint = await lastCheckpointOf({
      requestId,
      doStream: async ({ abortSignal }) => {
        step += 1;
        if (step === 1)
          return level1TextAndToolCallStep("Checking first.", {
            toolCallId: "check",
            toolName: "builtin",
          });
        return {
          stream: new ReadableStream({
            start(controller) {
              abortSignal?.addEventListener("abort", () => controller.error(abortSignal.reason));
              answering.resolve(undefined);
            },
          }),
        };
      },
      modelStarted: answering.promise,
    });
    expect(checkpoint.publishedText).toBe("Checking first.");
    const resumed = await resume({ requestId, checkpoint });

    expect(resumed.publishedTexts).toEqual([
      { reset: "Checking first." },
      { delta: "\n\nsecond answer" },
    ]);
    expect(resumed.finalTexts).toEqual(["Checking first.\n\nsecond answer"]);
  });

  it("numbers its output unless the ended process could not take text back", async () => {
    const store = new SqliteRequestDeliveryStore({
      dbPath: ":memory:",
      codecs: coreRequestDeliveryCodecs,
    });
    const resumeFrom = (publishedText: string | undefined) =>
      resume({
        requestId: "github:restarted:numbered",
        checkpoint: {
          version: 1,
          messages: [question],
          ...(publishedText === undefined ? {} : { publishedText }),
          retainedRequestDeliveries: [],
        },
        answers: store.answers,
      });

    // The store does not know the run before the restart.
    expect((await resumeFrom("")).outputRuns).toEqual([2]);
    expect((await resumeFrom("")).outputRuns).toEqual([3]);
    expect(store.answers.get("github:restarted:numbered").unwrap()).toMatchObject({
      run: 3,
      firstRun: 1,
    });
    expect((await resumeFrom(undefined)).outputRuns).toEqual([]);
    store.close();
  });

  it("numbers a recovered run that the answer store could not take", async () => {
    const { answers, beginRun } = createTestAnswers();
    const requestId = "github:restarted:unstored";
    beginRun({ requestId });
    const resumed = await resume({
      requestId,
      checkpoint: {
        version: 1,
        messages: [question],
        publishedText: "",
        retainedRequestDeliveries: [],
      },
      answers: {
        get: (id) => answers.get(id),
        beginRun: () =>
          Result.err(new AnswerStoreFailed({ code: "SQLITE_FULL", message: "The disk is full" })),
        numberUnstoredRun: (input) => answers.numberUnstoredRun(input),
        beginUnstoredRun: (input) => answers.beginUnstoredRun(input),
      },
    });

    expect(resumed.outputRuns).toEqual([2]);
  });

  function passingClock(): NonNullable<RunnerParams["retryClock"]> {
    let now = 0;
    return {
      now: () => now,
      sleep: async (durationMs) => {
        now += durationMs;
      },
    };
  }

  it.each(["during retry", "after retry"] as const)(
    "resumes without a false end when the disk takes accepted work %s",
    async (recovered) => {
      const accepted = acceptedRunnerDelivery({
        requestDeliveryId: crypto.randomUUID(),
        requestId: "github:restarted:disk-full",
        sessionId: "disk-full",
        queue: "prompt",
        messages: [question],
      });
      let writes = 0;
      let full = true;
      let modelCalls = 0;
      const ends: string[] = [];
      const clock = passingClock();
      await using harness = await startScriptedRunner({
        retryClock: clock,
        requestDelivery: {
          replaceAcceptedWork: () => {
            writes++;
            if (!full) return Result.ok(undefined);
            if (recovered === "during retry") full = false;
            return Result.err(
              new RequestDeliverySqliteFailure({ code: "SQLITE_FULL", message: "disk full" }),
            );
          },
          terminalize: async ({ outcome }: { outcome: { kind: string } }) => {
            ends.push(outcome.kind);
            return Result.ok(undefined);
          },
        } as unknown as BusAgentRunnerRequestDelivery,
        doStream: async () => {
          modelCalls++;
          return level1TextStep("recovered");
        },
      });
      const { runner } = harness;
      const lifecycle = await harness.observe(accepted.requestId);
      (await runner.resumeAcceptedDelivery(accepted)).unwrap();
      await runner.waitForIdle();
      expect(lifecycle.states).not.toContain("failed");
      expect(writes).toBeGreaterThan(1);
      if (recovered === "after retry") {
        expect(clock.now()).toBe(15_000);
        expect(modelCalls).toBe(0);
        expect(ends).toEqual([]);
        expect(runner.unheldDeliveries([accepted.work])).toEqual([accepted.requestDeliveryId]);
        full = false;
        (await runner.resumeAcceptedDelivery(accepted)).unwrap();
        await runner.waitForIdle();
      }
      expect(modelCalls).toBe(1);
      expect(ends).toEqual(["completed"]);
      expect(lifecycle.states).toContain("resolved");
    },
  );

  it("numbers the last text of a run when the store takes its number only after the start", async () => {
    const { answers, beginRun } = createTestAnswers();
    const requestId = "github:restarted:numbered-late";
    beginRun({ requestId });
    let refusals = 3;
    const isRefused = () => refusals > 0 && refusals-- > 0;
    const refusal = () =>
      Result.err(new AnswerStoreFailed({ code: "SQLITE_IOERR_WRITE", message: "disk I/O error" }));
    const resumed = await resume({
      requestId,
      checkpoint: {
        version: 1,
        messages: [question],
        publishedText: "",
        retainedRequestDeliveries: [],
      },
      retryClock: passingClock(),
      answers: {
        get: (id) => answers.get(id),
        beginRun: (input) => (isRefused() ? refusal() : answers.beginRun(input)),
        numberUnstoredRun: (input) => (isRefused() ? refusal() : answers.numberUnstoredRun(input)),
        beginUnstoredRun: (input) => answers.beginUnstoredRun(input),
      },
    });

    expect(resumed.finalTexts).toEqual(["second answer"]);
    expect(resumed.outputRuns).toEqual([2]);
    expect(answers.get(requestId).unwrap()).toMatchObject({ run: 2, firstRun: 1 });
  });

  it("stores an answer before its request ends when the store could not take it at first", async () => {
    const { answers } = createTestAnswers();
    const requestId = "github:restarted:stored-late";
    const refuse = () =>
      Result.err(new AnswerStoreFailed({ code: "SQLITE_FULL", message: "The disk is full" }));
    await resume({
      requestId,
      checkpoint: {
        version: 1,
        messages: [question],
        publishedText: "",
        retainedRequestDeliveries: [],
      },
      retryClock: passingClock(),
      answers: {
        get: refuse,
        beginRun: refuse,
        numberUnstoredRun: refuse,
        beginUnstoredRun: (input) => answers.beginUnstoredRun(input),
      },
    });

    expect(answers.get(requestId).unwrap()).toMatchObject({ run: 1, settledRun: 0 });
  });

  it("leaves the output as it is when the checkpoint does not tell what was published", async () => {
    const resumed = await resume({
      requestId: "github:restarted:older-version",
      checkpoint: {
        version: 1,
        messages: [question, ...calledTool(said("Looking."))],
        retainedRequestDeliveries: [],
      },
    });

    expect(resumed.publishedTexts).toEqual([{ delta: "second answer" }]);
    expect(resumed.finalTexts).toEqual(["second answer"]);
  });
});
