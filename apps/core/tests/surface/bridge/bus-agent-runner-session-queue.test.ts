import { describe, expect, it } from "bun:test";
import { createLilacBus, type StoredMessageV1 } from "@stanley2058/lilac-event-bus";
import { jsonSchema, tool, type ModelMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { Panic, Result } from "better-result";
import { type BlobStore } from "@stanley2058/lilac-blob-storage";
import { AiSdkPiAgent } from "@stanley2058/lilac-agent";
import { mergeToSingleUserMessage } from "../../../src/surface/bridge/bus-agent-runner/controls";
import {
  shouldCancelRunPolicyRequest,
  shouldCancelIdleOnlyGlobalRequest,
  unconsumedControlDisposition,
} from "../../../src/surface/bridge/bus-agent-runner/session-queue";
import { type BusAgentRunnerRequestDelivery } from "../../../src/surface/bridge/bus-agent-runner";
import { RequestDeliverySqliteFailure } from "@stanley2058/lilac-request-delivery";
import { nativeFailure } from "@stanley2058/lilac-native-store/errors";
import type { JobService } from "@stanley2058/lilac-execution/jobs/job-service";
import { ResourceNotFound } from "@stanley2058/lilac-transcript/resource/errors";
import type { ResourceAccess } from "@stanley2058/lilac-transcript/resource/service";
import {
  panicCommand,
  temporaryDirectory,
  scriptedAgent,
  startScriptedRunner,
  throwPanic,
  untilAborted,
  scriptedModelConfig,
  TEST_BLOB_STORE,
  startBusAgentRunner,
  level1TextStep,
  level1ToolCallStep,
  createInMemoryRawBus,
  publishRunnerRequest,
  acceptedRunnerDelivery,
  corePrimaryTestPluginManager,
} from "./bus-agent-runner-test-support";
import { useTestBlobStore } from "./bus-agent-runner-test-support";

useTestBlobStore();

type TerminalizedDelivery = { requestDeliveryId: string; kind: string; code?: string };

function recordingDelivery(
  terminalized: TerminalizedDelivery[],
  accepted?: ReadonlyMap<string, ReturnType<typeof acceptedRunnerDelivery>>,
  beforeTerminalize?: (requestDeliveryId: string) => Promise<void>,
) {
  return {
    handleDelivery: async (requestDeliveryId: string) => {
      if (!accepted) throw new Error("handleDelivery is not used here");
      const record = accepted.get(requestDeliveryId);
      return { disposition: "accepted", record, source: "new" };
    },
    replaceAcceptedWork: () => {
      throw new Error("replaceAcceptedWork is not used here");
    },
    terminalize: async (input: {
      requestDeliveryId: string;
      outcome: { kind: string; code?: string };
    }) => {
      await beforeTerminalize?.(input.requestDeliveryId);
      terminalized.push({
        requestDeliveryId: input.requestDeliveryId,
        kind: input.outcome.kind,
        code: input.outcome.code,
      });
      return Result.ok(undefined);
    },
  } as unknown as BusAgentRunnerRequestDelivery;
}

describe("session queue admission", () => {
  function gatedBlobStore() {
    const gate = Promise.withResolvers<void>();
    const opened = Promise.withResolvers<void>();
    const store = new Proxy(TEST_BLOB_STORE, {
      get(target, property, receiver) {
        if (property !== "open") {
          const value: unknown = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return async (...args: Parameters<BlobStore["open"]>) => {
          opened.resolve(undefined);
          await gate.promise;
          return target.open(...args);
        };
      },
    });
    return { store, gate, opened };
  }

  async function uploadedBlobMessage(text: string): Promise<StoredMessageV1> {
    const uploaded = (
      await TEST_BLOB_STORE.startUpload({
        source: new TextEncoder().encode(text),
        retention: { kind: "durable" },
      })
    ).unwrap();
    const reference = (await uploaded.completion).unwrap();
    return {
      role: "user",
      content: [
        { type: "text", text },
        { type: "blob", blob: reference, mediaType: "text/plain", filename: "note.txt" },
      ],
    };
  }

  it("queues a new request while a recovered run is still materializing", async () => {
    const blobs = gatedBlobStore();
    const modelCalls: string[] = [];
    await using harness = await startScriptedRunner({
      blobStore: blobs.store,
      startPaused: true,
      doStream: async ({ prompt }) => {
        modelCalls.push(JSON.stringify(prompt).includes("recovered work") ? "A" : "B");
        return level1TextStep("done");
      },
    });
    const { runner } = harness;
    const sessionId = "materializing-admission";
    const accepted = acceptedRunnerDelivery({
      requestDeliveryId: crypto.randomUUID(),
      requestId: "github:materializing-admission:a",
      sessionId,
      queue: "prompt",
      messages: [await uploadedBlobMessage("recovered work")],
    });
    const lifecycleA = await harness.observe(accepted.requestId);
    const lifecycleB = await harness.observe("github:materializing-admission:b");
    try {
      (await runner.resumeAcceptedDelivery(accepted)).unwrap();
      runner.activate();
      await blobs.opened.promise;
      await harness.publish({
        requestId: "github:materializing-admission:b",
        sessionId,
        text: "new request",
      });
      await expect(lifecycleB.first).resolves.toBe("queued");
      blobs.gate.resolve(undefined);
      await expect(lifecycleA.terminal).resolves.toBe("resolved");
      await expect(lifecycleB.terminal).resolves.toBe("resolved");
      expect(modelCalls).toEqual(["A", "B"]);
    } finally {
      blobs.gate.resolve(undefined);
    }
  });
  it("keeps recovered work queued when its materialization outlives the drain deadline", async () => {
    const bus = createLilacBus(createInMemoryRawBus({ waitForActiveHandlersOnStop: true }));
    const blobs = gatedBlobStore();
    let modelCalls = 0;
    await using harness = await startScriptedRunner({
      bus,
      blobStore: blobs.store,
      startPaused: true,
      doStream: async () => {
        modelCalls += 1;
        return level1TextStep("should not run");
      },
    });
    const { runner } = harness;
    const sessionId = "materializing-drain";
    const accepted = acceptedRunnerDelivery({
      requestDeliveryId: crypto.randomUUID(),
      requestId: "github:materializing-drain:a",
      sessionId,
      queue: "prompt",
      messages: [await uploadedBlobMessage("recovered work")],
    });
    const lifecycle = await harness.observe(accepted.requestId);
    try {
      (await runner.resumeAcceptedDelivery(accepted)).unwrap();
      runner.activate();
      await blobs.opened.promise;
      await runner.beginDrain({ deadlineMs: 20 });
      blobs.gate.resolve(undefined);
      await runner.waitForIdle();
      expect(modelCalls).toBe(0);
      expect(runner.isSessionBusy(sessionId)).toBe(true);
      expect(lifecycle.states).not.toContain("resolved");
      expect(lifecycle.states).not.toContain("failed");
    } finally {
      blobs.gate.resolve(undefined);
    }
  });
  it("does not start the model when run setup outlives the drain deadline", async () => {
    const setupEntered = Promise.withResolvers<void>();
    const releaseSetup = Promise.withResolvers<void>();
    let modelCalls = 0;
    let pendingJobEvents = true;
    const jobs = {
      noteUserInput: () => undefined,
      subscribe: () => () => undefined,
      hasPendingEvents: () => pendingJobEvents,
      pendingEvents: async () => {
        pendingJobEvents = false;
        setupEntered.resolve(undefined);
        await releaseSetup.promise;
        return [];
      },
      acknowledgeEvents: () => undefined,
      hasActiveAwait: () => false,
      stopAwaitJobs: async () => undefined,
      onRunSettled: async () => undefined,
    } as unknown as JobService;
    await using harness = await startScriptedRunner({
      jobs,
      doStream: async () => {
        modelCalls += 1;
        return level1TextStep("should not run");
      },
    });
    const { runner } = harness;
    const lifecycle = await harness.observe("github:setup-drain:request");
    try {
      await harness.publish({
        requestId: "github:setup-drain:request",
        sessionId: "setup-drain",
        text: "request",
      });
      await setupEntered.promise;
      await runner.beginDrain({ deadlineMs: 20 });
      releaseSetup.resolve(undefined);
      await runner.waitForIdle();
      expect(modelCalls).toBe(0);
      expect(lifecycle.states).not.toContain("resolved");
      expect(lifecycle.states).not.toContain("failed");
    } finally {
      releaseSetup.resolve(undefined);
    }
  });
  it("aborts the active run at the drain deadline while a bus handler blocks shutdown", async () => {
    const bus = createLilacBus(createInMemoryRawBus({ waitForActiveHandlersOnStop: true }));
    const firstStarted = Promise.withResolvers<void>();
    const firstAborted = Promise.withResolvers<void>();
    const intakeEntered = Promise.withResolvers<void>();
    const releaseIntake = Promise.withResolvers<void>();
    let intakeReleased = false;
    await using harness = await startScriptedRunner({
      bus,
      beforeRequestIntake: async (message) => {
        if (message.headers?.request_id !== "github:drain-blocked-subscription:second") return;
        intakeEntered.resolve(undefined);
        await releaseIntake.promise;
      },
      doStream: async ({ abortSignal }) => {
        firstStarted.resolve(undefined);
        await untilAborted(abortSignal);
        firstAborted.resolve(undefined);
        throw abortSignal?.reason ?? new Error("aborted");
      },
    });
    const { runner } = harness;
    try {
      await harness.publish({
        requestId: "github:drain-blocked-subscription:first",
        sessionId: "drain-blocked-subscription:first",
        text: "first request",
      });
      await firstStarted.promise;
      const published = harness.publish({
        requestId: "github:drain-blocked-subscription:second",
        sessionId: "drain-blocked-subscription:second",
        text: "second request",
      });
      await intakeEntered.promise;
      await runner.beginDrain({ deadlineMs: 20 });
      await firstAborted.promise;
      expect(intakeReleased).toBe(false);
      intakeReleased = true;
      releaseIntake.resolve(undefined);
      await published;
    } finally {
      releaseIntake.resolve(undefined);
    }
  });
  it("fails recovered work whose messages cannot load and runs the next request", async () => {
    const terminalized: TerminalizedDelivery[] = [];
    const settled: string[] = [];
    let modelCalls = 0;
    await using harness = await startScriptedRunner({
      startPaused: true,
      requestDelivery: recordingDelivery(terminalized),
      onRequestSettled: (requestDeliveryId) => settled.push(requestDeliveryId),
      doStream: async () => {
        modelCalls += 1;
        return level1TextStep("next request ran");
      },
    });
    const { runner } = harness;
    const sessionId = "unmaterializable-recovery";
    const broken = acceptedRunnerDelivery({
      requestDeliveryId: crypto.randomUUID(),
      requestId: "github:unmaterializable-recovery:broken",
      sessionId,
      queue: "prompt",
      messages: [
        {
          role: "user",
          content: [
            {
              type: "blob",
              blob: {
                version: 1,
                objectId: `b1_${"33".repeat(16)}`,
                sha256: "44".repeat(32),
                byteLength: 1,
              },
              mediaType: "text/plain",
              filename: "missing.txt",
            },
          ],
        },
      ],
    });
    const following = acceptedRunnerDelivery({
      requestDeliveryId: crypto.randomUUID(),
      requestId: "github:unmaterializable-recovery:following",
      sessionId,
      queue: "prompt",
      messages: [{ role: "user", content: "run after the broken request" }],
    });
    const brokenLifecycle = await harness.observe(broken.requestId);
    const followingLifecycle = await harness.observe(following.requestId);
    (await runner.resumeAcceptedDelivery(broken)).unwrap();
    (await runner.resumeAcceptedDelivery(following)).unwrap();
    runner.activate();
    await expect(brokenLifecycle.terminal).resolves.toBe("failed");
    await expect(followingLifecycle.terminal).resolves.toBe("resolved");
    expect(modelCalls).toBe(1);
    expect(terminalized).toContainEqual({
      requestDeliveryId: broken.requestDeliveryId,
      kind: "failed",
      code: "stored-message-materialization-failed",
    });
    expect(settled).toContain(broken.requestDeliveryId);
  });
  it("leaves work accepted during drain for the next start to recover", async () => {
    const intakeEntered = Promise.withResolvers<void>();
    const releaseIntake = Promise.withResolvers<void>();
    const terminalized: TerminalizedDelivery[] = [];
    let modelCalls = 0;
    const sessionId = "drain-admission";
    const accepted = acceptedRunnerDelivery({
      requestDeliveryId: crypto.randomUUID(),
      requestId: "github:drain-admission:request",
      sessionId,
      queue: "prompt",
      messages: [{ role: "user", content: "arrived during shutdown" }],
    });
    await using harness = await startScriptedRunner({
      requestDelivery: recordingDelivery(
        terminalized,
        new Map([[accepted.requestDeliveryId, accepted]]),
      ),
      beforeRequestIntake: async () => {
        intakeEntered.resolve(undefined);
        await releaseIntake.promise;
      },
      doStream: async () => {
        modelCalls += 1;
        return level1TextStep("should not run");
      },
    });
    const { runner } = harness;
    try {
      const published = harness.publish({
        requestDeliveryId: accepted.requestDeliveryId,
        requestId: accepted.requestId,
        sessionId,
        text: "arrived during shutdown",
      });
      await intakeEntered.promise;
      const drained = runner.beginDrain({ deadlineMs: 1_000 });
      releaseIntake.resolve(undefined);
      await Promise.all([published, drained]);
      expect(terminalized).toEqual([]);
      expect(modelCalls).toBe(0);
    } finally {
      releaseIntake.resolve(undefined);
    }
  });

  it("finishes the active run during drain without starting queued work", async () => {
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const modelCalls: string[] = [];
    const sessionId = "drain-queued";
    await using harness = await startScriptedRunner({
      doStream: async ({ prompt }) => {
        const first = JSON.stringify(prompt).includes("first request");
        modelCalls.push(first ? "first" : "queued");
        if (first) {
          firstStarted.resolve(undefined);
          await releaseFirst.promise;
        }
        return level1TextStep("done");
      },
    });
    const { runner } = harness;
    const firstLifecycle = await harness.observe("github:drain-queued:first");
    const queuedLifecycle = await harness.observe("github:drain-queued:queued");
    try {
      await harness.publish({
        requestId: "github:drain-queued:first",
        sessionId,
        text: "first request",
      });
      await firstStarted.promise;
      await harness.publish({
        requestId: "github:drain-queued:queued",
        sessionId,
        text: "queued request",
      });
      await expect(queuedLifecycle.first).resolves.toBe("queued");
      const drained = runner.beginDrain({ deadlineMs: 60_000 });
      releaseFirst.resolve(undefined);
      await drained;
      await expect(firstLifecycle.terminal).resolves.toBe("resolved");
      expect(modelCalls).toEqual(["first"]);
      expect(queuedLifecycle.states).toEqual(["queued"]);
      expect(runner.getActiveLevel1Work()).toEqual([]);
    } finally {
      releaseFirst.resolve(undefined);
    }
  });

  /** `failTerminalize` may wait, which holds the delivery store until the test moves on. */
  async function startFailingStoreRunner(
    sessionId: string,
    failTerminalize: (code: string | undefined) => boolean | Promise<boolean>,
    doStream: Parameters<typeof startScriptedRunner>[0]["doStream"],
  ) {
    const terminalized: TerminalizedDelivery[] = [];
    const panics: Panic[] = [];
    const accepted = new Map<string, ReturnType<typeof acceptedRunnerDelivery>>();
    const admitted = new Set<string>();
    const recording = recordingDelivery(terminalized, accepted);
    const harness = await startScriptedRunner({
      reportFatalPanic: (panic) => panics.push(panic),
      requestDelivery: {
        ...recording,
        handleDelivery: async (requestDeliveryId) => {
          if (admitted.has(requestDeliveryId))
            return { disposition: "commit", reason: "already-accepted" };
          admitted.add(requestDeliveryId);
          return recording.handleDelivery(requestDeliveryId);
        },
        terminalize: async (input) =>
          (await failTerminalize(input.outcome.code))
            ? Result.err(
                new RequestDeliverySqliteFailure({
                  operation: "terminalize",
                  code: "SQLITE_BUSY",
                  message: "database is locked",
                }),
              )
            : recording.terminalize(input),
      },
      doStream,
    });
    const publish = async (input: {
      readonly name: string;
      readonly text: string;
      readonly queue?: "prompt" | "steer" | "interrupt";
      readonly raw?: unknown;
    }): Promise<string> => {
      const delivery = acceptedRunnerDelivery({
        requestDeliveryId: crypto.randomUUID(),
        requestId: `github:${sessionId}:${input.name}`,
        sessionId,
        queue: input.queue ?? "prompt",
        messages: [{ role: "user", content: input.text }],
        raw: input.raw,
      });
      accepted.set(delivery.requestDeliveryId, delivery);
      return harness.publish({ ...delivery.work.data, ...delivery, sessionId, text: input.text });
    };
    return { ...harness, publish, terminalized, panics };
  }

  async function startQueuedCancelRunner(failTerminalize: (code: string | undefined) => boolean) {
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const modelCalls: string[] = [];
    const harness = await startFailingStoreRunner(
      "queued-cancel-store",
      failTerminalize,
      async ({ prompt }) => {
        const first = !JSON.stringify(prompt).includes("queued request");
        modelCalls.push(first ? "first" : "queued");
        if (first) {
          firstStarted.resolve(undefined);
          await releaseFirst.promise;
        }
        return level1TextStep("done");
      },
    );
    await harness.publish({ name: "first", text: "first request" });
    await firstStarted.promise;
    const queued = await harness.publish({ name: "queued", text: "queued request" });
    const cancel = await harness.publish({
      name: "queued",
      text: "",
      queue: "interrupt",
      raw: { cancel: true, cancelQueued: true },
    });
    return {
      queued,
      cancel,
      terminalized: harness.terminalized,
      panics: harness.panics,
      modelCalls,
      finish: async () => {
        releaseFirst.resolve(undefined);
        await harness.runner.waitForIdle();
      },
      async [Symbol.asyncDispose]() {
        releaseFirst.resolve(undefined);
        await harness.close();
      },
    };
  }

  it("retries a queued cancel whose delivery store fails once", async () => {
    let failures = 0;
    await using harness = await startQueuedCancelRunner(
      (code) => code === "cancelled-while-queued" && ++failures === 1,
    );
    await harness.finish();

    expect(harness.panics).toEqual([]);
    expect(harness.modelCalls).toEqual(["first"]);
    expect(harness.terminalized.slice(0, 2)).toEqual([
      {
        requestDeliveryId: harness.queued,
        kind: "cancelled",
        code: "cancelled-while-queued",
      },
      {
        requestDeliveryId: harness.cancel,
        kind: "completed",
        code: "control-projection-recovered",
      },
    ]);
  });

  it("keeps the session moving when a queued cancel never reaches its delivery store", async () => {
    await using harness = await startQueuedCancelRunner(
      (code) => code === "cancelled-while-queued",
    );
    await harness.finish();

    expect(harness.panics).toEqual([]);
    expect(harness.modelCalls).toEqual(["first", "queued"]);
    expect(harness.terminalized).toContainEqual({
      requestDeliveryId: harness.cancel,
      kind: "abandoned",
      code: "intake-failed",
    });
  });

  it("ends an absorbing steer once when its run ends before the delivery store retry", async () => {
    const activeStarted = Promise.withResolvers<void>();
    const releaseActive = Promise.withResolvers<void>();
    const otherStarted = Promise.withResolvers<void>();
    const releaseOther = Promise.withResolvers<void>();
    let failures = 0;
    await using harness = await startFailingStoreRunner(
      "absorbed-steer-store",
      async (code) => {
        if (code !== "absorbed-into-active-control" || ++failures > 1) return false;
        releaseActive.resolve(undefined);
        await otherStarted.promise;
        return true;
      },
      async ({ prompt }) => {
        if (JSON.stringify(prompt).includes("other request")) {
          otherStarted.resolve(undefined);
          await releaseOther.promise;
        } else {
          activeStarted.resolve(undefined);
          await releaseActive.promise;
        }
        return level1TextStep("done");
      },
    );
    try {
      await harness.publish({ name: "active", text: "active request" });
      await activeStarted.promise;
      await harness.publish({ name: "other", text: "other request" });
      const buffered = await harness.publish({
        name: "buffered",
        text: "buffered request",
        raw: { bufferedForActiveRequestId: "github:absorbed-steer-store:active" },
      });
      const steer = await harness.publish({ name: "active", text: "absorb", queue: "steer" });
      releaseOther.resolve(undefined);
      await harness.runner.waitForIdle();

      expect(harness.panics).toEqual([]);
      expect(
        harness.terminalized.filter(({ requestDeliveryId }) =>
          [buffered, steer].includes(requestDeliveryId),
        ),
      ).toEqual([
        { requestDeliveryId: steer, kind: "completed", code: "active-input-applied" },
        {
          requestDeliveryId: buffered,
          kind: "cancelled",
          code: "absorbed-into-active-control",
        },
      ]);
    } finally {
      releaseActive.resolve(undefined);
      otherStarted.resolve(undefined);
      releaseOther.resolve(undefined);
    }
  });

  it("ends a cancel once when the delivery store fails on a transferred control", async () => {
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const firstEnding = Promise.withResolvers<void>();
    const releaseEnding = Promise.withResolvers<void>();
    let failures = 0;
    await using harness = await startFailingStoreRunner(
      "transferred-cancel-store",
      async (code) => {
        if (code === "cancelled-while-queued") return ++failures === 1;
        if (code !== undefined) return false;
        firstEnding.resolve(undefined);
        await releaseEnding.promise;
        return false;
      },
      async () => {
        firstStarted.resolve(undefined);
        await releaseFirst.promise;
        throw new Error("provider rejected the request");
      },
    );
    try {
      const first = await harness.publish({ name: "first", text: "first request" });
      await firstStarted.promise;
      const steer = await harness.publish({ name: "first", text: "steer", queue: "steer" });
      releaseFirst.resolve(undefined);
      await firstEnding.promise;
      const cancel = await harness.publish({
        name: "first",
        text: "",
        queue: "interrupt",
        raw: { cancel: true },
      });
      releaseEnding.resolve(undefined);
      await harness.runner.waitForIdle();

      expect(failures).toBe(2);
      expect(harness.panics).toEqual([]);
      expect(harness.terminalized).toEqual([
        { requestDeliveryId: steer, kind: "cancelled", code: "cancelled-while-queued" },
        { requestDeliveryId: first, kind: "failed", code: undefined },
        { requestDeliveryId: cancel, kind: "completed", code: "active-input-applied" },
      ]);
    } finally {
      releaseFirst.resolve(undefined);
      releaseEnding.resolve(undefined);
    }
  });

  async function startNativeStoreRunner(readFails: (validation: number) => boolean) {
    const terminalized: TerminalizedDelivery[] = [];
    const settled: string[] = [];
    const modelCalls: string[] = [];
    let validations = 0;
    const sessionId = "native:store-read";
    const delivery = acceptedRunnerDelivery({
      requestDeliveryId: crypto.randomUUID(),
      requestId: "native:store-read:input",
      sessionId,
      requestClient: "native",
      queue: "prompt",
      messages: [{ role: "user", content: "accepted native work" }],
    });
    const harness = await startScriptedRunner({
      startPaused: true,
      requestDelivery: recordingDelivery(terminalized),
      nativeExecution: {
        validate: () => {
          validations += 1;
          return readFails(validations)
            ? Result.err(nativeFailure("sqlite", "database is locked"))
            : Result.ok({ safetyMode: "restricted" });
        },
        settled: async (_, outcome) => {
          settled.push(outcome);
          return Result.ok(undefined);
        },
      },
      doStream: async () => {
        modelCalls.push("native");
        return level1TextStep("answer");
      },
    });
    return Object.assign(harness, { delivery, sessionId, terminalized, settled, modelCalls });
  }

  it.each([2, 3])("runs accepted native work when store read %i fails once", async (failed) => {
    await using harness = await startNativeStoreRunner((validation) => validation === failed);
    const lifecycle = await harness.observe(harness.delivery.requestId);
    (await harness.runner.resumeAcceptedDelivery(harness.delivery)).unwrap();
    harness.runner.activate();
    await expect(lifecycle.terminal).resolves.toBe("resolved");
    await harness.runner.waitForIdle();

    expect(harness.modelCalls).toEqual(["native"]);
    expect(harness.terminalized.map(({ kind }) => kind)).toEqual(["completed"]);
  });

  it("fails accepted native work whose store stays unreadable", async () => {
    await using harness = await startNativeStoreRunner((validation) => validation > 1);
    (await harness.runner.resumeAcceptedDelivery(harness.delivery)).unwrap();
    harness.runner.activate();
    await harness.runner.waitForIdle();

    expect(harness.modelCalls).toEqual([]);
    expect(harness.terminalized.map(({ kind }) => kind)).toEqual(["failed"]);
    expect(harness.settled).toEqual(["failed"]);
    expect(harness.runner.isSessionBusy(harness.sessionId)).toBe(false);
  });

  it("leaves native work accepted when its store cannot be read at recovery", async () => {
    await using harness = await startNativeStoreRunner(() => true);
    const resumed = await harness.runner.resumeAcceptedDelivery(harness.delivery);

    expect(resumed.isErr()).toBe(true);
    expect(harness.terminalized).toEqual([]);
  });

  it("waits for a finalizing native run when another drain starts during its cleanup", async () => {
    const settleEntered = Promise.withResolvers<void>();
    const releaseSettle = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    let settles = 0;
    const jobs = {
      noteUserInput: () => undefined,
      subscribe: () => () => undefined,
      hasPendingEvents: () => false,
      hasActiveAwait: () => false,
      stopAwaitJobs: async () => undefined,
      onRunSettled: async () => {
        settles += 1;
        if (settles > 1) return;
        settleEntered.resolve(undefined);
        await releaseSettle.promise;
      },
    } as unknown as NonNullable<Parameters<typeof startBusAgentRunner>[0]["jobs"]>;
    await using harness = await startScriptedRunner({
      jobs,
      startPaused: true,
      nativeExecution: {
        validate: () => Result.ok({ safetyMode: "restricted" }),
        settled: async () => Result.ok(undefined),
      },
      doStream: async ({ prompt, abortSignal }) => {
        if (JSON.stringify(prompt).includes("first native request")) {
          return level1TextStep("first done");
        }
        secondStarted.resolve(undefined);
        await untilAborted(abortSignal);
        throw Object.assign(new Error("cancelled"), { name: "AbortError" });
      },
    });
    const { runner } = harness;
    const sessionId = "native:finalizing";
    const nativeDelivery = (name: string, text: string) =>
      acceptedRunnerDelivery({
        requestDeliveryId: crypto.randomUUID(),
        requestId: `native:finalizing:${name}`,
        sessionId,
        queue: "prompt",
        messages: [{ role: "user", content: text }],
      });
    const first = nativeDelivery("first", "first native request");
    const second = nativeDelivery("second", "second native request");
    try {
      (await runner.resumeAcceptedDelivery(first)).unwrap();
      runner.activate();
      await settleEntered.promise;
      (await runner.resumeAcceptedDelivery(second)).unwrap();
      await secondStarted.promise;
      const cancelled = runner.cancelNativeSession(sessionId);
      const early = await Promise.race([
        cancelled.then(() => "returned" as const),
        new Promise<"waiting">((resolve) => setImmediate(() => resolve("waiting"))),
      ]);
      releaseSettle.resolve(undefined);
      (await cancelled).unwrap();
      expect(early).toBe("waiting");
    } finally {
      releaseSettle.resolve(undefined);
    }
  });
  it("stops within the caller's deadline while terminal cleanup hangs", async () => {
    await using temporary = await temporaryDirectory();
    const customCommands = await panicCommand(temporary.dataDir);
    const panic = new Panic({ message: "custom command invariant failed" });
    customCommands.execute = async () => {
      throw panic;
    };
    const cleanupStarted = Promise.withResolvers<void>();
    const pluginManager = corePrimaryTestPluginManager();
    const bus = createLilacBus(createInMemoryRawBus());
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "stop-deadline",
      reportFatalPanic: () => undefined,
      config: scriptedModelConfig(),
      pluginManager,
      customCommands,
      issueControlCapability: () => ({ capability: "stop-deadline", principal: null }),
      expireControlCapability: () => {
        cleanupStarted.resolve(undefined);
        return new Promise<never>(() => undefined);
      },
      createAgent: () => {
        throw new Error("custom command Panic must stop before agent creation");
      },
    });
    try {
      await publishRunnerRequest({
        bus,
        requestId: "github:stop-deadline:request",
        sessionId: "stop-deadline",
        text: "/lilac:panic",
        raw: {
          customCommand: { name: "panic", args: [], text: "/lilac:panic", source: "text" },
        },
      });
      await cleanupStarted.promise;
      const startedAt = performance.now();
      await runner.stop({ deadlineAtMs: Date.now() + 50 }).catch((cause: unknown) => {
        expect(cause).toBe(panic);
      });
      expect(performance.now() - startedAt).toBeLessThan(2_000);
    } finally {
      await pluginManager.destroy();
      await bus.close();
    }
  });

  it("stops within the caller's deadline while the subscription stop hangs", async () => {
    const baseBus = createLilacBus(createInMemoryRawBus());
    const stopRequested = Promise.withResolvers<void>();
    const bus: typeof baseBus = {
      ...baseBus,
      subscribeTopic: async (topic, opts, handler, deliveryPolicy) => {
        const started = await baseBus.subscribeTopic(topic, opts, handler, deliveryPolicy);
        return started.map((subscription) => ({
          done: subscription.done,
          stop: () => {
            stopRequested.resolve(undefined);
            return new Promise<never>(() => undefined);
          },
        }));
      },
    };
    const pluginManager = corePrimaryTestPluginManager();
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "stop-subscription-deadline",
      reportFatalPanic: throwPanic,
      config: scriptedModelConfig(),
      pluginManager,
      issueControlCapability: () => ({ capability: "stop-subscription-deadline", principal: null }),
      createAgent: () => {
        throw new Error("no request is published");
      },
    });
    try {
      const startedAt = performance.now();
      await runner.stop({ deadlineAtMs: Date.now() + 50 });
      await stopRequested.promise;
      expect(performance.now() - startedAt).toBeLessThan(2_000);
    } finally {
      await pluginManager.destroy();
      await baseBus.close();
    }
  });
  it("reports a subscription stop panic that lands after the deadline", async () => {
    const baseBus = createLilacBus(createInMemoryRawBus());
    const failStop = Promise.withResolvers<void>();
    const panic = new Panic({ message: "subscription stop invariant failed" });
    const bus: typeof baseBus = {
      ...baseBus,
      subscribeTopic: async (topic, opts, handler, deliveryPolicy) => {
        const started = await baseBus.subscribeTopic(topic, opts, handler, deliveryPolicy);
        return started.map((subscription) => ({
          done: subscription.done,
          stop: async () => {
            await failStop.promise;
            throw panic;
          },
        }));
      },
    };
    const reported = Promise.withResolvers<unknown>();
    const pluginManager = corePrimaryTestPluginManager();
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "stop-subscription-late-panic",
      reportFatalPanic: (fatal) => reported.resolve(fatal),
      config: scriptedModelConfig(),
      pluginManager,
      issueControlCapability: () => ({
        capability: "stop-subscription-late-panic",
        principal: null,
      }),
      createAgent: () => {
        throw new Error("no request is published");
      },
    });
    try {
      await runner.stop({ deadlineAtMs: Date.now() + 20 });
      failStop.resolve(undefined);
      await expect(reported.promise).resolves.toBe(panic);
    } finally {
      failStop.resolve(undefined);
      await pluginManager.destroy();
      await baseBus.close();
    }
  });
  it("evicts session state once its runs finish", async () => {
    await using harness = await startScriptedRunner({
      doStream: async () => level1TextStep("done"),
    });
    const { runner } = harness;
    const lifecycle = await harness.observe("github:idle-eviction:request");
    await harness.publish({
      requestId: "github:idle-eviction:request",
      sessionId: "idle-eviction",
      text: "finish and leave",
    });
    await expect(lifecycle.terminal).resolves.toBe("resolved");
    await runner.waitForIdle();
    expect(runner.trackedSessionCount()).toBe(0);

    await harness.publish({
      requestId: "github:idle-eviction:stray-cancel",
      sessionId: "idle-eviction-stray",
      queue: "interrupt",
      text: "",
      messages: [],
      raw: { cancel: true },
    });
    expect(runner.trackedSessionCount()).toBe(0);
  });
  it("runs a steer whose run ended while it loaded as a new run", async () => {
    const controlLoading = Promise.withResolvers<void>();
    const releaseControl = Promise.withResolvers<void>();
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const secondModelCall = Promise.withResolvers<number>();
    const releaseSecond = Promise.withResolvers<void>();
    let agentsCreated = 0;
    let modelCalls = 0;
    // Only the running agent's materialization opens resources, so this gates the steer there.
    const resourceAccess = {
      describe: (uri: string) =>
        Result.ok({ uri, detectedMediaType: "image/png", declaredMediaType: "image/png" }),
      open: async (uri: string) => {
        controlLoading.resolve(undefined);
        await releaseControl.promise;
        return Result.err(new ResourceNotFound({ uri, message: "gone" }));
      },
    } as unknown as Pick<ResourceAccess, "describe" | "open">;
    await using harness = await startScriptedRunner({
      resourceAccess,
      createAgent: (options) => {
        agentsCreated += 1;
        return new AiSdkPiAgent({
          ...options,
          model: new MockLanguageModelV4({
            modelId: "ended-target-control",
            doStream: async () => {
              modelCalls += 1;
              if (modelCalls === 1) {
                firstStarted.resolve(undefined);
                await releaseFirst.promise;
              } else if (modelCalls === 2) {
                secondModelCall.resolve(agentsCreated);
                await releaseSecond.promise;
              }
              return level1TextStep("done");
            },
          }),
        });
      },
    });
    const { runner } = harness;
    const sessionId = "ended-target-control";
    const requestId = "github:ended-target-control:request";
    try {
      await harness.publish({ requestId, sessionId, text: "first request" });
      await firstStarted.promise;
      const steer = harness.publish({
        requestId,
        sessionId,
        queue: "steer",
        text: "late steer",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "late steer" },
              {
                type: "resource",
                uri: "resource://r1_00000000000000000000000000000001",
                mediaType: "image/png",
                filename: "image.png",
              },
            ],
          },
        ],
      });
      await controlLoading.promise;
      releaseFirst.resolve(undefined);
      await runner.waitForIdle();
      releaseControl.resolve(undefined);
      await steer;
      await expect(secondModelCall.promise).resolves.toBe(2);
      // The rerouted steer must run inside the session's tracked state, so later work queues behind it.
      expect(runner.trackedSessionCount()).toBe(1);
      expect(runner.isSessionBusy(sessionId)).toBe(true);
      await harness.publish({
        requestId: "github:ended-target-control:third",
        sessionId,
        text: "third request",
      });
      expect(modelCalls).toBe(2);
      releaseSecond.resolve(undefined);
      await runner.waitForIdle();
      expect(modelCalls).toBe(3);
    } finally {
      releaseFirst.resolve(undefined);
      releaseControl.resolve(undefined);
      releaseSecond.resolve(undefined);
    }
  });
  it("runs a steer that its run ended without consuming as the next prompt", async () => {
    const sessionId = "unconsumed-steer";
    const requestId = "github:unconsumed-steer:request";
    const first = acceptedRunnerDelivery({
      requestDeliveryId: crypto.randomUUID(),
      requestId,
      sessionId,
      queue: "prompt",
      messages: [{ role: "user", content: "first request" }],
    });
    const steer = acceptedRunnerDelivery({
      requestDeliveryId: crypto.randomUUID(),
      requestId,
      sessionId,
      queue: "steer",
      messages: [{ role: "user", content: "late steer" }],
    });
    const accepted = new Map([
      [first.requestDeliveryId, first],
      [steer.requestDeliveryId, steer],
    ]);
    const terminalized: TerminalizedDelivery[] = [];
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const secondPrompt = Promise.withResolvers<string>();
    let modelCalls = 0;
    await using harness = await startScriptedRunner({
      requestDelivery: recordingDelivery(terminalized, accepted),
      doStream: async ({ prompt }) => {
        modelCalls += 1;
        if (modelCalls === 1) {
          firstStarted.resolve(undefined);
          await releaseFirst.promise;
          throw new Error("provider rejected the request");
        }
        secondPrompt.resolve(JSON.stringify(prompt));
        return level1TextStep("steer handled");
      },
    });
    const { runner } = harness;
    try {
      await harness.publish({
        requestDeliveryId: first.requestDeliveryId,
        requestId,
        sessionId,
        text: "first request",
      });
      await firstStarted.promise;
      await harness.publish({
        requestDeliveryId: steer.requestDeliveryId,
        requestId,
        sessionId,
        queue: "steer",
        text: "late steer",
      });
      releaseFirst.resolve(undefined);

      await expect(secondPrompt.promise).resolves.toContain("late steer");
      // The steer's delivery stays accepted until the run that applies it ends.
      expect(terminalized.map(({ requestDeliveryId }) => requestDeliveryId)).toEqual([
        first.requestDeliveryId,
      ]);
      await runner.waitForIdle();
      expect(modelCalls).toBe(2);
      // It ends as its own run's delivery, not as input the failed run applied.
      expect(terminalized).toEqual([
        { requestDeliveryId: first.requestDeliveryId, kind: "failed", code: undefined },
        { requestDeliveryId: steer.requestDeliveryId, kind: "completed", code: undefined },
      ]);
    } finally {
      releaseFirst.resolve(undefined);
    }
  });
  it("returns from an interrupt delivery before the agent settles", async () => {
    const stuckStarted = Promise.withResolvers<void>();
    const releaseStuck = Promise.withResolvers<void>();
    await using harness = await startScriptedRunner({
      createAgent: (options) => {
        let modelCalls = 0;
        return new AiSdkPiAgent({
          ...options,
          model: new MockLanguageModelV4({
            modelId: "control-isolation",
            doStream: async ({ prompt }) => {
              modelCalls += 1;
              const stuck = JSON.stringify(prompt).includes("ignore aborts");
              if (stuck && modelCalls === 1) {
                return level1ToolCallStep([{ toolCallId: "stuck", toolName: "stuck" }]);
              }
              return level1TextStep("done");
            },
          }),
          beforeStep: undefined,
          normalizeToolResultOutput: undefined,
          tools: {
            stuck: tool({
              inputSchema: jsonSchema({ type: "object", additionalProperties: false }),
              execute: async () => {
                stuckStarted.resolve(undefined);
                await releaseStuck.promise;
                return "released";
              },
            }),
          },
        });
      },
    });
    const { runner } = harness;
    const stuckRequestId = "github:control-isolation:stuck";
    const otherRequestId = "github:control-isolation:other";
    const stuckLifecycle = await harness.observe(stuckRequestId);
    const otherLifecycle = await harness.observe(otherRequestId);
    try {
      await harness.publish({
        requestId: stuckRequestId,
        sessionId: "control-isolation-stuck",
        text: "ignore aborts",
      });
      await stuckStarted.promise;
      // The in-memory bus resolves a publish once its handler returns.
      await harness.publish({
        requestId: stuckRequestId,
        sessionId: "control-isolation-stuck",
        queue: "interrupt",
        text: "interrupt now",
      });
      await harness.publish({
        requestId: otherRequestId,
        sessionId: "control-isolation-other",
        text: "independent work",
      });
      await expect(otherLifecycle.terminal).resolves.toBe("resolved");
      releaseStuck.resolve(undefined);
      await expect(stuckLifecycle.terminal).resolves.toBe("resolved");
      await runner.waitForIdle();
    } finally {
      releaseStuck.resolve(undefined);
    }
  });
  /**
   * Starts a runner whose first model call blocks until `releaseFirst`, then fails (or answers
   * with `firstCallSucceeds`), so controls published meanwhile stay queued in the agent. Later
   * calls record their user messages.
   */
  async function startUnconsumedControlRunner(hooks: {
    readonly beforeTerminalize?: (requestDeliveryId: string) => Promise<void>;
    readonly beforeQuestionCancel?: () => Promise<void>;
    readonly firstCallSucceeds?: boolean;
  }) {
    const baseBus = createLilacBus(createInMemoryRawBus());
    const handled = new Map<string, PromiseWithResolvers<void>>();
    const handledDelivery = (requestDeliveryId: string) => {
      const existing = handled.get(requestDeliveryId);
      if (existing) return existing;
      const created = Promise.withResolvers<void>();
      handled.set(requestDeliveryId, created);
      return created;
    };
    const bus: typeof baseBus = {
      ...baseBus,
      subscribeTopic: (topic, opts, handler, deliveryPolicy) =>
        baseBus.subscribeTopic(
          topic,
          opts,
          async (msg, ctx) => {
            const result = await handler(msg, ctx);
            const data = msg.data as { requestDeliveryId?: string };
            if (data.requestDeliveryId) handledDelivery(data.requestDeliveryId).resolve(undefined);
            return result;
          },
          deliveryPolicy,
        ),
    };
    const pluginManager = corePrimaryTestPluginManager();
    const sessionId = "unconsumed-controls";
    const requestId = "github:unconsumed-controls:request";
    const accepted = new Map<string, ReturnType<typeof acceptedRunnerDelivery>>();
    const terminalized: TerminalizedDelivery[] = [];
    const prompts: string[][] = [];
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    let modelCalls = 0;
    const runner = await startBusAgentRunner({
      bus,
      subscriptionId: "unconsumed-controls",
      reportFatalPanic: throwPanic,
      config: scriptedModelConfig(),
      pluginManager,
      ...(hooks.beforeQuestionCancel
        ? {
            questions: {
              subscribe: () => () => {},
              listDeferred: () => Result.ok([]),
              cancelRequest: hooks.beforeQuestionCancel,
            } as unknown as NonNullable<Parameters<typeof startBusAgentRunner>[0]["questions"]>,
          }
        : {}),
      requestDelivery: recordingDelivery(terminalized, accepted, hooks.beforeTerminalize),
      issueControlCapability: () => ({ capability: "unconsumed-controls", principal: null }),
      createAgent: scriptedAgent("unconsumed-controls", async ({ prompt }) => {
        modelCalls += 1;
        if (modelCalls === 1) {
          firstStarted.resolve(undefined);
          await releaseFirst.promise;
          if (hooks.firstCallSucceeds) return level1TextStep("first answer");
          throw new Error("provider rejected the request");
        }
        prompts.push(userTexts(prompt));
        return level1TextStep("handled");
      }),
    });

    const publish = async (input: {
      readonly queue: "prompt" | "followUp" | "steer";
      readonly text: string;
      readonly requestId?: string;
      readonly raw?: unknown;
    }): Promise<string> => {
      const delivery = acceptedRunnerDelivery({
        requestDeliveryId: crypto.randomUUID(),
        requestId: input.requestId ?? requestId,
        sessionId,
        queue: input.queue,
        messages: [{ role: "user", content: input.text }],
        raw: input.raw,
      });
      accepted.set(delivery.requestDeliveryId, delivery);
      return publishRunnerRequest({
        bus,
        requestDeliveryId: delivery.requestDeliveryId,
        requestId: input.requestId ?? requestId,
        sessionId,
        queue: input.queue,
        text: input.text,
        raw: input.raw,
      });
    };
    const cancel = async (): Promise<void> => {
      const requestDeliveryId = await publishRunnerRequest({
        bus,
        requestId,
        sessionId,
        queue: "interrupt",
        text: "",
        raw: { cancel: true },
      });
      await handledDelivery(requestDeliveryId).promise;
    };

    return {
      runner,
      publish,
      handled: (requestDeliveryId: string) => handledDelivery(requestDeliveryId).promise,
      cancel,
      terminalized,
      prompts,
      firstStarted,
      releaseFirst,
      modelCalls: () => modelCalls,
      close: async () => {
        releaseFirst.resolve(undefined);
        await runner.stop();
        await pluginManager.destroy();
        await baseBus.close();
      },
    };
  }

  function userTexts(prompt: readonly { role: string; content: unknown }[]): string[] {
    return prompt.flatMap((message) =>
      message.role === "user" && Array.isArray(message.content)
        ? message.content.flatMap((part: { type?: string; text?: string }) =>
            part.type === "text" && part.text ? [part.text] : [],
          )
        : [],
    );
  }

  it("runs unconsumed steers and follow-ups in arrival order ahead of queued prompts", async () => {
    const harness = await startUnconsumedControlRunner({});
    try {
      const first = await harness.publish({ queue: "prompt", text: "first request" });
      await harness.firstStarted.promise;
      const steer = await harness.publish({ queue: "steer", text: "early steer" });
      const followUp = await harness.publish({ queue: "followUp", text: "follow-up" });
      const queued = await harness.publish({
        queue: "prompt",
        text: "queued prompt",
        requestId: "github:unconsumed-controls:queued",
      });
      const lateSteer = await harness.publish({ queue: "steer", text: "late steer" });
      harness.releaseFirst.resolve(undefined);

      await harness.runner.waitForIdle();

      // The requeued controls share the request, so its next run coalesces them in arrival order.
      expect(harness.prompts).toEqual([
        ["early steer", "follow-up", "late steer"],
        ["queued prompt"],
      ]);
      expect(harness.terminalized).toEqual([
        { requestDeliveryId: first, kind: "failed", code: undefined },
        { requestDeliveryId: steer, kind: "completed", code: undefined },
        { requestDeliveryId: followUp, kind: "completed", code: "coalesced-into-active-run" },
        { requestDeliveryId: lateSteer, kind: "completed", code: "coalesced-into-active-run" },
        { requestDeliveryId: queued, kind: "completed", code: undefined },
      ]);
    } finally {
      await harness.close();
    }
  });

  it("drops unconsumed controls when a cancel lands during run cleanup", async () => {
    const cleanupReached = Promise.withResolvers<void>();
    const releaseCleanup = Promise.withResolvers<void>();
    const harness = await startUnconsumedControlRunner({
      beforeQuestionCancel: async () => {
        cleanupReached.resolve(undefined);
        await releaseCleanup.promise;
      },
    });
    try {
      const first = await harness.publish({ queue: "prompt", text: "first request" });
      await harness.firstStarted.promise;
      const steer = await harness.publish({ queue: "steer", text: "steer" });
      const followUp = await harness.publish({ queue: "followUp", text: "follow-up" });
      harness.releaseFirst.resolve(undefined);
      await cleanupReached.promise;
      await harness.cancel();
      releaseCleanup.resolve(undefined);

      await harness.runner.waitForIdle();

      expect(harness.modelCalls()).toBe(1);
      expect(harness.terminalized.map(({ requestDeliveryId }) => requestDeliveryId).sort()).toEqual(
        [first, steer, followUp].sort(),
      );
    } finally {
      releaseCleanup.resolve(undefined);
      await harness.close();
    }
  });

  async function startFinalizingRun() {
    const cleanupReached = Promise.withResolvers<void>();
    const releaseCleanup = Promise.withResolvers<void>();
    const harness = await startUnconsumedControlRunner({
      firstCallSucceeds: true,
      beforeQuestionCancel: async () => {
        cleanupReached.resolve(undefined);
        await releaseCleanup.promise;
      },
    });
    const first = await harness.publish({ queue: "prompt", text: "first request" });
    await harness.firstStarted.promise;
    harness.releaseFirst.resolve(undefined);
    await cleanupReached.promise;
    return { harness, first, releaseCleanup };
  }

  it("ends a steer that needs its run once the run is finalizing, without a model call", async () => {
    const { harness, first, releaseCleanup } = await startFinalizingRun();
    try {
      // Native steers require their run, so one that misses it ends instead of starting a run.
      const steer = await harness.publish({
        queue: "steer",
        text: "late steer",
        raw: { requiresActive: true },
      });
      await harness.handled(steer);
      releaseCleanup.resolve(undefined);

      await harness.runner.waitForIdle();

      expect(harness.modelCalls()).toBe(1);
      expect(harness.terminalized).toEqual([
        { requestDeliveryId: steer, kind: "abandoned", code: "active-request-mismatch" },
        { requestDeliveryId: first, kind: "completed", code: undefined },
      ]);
    } finally {
      releaseCleanup.resolve(undefined);
      await harness.close();
    }
  });

  it("runs a steer that reaches a finalizing run as the next prompt", async () => {
    const { harness, first, releaseCleanup } = await startFinalizingRun();
    try {
      const steer = await harness.publish({ queue: "steer", text: "late steer" });
      await harness.handled(steer);
      releaseCleanup.resolve(undefined);

      await harness.runner.waitForIdle();

      expect(harness.prompts).toEqual([["late steer"]]);
      expect(harness.terminalized).toEqual([
        { requestDeliveryId: first, kind: "completed", code: undefined },
        { requestDeliveryId: steer, kind: "completed", code: undefined },
      ]);
    } finally {
      releaseCleanup.resolve(undefined);
      await harness.close();
    }
  });

  it("cancels transferred controls when a cancel lands during run finalization", async () => {
    let first = "";
    const terminalizeReached = Promise.withResolvers<void>();
    const releaseTerminalize = Promise.withResolvers<void>();
    const harness = await startUnconsumedControlRunner({
      beforeTerminalize: async (requestDeliveryId) => {
        if (requestDeliveryId !== first) return;
        terminalizeReached.resolve(undefined);
        await releaseTerminalize.promise;
      },
    });
    try {
      first = await harness.publish({ queue: "prompt", text: "first request" });
      await harness.firstStarted.promise;
      const steer = await harness.publish({ queue: "steer", text: "steer" });
      const followUp = await harness.publish({ queue: "followUp", text: "follow-up" });
      harness.releaseFirst.resolve(undefined);
      await terminalizeReached.promise;
      await harness.cancel();
      releaseTerminalize.resolve(undefined);

      await harness.runner.waitForIdle();

      expect(harness.modelCalls()).toBe(1);
      expect(harness.terminalized).toEqual([
        { requestDeliveryId: steer, kind: "cancelled", code: "cancelled-while-queued" },
        { requestDeliveryId: followUp, kind: "cancelled", code: "cancelled-while-queued" },
        { requestDeliveryId: first, kind: "failed", code: undefined },
      ]);
    } finally {
      releaseTerminalize.resolve(undefined);
      await harness.close();
    }
  });
});

describe("unconsumedControlDisposition", () => {
  it("runs a primary run's unconsumed controls as the next prompts", () => {
    expect(unconsumedControlDisposition({ ...ended, workflowRequest: false })).toBe("requeue");
  });

  const ended = { terminalPanic: false, terminalized: true, cancelled: false };

  it("ends a workflow request's unconsumed controls with it", () => {
    expect(unconsumedControlDisposition({ ...ended, workflowRequest: true })).toBe("abandon");
  });

  it("releases controls after a panic, a cancel, or a run left for recovery", () => {
    for (const workflowRequest of [false, true]) {
      expect(unconsumedControlDisposition({ ...ended, terminalPanic: true, workflowRequest })).toBe(
        "release",
      );
      expect(unconsumedControlDisposition({ ...ended, cancelled: true, workflowRequest })).toBe(
        "release",
      );
      expect(unconsumedControlDisposition({ ...ended, terminalized: false, workflowRequest })).toBe(
        "release",
      );
    }
  });
});

describe("shouldCancelIdleOnlyGlobalRequest", () => {
  it("cancels when another non-heartbeat session is running", () => {
    type IdleOnlyGlobalState =
      Parameters<typeof shouldCancelIdleOnlyGlobalRequest>[0]["states"] extends ReadonlyMap<
        string,
        infer T
      >
        ? T
        : never;

    const states = new Map<string, IdleOnlyGlobalState>([
      [
        "discord-session",
        {
          running: true,
          agent: null,
          queue: [],
          activeRequestId: "req:1",
          activeRun: null,
          compactedToolCallIds: new Set<string>(),
        },
      ],
      [
        "__heartbeat__",
        {
          running: false,
          agent: null,
          queue: [],
          activeRequestId: null,
          activeRun: null,
          compactedToolCallIds: new Set<string>(),
        },
      ],
    ]);

    expect(
      shouldCancelIdleOnlyGlobalRequest({
        runPolicy: "idle_only_global",
        sessionId: "__heartbeat__",
        states,
      }),
    ).toBe(true);
  });

  it("cancels when the heartbeat session is already running", () => {
    type IdleOnlyGlobalState =
      Parameters<typeof shouldCancelIdleOnlyGlobalRequest>[0]["states"] extends ReadonlyMap<
        string,
        infer T
      >
        ? T
        : never;

    const states = new Map<string, IdleOnlyGlobalState>([
      [
        "__heartbeat__",
        {
          running: true,
          agent: null,
          queue: [],
          activeRequestId: "heartbeat:1",
          activeRun: null,
          compactedToolCallIds: new Set<string>(),
        },
      ],
    ]);

    expect(
      shouldCancelIdleOnlyGlobalRequest({
        runPolicy: "idle_only_global",
        sessionId: "__heartbeat__",
        states,
      }),
    ).toBe(true);
  });
});

describe("shouldCancelRunPolicyRequest", () => {
  it("cancels idle_only_session when the session is already running", () => {
    type RunnerState =
      Parameters<typeof shouldCancelRunPolicyRequest>[0]["states"] extends ReadonlyMap<
        string,
        infer T
      >
        ? T
        : never;

    const states = new Map<string, RunnerState>([
      [
        "chan",
        {
          running: true,
          agent: null,
          queue: [],
          activeRequestId: "req:1",
          activeRun: null,
          compactedToolCallIds: new Set<string>(),
        },
      ],
    ]);

    expect(
      shouldCancelRunPolicyRequest({
        runPolicy: "idle_only_session",
        sessionId: "chan",
        states,
      }),
    ).toBe(true);
  });
});

describe("mergeToSingleUserMessage", () => {
  it("keeps all user text when merging plain-text messages", () => {
    const out = mergeToSingleUserMessage([
      { role: "user", content: "B one" },
      { role: "assistant", content: "ignored" },
      { role: "user", content: "C two" },
      { role: "user", content: "D steer" },
    ] satisfies ModelMessage[]);

    expect(out.role).toBe("user");
    expect(out.content).toBe("B one\n\nC two\n\nD steer");
  });

  it("preserves later metadata lines at merged block boundaries", () => {
    const out = mergeToSingleUserMessage([
      {
        role: "user",
        content: '<LILAC_META:v1>{"platform":"discord","message_id":"m1"}</LILAC_META:v1>\nfirst',
      },
      {
        role: "user",
        content: '<LILAC_META:v1>{"platform":"discord","message_id":"m2"}</LILAC_META:v1>\nsecond',
      },
    ] satisfies ModelMessage[]);

    expect(out.role).toBe("user");
    expect(typeof out.content).toBe("string");
    expect(out.content).toContain("m1");
    expect(out.content).toContain(
      '\n\n<LILAC_META:v1>{"platform":"discord","message_id":"m2"}</LILAC_META:v1>\nsecond',
    );
  });

  it("preserves buffered multipart content and steering text in one merged user message", () => {
    const out = mergeToSingleUserMessage([
      {
        role: "user",
        content: [
          { type: "text", text: "B with image" },
          {
            type: "file",
            data: new Uint8Array([1, 2, 3]),
            mediaType: "image/png",
          },
        ],
      },
      { role: "user", content: "D steer" },
    ] satisfies ModelMessage[]);

    expect(out.role).toBe("user");
    expect(Array.isArray(out.content)).toBe(true);
    expect(
      Array.isArray(out.content) &&
        out.content.some((part) => part.type === "text" && part.text.includes("B with image")),
    ).toBe(true);
    expect(
      Array.isArray(out.content) &&
        out.content.some((part) => part.type === "text" && part.text.includes("D steer")),
    ).toBe(true);
    expect(Array.isArray(out.content) && out.content.some((part) => part.type === "file")).toBe(
      true,
    );
  });

  it("preserves steering multipart content and buffered text in one merged user message", () => {
    const out = mergeToSingleUserMessage([
      { role: "user", content: "B one" },
      {
        role: "user",
        content: [
          { type: "text", text: "D interrupt with image" },
          {
            type: "file",
            data: new Uint8Array([7, 8]),
            mediaType: "image/jpeg",
          },
        ],
      },
    ] satisfies ModelMessage[]);

    expect(out.role).toBe("user");
    expect(Array.isArray(out.content)).toBe(true);
    expect(
      Array.isArray(out.content) &&
        out.content.some((part) => part.type === "text" && part.text.includes("B one")),
    ).toBe(true);
    expect(
      Array.isArray(out.content) &&
        out.content.some((part) => part.type === "text" && part.text.includes("D interrupt")),
    ).toBe(true);
    expect(Array.isArray(out.content) && out.content.some((part) => part.type === "file")).toBe(
      true,
    );
  });
});
