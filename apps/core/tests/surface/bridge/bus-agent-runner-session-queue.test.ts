import { discordInputKeys } from "@stanley2058/lilac-surface-discord/discord-input";
import { describe, expect, it, spyOn } from "bun:test";
import { createTestAnswers } from "../../../../../packages/request-delivery/tests/helpers/answer-store";
import { AnswerStoreFailed } from "@stanley2058/lilac-request-delivery/answer-store";
import {
  buildCoreLineageManifestV2,
  createLilacBus,
  lilacEventTypes,
  type StoredMessageV1,
} from "@stanley2058/lilac-event-bus";
import { APICallError, jsonSchema, tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { Panic, Result } from "better-result";
import {
  BlobAdapterFailure,
  BlobStoreClosed,
  type BlobStore,
} from "@stanley2058/lilac-blob-storage";
import { AiSdkPiAgent, RunSuspended } from "@stanley2058/lilac-agent";
import { mergeToSingleUserMessage } from "../../../src/surface/bridge/bus-agent-runner/controls";
import {
  mergeQueuedForSameRequest,
  readDiscordMessageIds,
  shouldCancelRunPolicyRequest,
  shouldCancelIdleOnlyGlobalRequest,
  unconsumedControlDisposition,
  type SessionQueue,
} from "../../../src/surface/bridge/bus-agent-runner/session-queue";
import type { BusAgentRunnerRequestDelivery } from "../../../src/surface/bridge/bus-agent-runner";
import { RequestDeliverySqliteFailure } from "@stanley2058/lilac-request-delivery";
import { nativeFailure } from "@stanley2058/lilac-native-store/errors";
import { TranscriptStoreSqliteDriverFailure } from "@stanley2058/lilac-transcript/transcript-store";
import {
  parseRequestControlFromRaw,
  type AgentRunnerRaw,
} from "../../../src/surface/bridge/bus-agent-runner/raw";
import {
  isEndedBy,
  takeRecoveredCancel,
  type Enqueued,
} from "../../../src/surface/bridge/bus-agent-runner/session-queue";
import {
  AgentRunJournalConflict,
  type AgentRunRecoveryHead,
} from "@stanley2058/lilac-request-delivery/agent-run-journal";
import type { WorkflowLiveParentBridge } from "@stanley2058/lilac-workflow/workflow-live-parent-bridge";
import { formatSurfaceMetadataLine } from "@stanley2058/lilac-surface-contracts/surface-metadata";
import { ResourceNotFound } from "@stanley2058/lilac-transcript/resource/errors";
import type { ResourceAccess } from "@stanley2058/lilac-transcript/resource/service";
import {
  panicCommand,
  temporaryDirectory,
  idleJobs,
  scriptedAgent,
  startScriptedRunner,
  throwPanic,
  untilAborted,
  scriptedModelConfig,
  TEST_BLOB_STORE,
  startBusAgentRunner,
  level1TestToolset,
  level1TextStep,
  level1ToolCallStep,
  createInMemoryRawBus,
  publishRunnerRequest,
  acceptedRunnerDelivery,
  corePrimaryTestPluginManager,
  observeRequestLifecycle,
} from "./bus-agent-runner-test-support";
import { useTestBlobStore } from "./bus-agent-runner-test-support";

useTestBlobStore();

type TerminalizedDelivery = { requestDeliveryId: string; kind: string; code?: string };

function reminder(deadline: number) {
  const dueAt = Date.now() - 100;
  return {
    jobWake: true,
    scheduledWake: { scheduleId: "morning", dueAt, composedAt: dueAt, deadline },
  };
}

/** The relay reads no output before the reply, and takes a final text above it for one of an earlier run. */
function recordingAnswers() {
  const answers: string[] = [];
  const told = Promise.withResolvers<void>();
  const bus = createLilacBus(
    createInMemoryRawBus({
      onPublish: (type, data) => {
        if (type === lilacEventTypes.EvtRequestReply) answers.push("reply");
        if (type !== lilacEventTypes.EvtAgentOutputResponseText) return;
        answers.push((data as { finalText: string }).finalText);
        told.resolve();
      },
    }),
  );
  return { bus, answers, told: told.promise };
}

type MissedScheduledRun = Parameters<
  NonNullable<Parameters<typeof startBusAgentRunner>[0]["resubmitMissedScheduledRun"]>
>[0];
type MissedInput = Parameters<
  NonNullable<Parameters<typeof startBusAgentRunner>[0]["resubmitMissedInput"]>
>[0];

function fromDiscordMessage(messageId: string, channelId: string, userId = "user") {
  return {
    authenticatedOrigin: {
      platform: "discord",
      userId,
      messageRef: { platform: "discord", channelId, messageId },
    },
  };
}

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
    hasEnded: (requestDeliveryId: string) =>
      Result.ok(terminalized.some((ended) => ended.requestDeliveryId === requestDeliveryId)),
    replaceAcceptedWork: () => Result.ok(undefined),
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

function discordText(messageId: string, body: string) {
  return `${formatSurfaceMetadataLine({ platform: "discord", user_id: "u", message_id: messageId })}\n${body}`;
}

describe("messages that a run has before they join it", () => {
  it("skips them, and ends their delivery with the run", async () => {
    const sessionId = "held-input";
    const requestId = "github:held-input:request";
    const context = discordText("1", "context");
    const inputs = [
      { queue: "prompt", text: `${context}\n\n${discordText("2", "question")}` },
      { queue: "steer", text: context },
      { queue: "followUp", text: `${context}\n\n${discordText("3", "news")}` },
      { queue: "steer", text: discordText("1", "context, edited") },
    ] as const;
    const deliveries = inputs.map(({ queue, text }) =>
      acceptedRunnerDelivery({
        requestDeliveryId: crypto.randomUUID(),
        requestId,
        sessionId,
        queue,
        messages: [{ role: "user", content: text }],
      }),
    );
    const terminalized: TerminalizedDelivery[] = [];
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const prompts: string[] = [];
    await using harness = await startScriptedRunner({
      requestDelivery: recordingDelivery(
        terminalized,
        new Map(deliveries.map((delivery) => [delivery.requestDeliveryId, delivery])),
      ),
      doStream: async ({ prompt }) => {
        prompts.push(JSON.stringify(prompt.filter(({ role }) => role === "user")));
        firstStarted.resolve(undefined);
        await releaseFirst.promise;
        return level1TextStep("done");
      },
    });
    const send = (index: number) =>
      harness.publish({
        requestDeliveryId: deliveries[index]!.requestDeliveryId,
        requestId,
        sessionId,
        queue: inputs[index]!.queue,
        text: inputs[index]!.text,
      });
    try {
      await send(0);
      await firstStarted.promise;
      await send(1);
      expect(terminalized).toEqual([]);
      await send(2);
      await send(3);
    } finally {
      releaseFirst.resolve(undefined);
    }
    await harness.runner.waitForIdle();

    expect(
      prompts
        .at(-1)!
        .match(/context(, edited)?|question|news/gu)
        ?.toSorted(),
    ).toEqual(["context", "context, edited", "news", "question"]);
    expect(terminalized).toEqual([
      { requestDeliveryId: deliveries[0]!.requestDeliveryId, kind: "completed", code: undefined },
      ...[1, 2, 3].map((index) => ({
        requestDeliveryId: deliveries[index]!.requestDeliveryId,
        kind: "completed",
        code: "active-input-applied",
      })),
    ]);
  });
});

describe("lineage of queued input that a request has already", () => {
  const user = (messageId: string): StoredMessageV1 => ({
    role: "user",
    content: discordText(messageId, "text"),
  });
  const queuedEntry = (messageIds: readonly string[]) => {
    const corePrimaryLineage = buildCoreLineageManifestV2(
      messageIds.map((messageId) => ({
        atoms: [
          {
            kind: "surface" as const,
            requestClient: "discord",
            surfaceId: "discord:c",
            sessionId: "c",
            messageId,
          },
        ],
        canonicalMessages: [user(messageId)],
      })),
    ).unwrap();
    return {
      requestId: "request",
      storedMessages: messageIds.map(user),
      corePrimaryLineage,
    } as unknown as Enqueued;
  };

  it("stays complete when nothing is new, and gives way when a part is left out", () => {
    const repeated = queuedEntry(["1", "2"]);
    const lineage = repeated.corePrimaryLineage;
    const same = mergeQueuedForSameRequest(repeated, [queuedEntry(["1"])], new Set());
    expect(same.storedMessages).toEqual([user("1"), user("2")]);
    expect(same.discarded).toHaveLength(1);
    expect(repeated.corePrimaryLineage).toBe(lineage);

    const partly = queuedEntry(["1", "2"]);
    const merged = mergeQueuedForSameRequest(partly, [queuedEntry(["3", "2"])], new Set());
    expect(merged.storedMessages).toEqual([user("1"), user("2"), user("3")]);
    expect(partly.corePrimaryLineage?.state).toBe("fresh-only");
  });
});

describe("the messages that a merged prompt covers", () => {
  const entry = (promptMessageIds?: readonly string[]) =>
    ({ requestId: "request", storedMessages: [], promptMessageIds }) as unknown as Enqueued;

  it.each([
    { name: "are those of all parts", next: ["101", "99"], expected: ["99", "100", "101"] },
    {
      name: "are those of the first when the next does not tell",
      next: undefined,
      expected: ["100", "101"],
    },
  ])("$name", ({ next, expected }) => {
    const first = entry(["100", "101"]);
    mergeQueuedForSameRequest(first, [entry(next)], new Set());
    expect(first.promptMessageIds).toEqual(expected);
  });
});

it("counts no message as read that still waits for the model", () => {
  const [read, queued, unread] = ["1", "2", "3"].map((id) => ({
    storedMessages: [{ role: "user" as const, content: discordText(id, "said") }],
  })) as unknown as Enqueued[];
  const all = [read!, queued!, unread!].flatMap(({ storedMessages }) => storedMessages);
  expect(
    readDiscordMessageIds({
      heldDiscordInput: discordInputKeys(all),
      queuedControlEntries: new Map([["input", queued!]]),
      unreadControls: [unread!],
    }),
  ).toEqual(["1"]);
});

describe("input that comes before the prompt of its request", () => {
  const entry = (requestClient: string, queue: string, text: string) =>
    ({
      requestId: "request",
      requestClient,
      queue,
      storedMessages: [{ role: "user", content: text }],
      currentTurnUserId: `user of ${text}`,
    }) as unknown as Enqueued;

  it.each([
    { client: "native", order: ["prompt", "first steer", "second steer"] },
    { client: "discord", order: ["first steer", "prompt", "second steer"] },
  ])("is merged in the order of a $client turn", ({ client, order }) => {
    const first = entry(client, "steer", "first steer");
    const queue = [entry(client, "prompt", "prompt"), entry(client, "steer", "second steer")];

    const { storedMessages } = mergeQueuedForSameRequest(first, queue, new Set());

    expect(storedMessages.map(({ content }) => content)).toEqual([...order]);
    expect(first.currentTurnUserId).toBe("user of second steer");
  });
});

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
  it("honors a live stop while a recovered request is still loading its files", async () => {
    const blobs = gatedBlobStore();
    let calls = 0;
    await using harness = await startScriptedRunner({
      blobStore: blobs.store,
      startPaused: true,
      doStream: async () => {
        calls++;
        return level1TextStep("unexpected");
      },
    });
    const request = { sessionId: "loading", requestId: "github:loading:first" };
    const accepted = acceptedRunnerDelivery({
      ...request,
      requestDeliveryId: crypto.randomUUID(),
      queue: "prompt",
      messages: [await uploadedBlobMessage("recovered work")],
    });
    const lifecycle = await harness.observe(request.requestId);
    (await harness.runner.resumeAcceptedDelivery(accepted)).unwrap();
    harness.runner.activate();
    try {
      await blobs.opened.promise;
      await harness.publish({
        ...request,
        queue: "interrupt",
        raw: { cancel: true, requiresActive: true },
        text: "",
      });
    } finally {
      blobs.gate.resolve(undefined);
    }
    await expect(lifecycle.terminal).resolves.toBe("cancelled");
    await harness.runner.waitForIdle();
    expect(calls).toBe(0);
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
  it.each(["pending events", "active await"] as const)(
    "resumes without repeating work when the job store cannot read %s within the retry budget",
    async (lookup) => {
      const delivery = acceptedRunnerDelivery({
        requestDeliveryId: "job-delivery",
        requestId: "github:job:unread",
        sessionId: "job",
        queue: "prompt",
        messages: [{ role: "user", content: "run" }],
      });
      const terminalized: TerminalizedDelivery[] = [];
      const prompts: string[] = [];
      let checkpoint: AgentRunRecoveryHead | undefined;
      let now = 0;
      let started = 0;
      let settled = 0;
      let recovered = false;
      const builtinExecute = () => {
        started++;
        return "started-once";
      };
      await using harness = await startScriptedRunner({
        startPaused: true,
        requestDelivery: recordingDelivery(terminalized),
        agentRunJournal: {
          openRun: (owner) => Result.ok({ ...owner, runId: owner.requestDeliveryId, sequence: 1 }),
          writeCheckpoint: (previous, data) => {
            const handle = { ...previous, sequence: previous.sequence + 1 };
            checkpoint = {
              handle,
              state: "active",
              checkpoint: data,
              createdAt: Date.now(),
              updatedAt: Date.now(),
            };
            return Result.ok(handle);
          },
          markTerminal: (handle) => Result.ok({ ...handle, sequence: handle.sequence + 1 }),
          resetRun: () => Result.ok(undefined),
          removeReconciled: () => Result.ok(undefined),
        },
        retryClock: {
          now: () => now,
          sleep: async (ms) => {
            now += ms;
          },
        },
        jobs: idleJobs({
          hasActiveAwait: () => (recovered ? false : null),
          hasPendingEvents: (_session: string, reader: { read: ReadonlySet<string> }) =>
            recovered ? !reader.read.has("awaited") : started > 0 && lookup === "pending events",
          pendingEvents: async () =>
            recovered ? [{ job: { jobId: "awaited", status: "exited", exitCode: 0 } }] : null,
          onRunSettled: async () => {
            settled++;
          },
        }),
        pluginManager: corePrimaryTestPluginManager(
          undefined,
          level1TestToolset({ builtinExecute }),
        ),
        doStream: async ({ prompt }) => {
          const text = JSON.stringify(prompt);
          prompts.push(text);
          if (!text.includes("started-once"))
            return level1ToolCallStep([{ toolCallId: "launch", toolName: "builtin", input: "{}" }]);
          return level1TextStep("done");
        },
      });
      const { runner } = harness;
      const lifecycle = await harness.observe(delivery.requestId);
      (await runner.resumeAcceptedDelivery(delivery)).unwrap();
      runner.activate();
      await runner.waitForIdle();
      expect(now).toBe(15_000);
      expect(settled).toBe(0);
      expect(terminalized).toEqual([]);
      expect(lifecycle.states).not.toContain("failed");
      expect(
        runner.unheldDeliveries([{ requestDeliveryId: "job-delivery", sessionId: "job" }]),
      ).toEqual(["job-delivery"]);
      expect(checkpoint).toBeDefined();
      const calls = prompts.length;
      expect(calls).toBe(lookup === "pending events" ? 1 : 2);
      recovered = true;
      (await runner.resumeAcceptedDelivery(delivery, checkpoint)).unwrap();
      await runner.waitForIdle();
      expect(started).toBe(1);
      expect(prompts).toHaveLength(calls + 1);
      expect(prompts.at(-1)).toContain("awaited");
      expect(terminalized.map(({ kind }) => kind)).toEqual(["completed"]);
      expect(settled).toBe(1);
    },
  );

  it("drains a job that ended while the await lookup was unavailable", async () => {
    let checks = 0;
    let waiting = false;
    let now = 0;
    const prompts: string[] = [];
    await using harness = await startScriptedRunner({
      retryClock: {
        now: () => now,
        sleep: async (ms) => {
          now += ms;
          waiting = true;
        },
      },
      jobs: idleJobs({
        hasActiveAwait: () => (++checks === 1 ? null : false),
        hasPendingEvents: () => waiting,
        pendingEvents: async () => [{ job: { jobId: "awaited", status: "exited", exitCode: 0 } }],
        acknowledgeEvents: () => {
          waiting = false;
          return true;
        },
      }),
      doStream: async ({ prompt }) => {
        prompts.push(JSON.stringify(prompt));
        return level1TextStep("done");
      },
    });
    const requestId = "github:job:recheck";
    const lifecycle = await harness.observe(requestId);
    await harness.publish({ requestId, sessionId: "job", queue: "prompt", text: "run" });
    await expect(lifecycle.terminal).resolves.toBe("resolved");
    expect(checks).toBe(2);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("awaited");
  });

  it.each([
    ["before its first turn", 1],
    ["between two turns", 3],
  ] as const)("reads a message that joins the run %s", async (_, joinsAt) => {
    const waiting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let looks = 0;
    let isPending = true;
    const jobs = idleJobs({
      hasPendingEvents: () => isPending,
      pendingEvents: async () => {
        looks += 1;
        if (looks < joinsAt) return [];
        if (looks === joinsAt) {
          isPending = false;
          waiting.resolve(undefined);
          await release.promise;
          isPending = true;
        }
        return [{ job: { jobId: "job-1", status: "exited", exitCode: 0 } }];
      },
      acknowledgeEvents: (jobIds: readonly string[]) => {
        if (jobIds.length > 0) isPending = false;
      },
    });
    const prompts: string[] = [];
    await using harness = await startScriptedRunner({
      jobs,
      doStream: async ({ prompt }) => {
        prompts.push(JSON.stringify(prompt));
        return level1TextStep("done");
      },
    });
    const requestId = "github:joining:request";
    const lifecycle = await harness.observe(requestId);
    const publish = (queue: "prompt" | "steer", text: string) =>
      harness.publish({ requestId, sessionId: "joining", queue, text });
    try {
      await publish("prompt", "first message");
      await waiting.promise;
      await publish("steer", "joined message");
      release.resolve(undefined);
      await expect(lifecycle.terminal).resolves.toBe("resolved");
      await harness.runner.waitForIdle();
      expect(prompts.at(-1)).toContain("first message");
      expect(prompts.at(-1)).toContain("joined message");
      expect(prompts.at(-1)).toContain("job-1");
    } finally {
      release.resolve(undefined);
    }
  });

  it("does not start the model when run setup outlives the drain deadline", async () => {
    const setupEntered = Promise.withResolvers<void>();
    const releaseSetup = Promise.withResolvers<void>();
    let modelCalls = 0;
    let pendingJobEvents = true;
    const jobs = idleJobs({
      hasPendingEvents: () => pendingJobEvents,
      pendingEvents: async () => {
        pendingJobEvents = false;
        setupEntered.resolve(undefined);
        await releaseSetup.promise;
        return [];
      },
    });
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
  it("keeps recovered work whose messages cannot load any more during the drain", async () => {
    const opened = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const blobStore = new Proxy(TEST_BLOB_STORE, {
      get(target, property, receiver) {
        const value: unknown = Reflect.get(target, property, receiver);
        if (property !== "open") return typeof value === "function" ? value.bind(target) : value;
        return async () => {
          opened.resolve(undefined);
          await gate.promise;
          return Result.err(new BlobStoreClosed({ message: "closed" }));
        };
      },
    });
    const terminalized: TerminalizedDelivery[] = [];
    await using harness = await startScriptedRunner({
      blobStore,
      startPaused: true,
      requestDelivery: recordingDelivery(terminalized),
    });
    const { runner } = harness;
    const sessionId = "closed-storage-drain";
    const accepted = acceptedRunnerDelivery({
      requestDeliveryId: crypto.randomUUID(),
      requestId: "github:closed-storage-drain:a",
      sessionId,
      queue: "prompt",
      messages: [await uploadedBlobMessage("recovered work")],
    });
    try {
      (await runner.resumeAcceptedDelivery(accepted)).unwrap();
      runner.activate();
      await opened.promise;
      await runner.beginDrain({ deadlineMs: 20 });
      gate.resolve(undefined);
      await runner.waitForIdle();
      expect(terminalized).toEqual([]);
      expect(runner.isSessionBusy(sessionId)).toBe(true);
    } finally {
      gate.resolve(undefined);
    }
  });
  it("leaves a run for the next start that hears of the stop only after it", async () => {
    const asked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let abortSignal: AbortSignal | undefined;
    const builtinExecute = async (...[, options]: readonly unknown[]) => {
      ({ abortSignal } = options as { abortSignal: AbortSignal });
      asked.resolve(undefined);
      await release.promise;
      return "late result";
    };
    await using harness = await startScriptedRunner({
      pluginManager: corePrimaryTestPluginManager(undefined, level1TestToolset({ builtinExecute })),
      doStream: async () =>
        level1ToolCallStep([{ toolCallId: "call-1", toolName: "builtin", input: "{}" }]),
    });
    const { runner } = harness;
    const requestId = "github:late-end:request";
    const lifecycle = await harness.observe(requestId);
    try {
      await harness.publish({ requestId, sessionId: "late-end", text: "request" });
      await asked.promise;
      await runner.beginDrain({ deadlineMs: 20 });
      expect(abortSignal?.reason).toBeInstanceOf(RunSuspended);
      const running = runner.waitForIdle();
      await runner.stop({ deadlineAtMs: Date.now() });
      release.resolve(undefined);
      await running;
      expect(lifecycle.states).not.toContain("failed");
      expect(lifecycle.states).not.toContain("resolved");
    } finally {
      release.resolve(undefined);
    }
  });
  it("breaks its runs off when it stops without a drain", async () => {
    const asked = Promise.withResolvers<AbortSignal | undefined>();
    const terminalized: TerminalizedDelivery[] = [];
    await using harness = await startScriptedRunner({
      startPaused: true,
      requestDelivery: recordingDelivery(terminalized),
      doStream: async ({ abortSignal }) => {
        asked.resolve(abortSignal);
        await untilAborted(abortSignal);
        throw abortSignal?.reason;
      },
    });
    const { runner } = harness;
    const [running, waiting] = ["first", "second"].map((name) =>
      acceptedRunnerDelivery({
        requestDeliveryId: crypto.randomUUID(),
        requestId: `github:undrained:${name}`,
        sessionId: "undrained",
        queue: "prompt",
        messages: [{ role: "user", content: name }],
      }),
    );
    const lifecycle = await harness.observe(running!.requestId);
    const next = await harness.observe(waiting!.requestId);
    (await runner.resumeAcceptedDelivery(running!)).unwrap();
    (await runner.resumeAcceptedDelivery(waiting!)).unwrap();
    runner.activate();
    const abortSignal = await asked.promise;
    const idle = runner.waitForIdle();
    await runner.stop({ deadlineAtMs: Date.now() });
    expect(abortSignal?.reason).toBeInstanceOf(RunSuspended);
    await idle;
    expect(terminalized).toEqual([]);
    expect(lifecycle.states).toEqual(["running"]);
    expect(next.states).not.toContain("running");
  });
  it("ends nothing of a run that finishes after the runner has stopped", async () => {
    const answered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const base = createLilacBus(createInMemoryRawBus());
    const bus: typeof base = {
      ...base,
      publish: async (type, ...rest) => {
        if (type === lilacEventTypes.EvtAgentOutputResponseText) {
          answered.resolve();
          await release.promise;
        }
        return base.publish(type, ...rest);
      },
    };
    const terminalized: TerminalizedDelivery[] = [];
    const panics: Panic[] = [];
    const useClosedStore = (): never => {
      throw new Panic({
        message: "generator body threw",
        cause: new RangeError("Cannot use a closed database"),
      });
    };
    await using harness = await startScriptedRunner({
      bus,
      startPaused: true,
      requestDelivery: recordingDelivery(terminalized),
      jobs: idleJobs({ onRunSettled: useClosedStore }),
      onRequestSettled: useClosedStore,
      reportFatalPanic: (panic) => panics.push(panic),
      doStream: async () => level1TextStep("late answer"),
    });
    const { runner } = harness;
    const delivery = acceptedRunnerDelivery({
      requestDeliveryId: crypto.randomUUID(),
      requestId: "github:late-answer:request",
      sessionId: "late-answer",
      queue: "prompt",
      messages: [{ role: "user", content: "request" }],
    });
    try {
      (await runner.resumeAcceptedDelivery(delivery)).unwrap();
      runner.activate();
      await answered.promise;
      const idle = runner.waitForIdle();
      await runner.beginDrain({ deadlineMs: 1 });
      await runner.stop({ deadlineAtMs: Date.now() });
      release.resolve();
      await idle;
      expect(panics).toEqual([]);
      expect(terminalized).toEqual([]);
    } finally {
      release.resolve();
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
  it.each(["discord", "github"] as const)(
    "tells a %s user of a run that fails before it begins its answer",
    async (requestClient) => {
      const { bus, answers, told } = recordingAnswers();
      await using harness = await startScriptedRunner({
        bus,
        workflowLiveParentBridge: {
          registerParent: () => {
            throw new Error("disk I/O error");
          },
        } as unknown as WorkflowLiveParentBridge,
        doStream: async () => level1TextStep("must not run"),
      });
      const requestId = `${requestClient}:unread-parent:1`;
      const lifecycle = await harness.observe(requestId);
      await harness.publish({
        requestId,
        sessionId: "unread-parent",
        requestClient,
        text: "hello",
      });
      await expect(lifecycle.terminal).resolves.toBe("failed");
      await told;
      expect(answers).toEqual(["reply", expect.stringContaining("disk I/O error")]);
    },
  );
  function missingAttachment(): StoredMessageV1 {
    return {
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
    };
  }

  it.each(["prompt", "checkpoint"])(
    "honors a pending cancel when a recovered %s attachment cannot load",
    async (source) => {
      const terminalized: TerminalizedDelivery[] = [];
      const { bus, answers } = recordingAnswers();
      let calls = 0;
      let attempts = 0;
      await using harness = await startScriptedRunner({
        bus,
        startPaused: true,
        requestDelivery: recordingDelivery(terminalized),
        createNativeOutput: () => {
          if (++attempts === 1) throw new Error("output temporarily unavailable");
          return undefined;
        },
        doStream: async () => {
          calls++;
          return level1TextStep("unexpected");
        },
      });
      const request = { requestId: "github:unread:one", sessionId: "unread" };
      const prompt = acceptedRunnerDelivery({
        ...request,
        requestDeliveryId: crypto.randomUUID(),
        queue: "prompt",
        messages: source === "prompt" ? [missingAttachment()] : [{ role: "user", content: "read" }],
      });
      const head: AgentRunRecoveryHead | undefined =
        source === "checkpoint"
          ? {
              handle: { ...request, runId: prompt.requestDeliveryId, sequence: 1 },
              state: "active",
              createdAt: Date.now(),
              updatedAt: Date.now(),
              checkpoint: {
                version: 1,
                messages: [missingAttachment()],
                anthropicThinkingRepaired: true,
                retainedRequestDeliveries: [],
              },
            }
          : undefined;
      const cancel = acceptedRunnerDelivery({
        ...request,
        requestDeliveryId: crypto.randomUUID(),
        queue: "interrupt",
        messages: [],
        raw: { cancel: true, cancelQueued: true },
      });
      const lifecycle = await harness.observe(prompt.requestId);
      (await harness.runner.resumeAcceptedDelivery(prompt, head)).unwrap();
      (await harness.runner.resumeAcceptedDelivery(cancel)).unwrap();
      harness.runner.activate();
      expect(await lifecycle.terminal).toBe("cancelled");
      await harness.runner.waitForIdle();
      expect(attempts).toBe(2);
      expect(calls).toBe(0);
      expect(answers).toEqual(["reply", "Cancelled."]);
      expect(terminalized).toEqual([
        { requestDeliveryId: prompt.requestDeliveryId, kind: "cancelled", code: undefined },
        {
          requestDeliveryId: cancel.requestDeliveryId,
          kind: "completed",
          code: "active-cancel-applied",
        },
      ]);
    },
  );

  it("fails recovered work whose messages cannot load and runs the next request", async () => {
    const terminalized: TerminalizedDelivery[] = [];
    const settled: string[] = [];
    let modelCalls = 0;
    const { bus, answers } = recordingAnswers();
    await using harness = await startScriptedRunner({
      bus,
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
      messages: [missingAttachment()],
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
    expect(answers.slice(0, 2)).toEqual([
      "reply",
      "Error: I could not process your message. Please send it again.",
    ]);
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
    requestClient: "discord" | "github" = "github",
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
        requestId: `${requestClient}:${sessionId}:${input.name}`,
        sessionId,
        requestClient,
        queue: input.queue ?? "prompt",
        messages: [{ role: "user", content: input.text }],
        raw: input.raw,
      });
      accepted.set(delivery.requestDeliveryId, delivery);
      return harness.publish({
        ...delivery.work.data,
        ...delivery,
        sessionId,
        requestClient,
        text: input.text,
      });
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

  it("ends a cancel once when the delivery store fails on a missed input", async () => {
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
      "discord",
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

  async function startNativeStoreRunner(
    readFails: (validation: number) => boolean,
    failure: Error = nativeFailure("sqlite", "database is locked"),
    createNativeOutput?: NonNullable<
      Parameters<typeof startBusAgentRunner>[0]["createNativeOutput"]
    >,
    createdAt?: number,
  ) {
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
      createNativeOutput,
      nativeExecution: {
        validate: () => {
          validations += 1;
          return readFails(validations)
            ? Result.err(failure)
            : Result.ok({ safetyMode: "restricted", createdAt });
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

  it("expires a day-old native follow-up even when delivery was created just now", async () => {
    await using harness = await startNativeStoreRunner(
      () => false,
      undefined,
      undefined,
      Date.now() - 24 * 60 * 60_000,
    );
    (await harness.runner.resumeAcceptedDelivery(harness.delivery)).unwrap();
    harness.runner.activate();
    await harness.runner.waitForIdle();
    expect(harness.modelCalls).toEqual([]);
    expect(harness.terminalized).toEqual([
      {
        requestDeliveryId: harness.delivery.requestDeliveryId,
        kind: "failed",
        code: "interactive-expired",
      },
    ]);
  });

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

  it.each([
    ["the native store", nativeFailure("sqlite", "database is locked"), 1],
    ["the native store", nativeFailure("sqlite", "database is locked"), 2],
    [
      "the transcripts",
      new TranscriptStoreSqliteDriverFailure({
        code: "SQLITE_IOERR",
        operation: "get transcript",
        message: "disk I/O error",
      }),
      1,
    ],
  ])(
    "keeps native work until %s can be read (%p, from read %i on)",
    async (_name, failure, first) => {
      let readable = false;
      await using harness = await startNativeStoreRunner(
        (validation) => !readable && validation >= first,
        failure,
      );
      const lifecycle = await harness.observe(harness.delivery.requestId);
      (await harness.runner.resumeAcceptedDelivery(harness.delivery)).unwrap();
      harness.runner.activate();
      await harness.runner.waitForIdle();
      expect(harness.terminalized).toEqual([]);

      readable = true;
      await expect(lifecycle.terminal).resolves.toBe("resolved");
      await harness.runner.waitForIdle();
      expect(harness.modelCalls).toEqual(["native"]);
      expect(harness.terminalized.map(({ kind }) => kind)).toEqual(["completed"]);
    },
  );

  it.each(["message", "checkpoint"] as const)(
    "keeps a request whose %s the storage cannot give now",
    async (unread) => {
      let failures = 1;
      const blobStore = new Proxy(TEST_BLOB_STORE, {
        get(target, property, receiver) {
          if (property === "open" && failures > 0)
            return async () => {
              failures -= 1;
              return Result.err(
                new BlobAdapterFailure({
                  kind: "unavailable",
                  operation: "open",
                  message: "The storage does not answer",
                }),
              );
            };
          const value: unknown = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const terminalized: TerminalizedDelivery[] = [];
      const prompts: string[] = [];
      await using harness = await startScriptedRunner({
        blobStore,
        startPaused: true,
        requestDelivery: recordingDelivery(terminalized),
        doStream: async ({ prompt }) => {
          prompts.push(JSON.stringify(prompt));
          return level1TextStep("answer");
        },
      });
      const attached = await uploadedBlobMessage("attached note");
      const plain: StoredMessageV1 = { role: "user", content: "question" };
      const delivery = acceptedRunnerDelivery({
        requestDeliveryId: crypto.randomUUID(),
        requestId: "github:unread-blob:request",
        sessionId: "unread-blob",
        queue: "prompt",
        messages: [unread === "message" ? attached : plain],
      });
      const head: AgentRunRecoveryHead = {
        handle: {
          runId: delivery.requestDeliveryId,
          requestId: delivery.requestId,
          sessionId: "unread-blob",
          sequence: 1,
        },
        state: "active",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        checkpoint: {
          version: 1,
          messages: [attached, { role: "assistant", content: "earlier work" }],
          retainedRequestDeliveries: [],
        },
      };
      const lifecycle = await harness.observe(delivery.requestId);
      (
        await harness.runner.resumeAcceptedDelivery(
          delivery,
          unread === "checkpoint" ? head : undefined,
        )
      ).unwrap();
      harness.runner.activate();
      await expect(lifecycle.terminal).resolves.toBe("resolved");
      await harness.runner.waitForIdle();

      expect(failures).toBe(0);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("attached note");
      expect(prompts[0]?.includes("earlier work")).toBe(unread === "checkpoint");
      expect(terminalized.map(({ kind }) => kind)).toEqual(["completed"]);
    },
  );

  it("leaves a run to the next start when a stop ends its wait for the storage", async () => {
    let isRunning = false;
    const refused = Promise.withResolvers<void>();
    const blobStore = new Proxy(TEST_BLOB_STORE, {
      get(target, property, receiver) {
        if (property === "open" && isRunning)
          return async () => {
            refused.resolve();
            return Result.err(
              new BlobAdapterFailure({
                kind: "unavailable",
                operation: "open",
                message: "The storage does not answer",
              }),
            );
          };
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const terminalized: TerminalizedDelivery[] = [];
    await using harness = await startScriptedRunner({
      blobStore,
      startPaused: true,
      requestDelivery: recordingDelivery(terminalized),
      doStream: async () => level1TextStep("must not run"),
      issueControlCapability: () => {
        isRunning = true;
        return { capability: "test-capability", principal: null };
      },
    });
    const delivery = acceptedRunnerDelivery({
      requestDeliveryId: crypto.randomUUID(),
      requestId: "github:stopped-read:request",
      sessionId: "stopped-read",
      queue: "prompt",
      messages: [await uploadedBlobMessage("attached note")],
    });
    const lifecycle = await harness.observe(delivery.requestId);
    (await harness.runner.resumeAcceptedDelivery(delivery)).unwrap();
    harness.runner.activate();
    await refused.promise;
    await harness.runner.beginDrain({ deadlineMs: 1_000 });
    await harness.runner.waitForIdle();

    expect(lifecycle.states).toEqual(["running"]);
    expect(terminalized).toEqual([]);
  });

  it("holds the news of jobs after the stop of a user, not of a workflow", async () => {
    const calls: string[] = [];
    const jobs = idleJobs({
      noteUserInput: () => calls.push("input"),
      holdWakes: () => calls.push("hold"),
    });
    const started = Promise.withResolvers<void>();
    await using harness = await startScriptedRunner({
      jobs,
      doStream: async ({ abortSignal }) => {
        started.resolve();
        await untilAborted(abortSignal);
        throw Object.assign(new Error("cancelled"), { name: "AbortError" });
      },
    });
    const requestId = "req:stopped-session";
    const sessionId = "stopped-session";
    const stop = (requestClient: "unknown" | "github") =>
      harness.publish({
        requestId,
        sessionId,
        text: "",
        queue: "interrupt",
        requestClient,
        raw: { cancel: true },
      });
    const lifecycle = await harness.observe(requestId);
    await harness.publish({ requestId, sessionId, text: "work" });
    await started.promise;
    await stop("unknown");
    await stop("github");
    await lifecycle.terminal;
    expect(calls).toEqual(["input", "hold"]);
  });

  it("ends what a native run had taken when a user stopped it before a restart", async () => {
    const terminalized: TerminalizedDelivery[] = [];
    const removed: string[] = [];
    const rejected: string[] = [];
    const run = { requestId: "native:stopped:input", sessionId: "native:stopped" };
    await using harness = await startScriptedRunner({
      startPaused: true,
      requestDelivery: recordingDelivery(terminalized),
      agentRunJournal: {
        openRun: () => Result.err(new AgentRunJournalConflict({ message: "No run may start" })),
        writeCheckpoint: (handle) => Result.ok(handle),
        markTerminal: (handle) => Result.ok(handle),
        resetRun: () => Result.ok(undefined),
        removeReconciled: (runId) => {
          removed.push(runId);
          return Result.ok(undefined);
        },
      },
      nativeExecution: {
        validate: () => Result.err(nativeFailure("stale", "The user stopped the run")),
        settled: async () => Result.ok(undefined),
        rejected: async (requestDeliveryId) => {
          rejected.push(requestDeliveryId);
          return Result.ok(undefined);
        },
      },
      doStream: async () => level1TextStep("must not run"),
    });
    const messages: StoredMessageV1[] = [{ role: "user", content: "stopped work" }];
    const resumed = await harness.runner.resumeAcceptedDelivery(
      acceptedRunnerDelivery({
        ...run,
        requestDeliveryId: "run",
        requestClient: "native",
        queue: "prompt",
        messages,
      }),
      {
        handle: { ...run, runId: "run", sequence: 1 },
        state: "active",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        checkpoint: {
          version: 1,
          messages,
          retainedRequestDeliveries: [
            {
              requestDeliveryId: "steer",
              outcome: { kind: "completed", code: "active-input-applied" },
            },
          ],
        },
      },
    );
    expect(resumed.isOk()).toBe(true);
    expect(terminalized).toEqual([
      { requestDeliveryId: "run", kind: "cancelled", code: "native-admission-rejected" },
      { requestDeliveryId: "steer", kind: "completed", code: "active-input-applied" },
    ]);
    expect(removed).toEqual(["run"]);
    expect(rejected).toEqual(["run"]);
  });

  it("starts a native run again when its output could not begin", async () => {
    let refusals = 1;
    await using harness = await startNativeStoreRunner(
      () => false,
      undefined,
      () => {
        refusals -= 1;
        if (refusals === 0) throw nativeFailure("sqlite", "disk I/O error");
        return undefined;
      },
    );
    const lifecycle = await harness.observe(harness.delivery.requestId);
    (await harness.runner.resumeAcceptedDelivery(harness.delivery)).unwrap();
    harness.runner.activate();
    await expect(lifecycle.terminal).resolves.toBe("resolved");
    await harness.runner.waitForIdle();

    expect(harness.modelCalls).toEqual(["native"]);
    expect(harness.terminalized.map(({ kind }) => kind)).toEqual(["completed"]);
  });

  it("reports a request as unheld only when no part of the runner knows it", async () => {
    const terminalized: TerminalizedDelivery[] = [];
    const modelStarted = Promise.withResolvers<void>();
    const releaseModel = Promise.withResolvers<void>();
    const cleanupStarted = Promise.withResolvers<void>();
    const releaseCleanup = Promise.withResolvers<void>();
    let cleanups = 0;
    await using harness = await startScriptedRunner({
      startPaused: true,
      requestDelivery: recordingDelivery(terminalized),
      questions: {
        subscribe: () => () => {},
        listDeferred: () => Result.ok([]),
        cancelRequest: async () => {
          cleanups += 1;
          if (cleanups > 1) return;
          cleanupStarted.resolve(undefined);
          await releaseCleanup.promise;
          throw new Error("disk I/O error");
        },
      } as unknown as NonNullable<Parameters<typeof startBusAgentRunner>[0]["questions"]>,
      doStream: async ({ prompt }) => {
        if (!JSON.stringify(prompt).includes("first")) return level1TextStep("second answer");
        modelStarted.resolve(undefined);
        await releaseModel.promise;
        return level1TextStep("first answer");
      },
    });
    const sessionId = "unheld";
    const [first, second] = ["first", "second"].map((name) =>
      acceptedRunnerDelivery({
        requestDeliveryId: name,
        requestId: `github:unheld:${name}`,
        sessionId,
        queue: "prompt",
        messages: [{ role: "user", content: name }],
      }),
    );
    const unheld = (names = ["first", "second"]) =>
      harness.runner.unheldDeliveries(
        names.map((requestDeliveryId) => ({ requestDeliveryId, sessionId })),
      );
    const lifecycle = await harness.observe("github:unheld:second");
    expect(unheld()).toEqual([]);
    for (const delivery of [first!, second!])
      (await harness.runner.resumeAcceptedDelivery(delivery)).unwrap();
    harness.runner.activate();
    await modelStarted.promise;
    expect(unheld(["first", "second", "stranger"])).toEqual(["stranger"]);

    releaseModel.resolve(undefined);
    await cleanupStarted.promise;
    expect(unheld(["first", "second", "stranger"])).toEqual([]);

    releaseCleanup.resolve(undefined);
    await expect(lifecycle.terminal).resolves.toBe("resolved");
    await harness.runner.waitForIdle();
    expect(terminalized).toEqual([
      { requestDeliveryId: "second", kind: "completed", code: undefined },
    ]);
    expect(unheld(["first"])).toEqual(["first"]);

    await harness.runner.beginDrain({ deadlineMs: 1 });
    expect(unheld(["first"])).toEqual([]);
  });

  it("waits for a finalizing native run when another drain starts during its cleanup", async () => {
    const settleEntered = Promise.withResolvers<void>();
    const releaseSettle = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    let settles = 0;
    const jobs = idleJobs({
      onRunSettled: async () => {
        settles += 1;
        if (settles > 1) return;
        settleEntered.resolve(undefined);
        await releaseSettle.promise;
      },
    });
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

  async function startRunnerWithSubscriptionStop(
    stop: () => Promise<never>,
    reportFatalPanic?: Parameters<typeof startBusAgentRunner>[0]["reportFatalPanic"],
  ) {
    const baseBus = createLilacBus(createInMemoryRawBus());
    return startBusAgentRunner({
      bus: {
        ...baseBus,
        subscribeTopic: async (topic, opts, handler, deliveryPolicy) => {
          const started = await baseBus.subscribeTopic(topic, opts, handler, deliveryPolicy);
          return started.map(({ done }) => ({ done, stop }));
        },
      },
      subscriptionId: "stop-subscription",
      reportFatalPanic: reportFatalPanic ?? throwPanic,
      config: scriptedModelConfig(),
      pluginManager: corePrimaryTestPluginManager(),
      createAgent: () => {
        throw new Error("no request is published");
      },
    });
  }

  it("stops within the caller's deadline while the subscription stop hangs", async () => {
    const stopRequested = Promise.withResolvers<void>();
    const runner = await startRunnerWithSubscriptionStop(() => {
      stopRequested.resolve(undefined);
      return new Promise<never>(() => undefined);
    });
    const startedAt = performance.now();
    await runner.stop({ deadlineAtMs: Date.now() + 50 });
    await stopRequested.promise;
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });
  it("reports a subscription stop panic that lands after the deadline", async () => {
    const failStop = Promise.withResolvers<void>();
    const panic = new Panic({ message: "subscription stop invariant failed" });
    const reported = Promise.withResolvers<unknown>();
    const runner = await startRunnerWithSubscriptionStop(
      async () => {
        await failStop.promise;
        throw panic;
      },
      (fatal) => reported.resolve(fatal),
    );
    try {
      await runner.stop({ deadlineAtMs: Date.now() + 20 });
      failStop.resolve(undefined);
      await expect(reported.promise).resolves.toBe(panic);
    } finally {
      failStop.resolve(undefined);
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
  it("hands over a steer whose run ended while it loaded", async () => {
    const controlLoading = Promise.withResolvers<void>();
    const releaseControl = Promise.withResolvers<void>();
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const handedOver = Promise.withResolvers<MissedInput>();
    const releaseHandOver = Promise.withResolvers<void>();
    let modelCalls = 0;
    // Only the running agent's materialization opens resources, so this gates the steer there.
    const resourceAccess = {
      describe: (uri: string) =>
        Result.ok({ uri, detectedMediaType: "image/png", declaredMediaType: "image/png" }),
      open: async () => {
        controlLoading.resolve(undefined);
        await releaseControl.promise;
        return Result.err(new ResourceNotFound({ message: "gone" }));
      },
    } as unknown as Pick<ResourceAccess, "describe" | "open">;
    const accepted = new Map<string, ReturnType<typeof acceptedRunnerDelivery>>();
    await using harness = await startScriptedRunner({
      resourceAccess,
      requestDelivery: recordingDelivery([], accepted),
      resubmitMissedInput: async (input) => {
        handedOver.resolve(input);
        await releaseHandOver.promise;
        return "settled";
      },
      doStream: async () => {
        modelCalls += 1;
        firstStarted.resolve(undefined);
        await releaseFirst.promise;
        return level1TextStep("done");
      },
    });
    const { runner } = harness;
    const sessionId = "ended-target-control";
    const requestId = "discord:ended-target-control:request";
    const requestClient = "discord";
    const publish = (
      queue: "prompt" | "steer",
      messageId: string,
      messages: readonly StoredMessageV1[] = [{ role: "user", content: messageId }],
      targetRequestId = requestId,
    ) => {
      const delivery = acceptedRunnerDelivery({
        requestDeliveryId: crypto.randomUUID(),
        requestId: targetRequestId,
        sessionId,
        requestClient,
        queue,
        messages,
        raw: fromDiscordMessage(messageId, sessionId),
      });
      accepted.set(delivery.requestDeliveryId, delivery);
      return harness.publish({
        ...delivery.work.data,
        ...delivery,
        sessionId,
        requestClient,
        text: messageId,
      });
    };
    try {
      await publish("prompt", "first");
      await firstStarted.promise;
      const steer = publish("steer", "late-steer", [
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
      ]);
      await controlLoading.promise;
      releaseFirst.resolve(undefined);
      await runner.waitForIdle();
      releaseControl.resolve(undefined);
      await steer;
      await expect(handedOver.promise).resolves.toMatchObject({
        endedRequestId: requestId,
        messageRef: { messageId: "late-steer" },
      });
      // The hand-over is part of the session's tracked state, so later work queues behind it.
      expect(runner.trackedSessionCount()).toBe(1);
      expect(runner.isSessionBusy(sessionId)).toBe(true);
      await publish("prompt", "third", undefined, "discord:ended-target-control:third");
      expect(modelCalls).toBe(1);
      releaseHandOver.resolve(undefined);
      await runner.waitForIdle();
      expect(modelCalls).toBe(2);
    } finally {
      releaseFirst.resolve(undefined);
      releaseControl.resolve(undefined);
      releaseHandOver.resolve(undefined);
    }
  });
  it("cancels runs while a message that joins one loads its file", async () => {
    const loading = Promise.withResolvers<void>();
    const releaseFile = Promise.withResolvers<void>();
    const resourceAccess = {
      describe: (uri: string) =>
        Result.ok({ uri, detectedMediaType: "image/png", declaredMediaType: "image/png" }),
      open: async () => {
        loading.resolve(undefined);
        await releaseFile.promise;
        return Result.err(new ResourceNotFound({ message: "gone" }));
      },
    } as unknown as Pick<ResourceAccess, "describe" | "open">;
    const accepted = new Map<string, ReturnType<typeof acceptedRunnerDelivery>>();
    const ended: Parameters<typeof recordingDelivery>[0] = [];
    const names = new Map<string, string>();
    const prompts: string[] = [];
    const bothRun = Promise.withResolvers<void>();
    await using harness = await startScriptedRunner({
      resourceAccess,
      requestDelivery: recordingDelivery(ended, accepted),
      doStream: async ({ prompt, abortSignal }) => {
        prompts.push(JSON.stringify(prompt));
        if (prompts.length === 2) bothRun.resolve();
        await new Promise((_, reject) =>
          abortSignal?.addEventListener("abort", () => reject(abortSignal.reason)),
        );
        return level1TextStep("done");
      },
    });
    const send = (
      sessionId: string,
      text: string,
      queue: "prompt" | "steer" | "interrupt",
      parts: Exclude<StoredMessageV1["content"], string> = [],
    ) => {
      const requestDeliveryId = crypto.randomUUID();
      names.set(requestDeliveryId, text);
      const delivery = acceptedRunnerDelivery({
        requestDeliveryId,
        requestId: `discord:${sessionId}:prompt`,
        sessionId,
        requestClient: "discord",
        queue,
        messages: [{ role: "user", content: [{ type: "text", text }, ...parts] }] as never,
        raw: queue === "interrupt" ? { cancel: true } : fromDiscordMessage(text, sessionId),
      });
      accepted.set(requestDeliveryId, delivery);
      return harness.publish({
        ...delivery.work.data,
        ...delivery,
        sessionId,
        requestClient: "discord",
        text,
      });
    };
    const other = await harness.observe("discord:other:prompt");
    const joined = await harness.observe("discord:joined:prompt");
    try {
      await send("other", "other prompt", "prompt");
      await send("joined", "joined prompt", "prompt");
      await bothRun.promise;
      await send("joined", "with a file", "steer", [
        {
          type: "resource",
          uri: "resource://r1_00000000000000000000000000000001",
          mediaType: "image/png",
          filename: "image.png",
        },
      ]);
      await loading.promise;
      await send("joined", "without a file", "steer");

      await send("other", "cancel other", "interrupt");
      await expect(other.terminal).resolves.toBe("cancelled");
      const waiting = [...names].filter(([, text]) => text.endsWith("a file"));
      expect(
        harness.runner.unheldDeliveries(
          waiting.map(([requestDeliveryId]) => ({ requestDeliveryId, sessionId: "joined" })),
        ),
      ).toEqual([]);
      await send("joined", "cancel joined", "interrupt");
      await expect(joined.terminal).resolves.toBe("cancelled");
      await harness.runner.waitForIdle();
    } finally {
      releaseFile.resolve(undefined);
    }

    expect(prompts).toHaveLength(2);
    const cancelled = { kind: "cancelled", code: "cancelled-while-queued" };
    expect(
      ended
        .map(({ requestDeliveryId, ...outcome }) => [names.get(requestDeliveryId), outcome])
        .filter(([name]) => String(name).endsWith("a file")),
    ).toEqual([
      ["with a file", cancelled],
      ["without a file", cancelled],
    ]);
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
    readonly resubmit?: (input: MissedInput) => Promise<"settled" | "deferred">;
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
    const requestId = "discord:unconsumed-controls:request";
    const lifecycle = await observeRequestLifecycle(baseBus, requestId);
    const requestClient = "discord";
    const resubmitted: MissedInput[] = [];
    const resubmittedRuns: MissedScheduledRun[] = [];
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
      resubmitMissedInput: async (input) => {
        resubmitted.push(input);
        return hooks.resubmit?.(input) ?? "settled";
      },
      resubmitMissedScheduledRun: async (input) => {
        resubmittedRuns.push(input);
        return "settled";
      },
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
      readonly queue: "prompt" | "followUp" | "steer" | "interrupt";
      readonly text: string;
      readonly requestId?: string;
      readonly raw?: object;
    }): Promise<string> => {
      const raw = { ...fromDiscordMessage(input.text, sessionId), ...input.raw };
      const delivery = acceptedRunnerDelivery({
        requestDeliveryId: crypto.randomUUID(),
        requestId: input.requestId ?? requestId,
        sessionId,
        requestClient,
        queue: input.queue,
        messages: [{ role: "user", content: input.text }],
        raw,
      });
      accepted.set(delivery.requestDeliveryId, delivery);
      return publishRunnerRequest({
        bus,
        requestDeliveryId: delivery.requestDeliveryId,
        requestId: input.requestId ?? requestId,
        sessionId,
        requestClient,
        queue: input.queue,
        text: input.text,
        raw,
      });
    };
    const cancel = async (raw?: object, cancelledId = requestId): Promise<void> => {
      const requestDeliveryId = await publishRunnerRequest({
        bus,
        requestId: cancelledId,
        sessionId,
        requestClient,
        queue: "interrupt",
        text: "",
        raw: { cancel: true, ...raw },
      });
      await handledDelivery(requestDeliveryId).promise;
    };

    return {
      bus,
      runner,
      publish,
      handled: (requestDeliveryId: string) => handledDelivery(requestDeliveryId).promise,
      cancel,
      states: lifecycle.states,
      terminalized,
      resubmitted,
      resubmittedRuns,
      prompts,
      firstStarted,
      releaseFirst,
      modelCalls: () => modelCalls,
      close: async () => {
        releaseFirst.resolve(undefined);
        await lifecycle.stop();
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

  it("hands over unconsumed steers and follow-ups in arrival order ahead of queued prompts", async () => {
    const harness = await startUnconsumedControlRunner({});
    try {
      const first = await harness.publish({ queue: "prompt", text: "first request" });
      await harness.firstStarted.promise;
      const steer = await harness.publish({ queue: "steer", text: "early steer" });
      const followUp = await harness.publish({ queue: "followUp", text: "follow-up" });
      const queuedRequestId = "discord:unconsumed-controls:queued";
      const queued = await harness.publish({
        queue: "prompt",
        text: "queued prompt",
        requestId: queuedRequestId,
      });
      const lateSteer = await harness.publish({ queue: "steer", text: "late steer" });
      harness.releaseFirst.resolve(undefined);

      await harness.runner.waitForIdle();

      const missed = [steer, followUp, lateSteer];
      expect(harness.resubmitted).toMatchObject(
        ["early steer", "follow-up", "late steer"].map((messageId, index) => ({
          requestDeliveryId: missed[index],
          endedRequestId: "discord:unconsumed-controls:request",
          openRequestId: queuedRequestId,
          messageRef: { messageId },
        })),
      );
      expect(harness.prompts).toEqual([["queued prompt"]]);
      expect(harness.terminalized).toEqual([
        { requestDeliveryId: first, kind: "failed", code: undefined },
        ...missed.map((requestDeliveryId) => ({
          requestDeliveryId,
          kind: "abandoned",
          code: "target-ended",
        })),
        { requestDeliveryId: queued, kind: "completed", code: undefined },
      ]);
    } finally {
      await harness.close();
    }
  });

  it("skips a scheduled steer that expires in the agent queue", async () => {
    const harness = await startUnconsumedControlRunner({ firstCallSucceeds: true });
    const clock = spyOn(Date, "now");
    try {
      await harness.publish({ queue: "prompt", text: "original question" });
      await harness.firstStarted.promise;
      const deadline = Date.now() + 60_000;
      const id = await harness.publish({
        queue: "steer",
        text: "no longer authorized",
        raw: reminder(deadline),
      });
      await harness.handled(id);
      clock.mockReturnValue(deadline);
      harness.releaseFirst.resolve(undefined);
      await harness.runner.waitForIdle();
      expect(harness.modelCalls()).toBe(1);
      expect(harness.resubmittedRuns).toEqual([]);
      expect(harness.terminalized).toContainEqual({
        requestDeliveryId: id,
        kind: "abandoned",
        code: "schedule-expired",
      });
    } finally {
      clock.mockRestore();
      await harness.close();
    }
  });

  it("hands over an unread scheduled run by its text, not by the message it answers", async () => {
    const harness = await startUnconsumedControlRunner({});
    try {
      await harness.publish({ queue: "prompt", text: "first request" });
      await harness.firstStarted.promise;
      const scheduled = await harness.publish({
        queue: "steer",
        text: "Scheduled run",
        raw: {
          ...fromDiscordMessage("origin", "channel"),
          jobWake: true,
          participantUserIds: ["user"],
        },
      });
      harness.releaseFirst.resolve(undefined);
      await harness.runner.waitForIdle();

      expect(harness.resubmitted).toEqual([]);
      expect(harness.resubmittedRuns).toMatchObject([
        {
          requestDeliveryId: scheduled,
          endedRequestId: "discord:unconsumed-controls:request",
          origins: [{ messageId: "origin", userId: "user" }],
          promptText: "Scheduled run",
        },
      ]);
      expect(harness.prompts).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  it("hands over a message that was buffered for a request that has ended", async () => {
    const harness = await startUnconsumedControlRunner({ firstCallSucceeds: true });
    try {
      await harness.publish({ queue: "prompt", text: "first request" });
      await harness.firstStarted.promise;
      const buffered = await harness.publish({
        queue: "prompt",
        text: "buffered",
        requestId: "queued:discord:unconsumed-controls:request",
        raw: { bufferedForActiveRequestId: "discord:unconsumed-controls:request" },
      });
      harness.releaseFirst.resolve(undefined);
      await harness.runner.waitForIdle();

      expect(harness.modelCalls()).toBe(1);
      expect(harness.resubmitted).toMatchObject([
        {
          requestDeliveryId: buffered,
          endedRequestId: "discord:unconsumed-controls:request",
          messageRef: { messageId: "buffered" },
        },
      ]);
    } finally {
      await harness.close();
    }
  });

  it("ends the request of a buffered message that the user cancels", async () => {
    const harness = await startUnconsumedControlRunner({ firstCallSucceeds: true });
    const bufferedId = "queued:discord:unconsumed-controls:request";
    const buffered = await observeRequestLifecycle(harness.bus, bufferedId);
    try {
      await harness.publish({ queue: "prompt", text: "first request" });
      await harness.firstStarted.promise;
      await harness.publish({
        queue: "prompt",
        text: "buffered",
        requestId: bufferedId,
        raw: { bufferedForActiveRequestId: "discord:unconsumed-controls:request" },
      });
      await harness.cancel({ cancelQueued: true, messageId: "buffered" }, bufferedId);
      harness.releaseFirst.resolve(undefined);
      await harness.runner.waitForIdle();

      expect(buffered.states).toEqual(["queued", "cancelled"]);
      expect(harness.resubmitted).toEqual([]);
    } finally {
      await buffered.stop();
      await harness.close();
    }
  });

  it.each([
    ["the one that waits", "m2", ["m3"]],
    ["one that no longer waits", "earlier", ["m2", "m3"]],
  ])("cancels only %s of the messages that wait behind a run", async (_, messageId, kept) => {
    const harness = await startUnconsumedControlRunner({ firstCallSucceeds: true });
    const bufferedId = "queued:discord:unconsumed-controls:request";
    try {
      await harness.publish({ queue: "prompt", text: "first request" });
      await harness.firstStarted.promise;
      for (const text of ["m2", "m3"])
        await harness.publish({
          queue: "prompt",
          text,
          requestId: bufferedId,
          raw: { bufferedForActiveRequestId: "discord:unconsumed-controls:request" },
        });
      await harness.cancel({ cancelQueued: true, messageId }, bufferedId);
      harness.releaseFirst.resolve(undefined);
      await harness.runner.waitForIdle();

      expect(harness.resubmitted.map(({ messageRef }) => messageRef?.messageId)).toEqual(kept);
    } finally {
      await harness.close();
    }
  });

  it("does not hand over a message that a queued prompt contains", async () => {
    const harness = await startUnconsumedControlRunner({});
    try {
      await harness.publish({ queue: "prompt", text: "first request" });
      await harness.firstStarted.promise;
      const steer = await harness.publish({ queue: "steer", text: "steer" });
      await harness.publish({
        queue: "prompt",
        text: `${formatSurfaceMetadataLine({ platform: "discord", message_id: "steer" })}\nsteer`,
        requestId: "discord:unconsumed-controls:queued",
      });
      harness.releaseFirst.resolve(undefined);
      await harness.runner.waitForIdle();

      expect(harness.resubmitted).toEqual([]);
      expect(harness.terminalized).toContainEqual({
        requestDeliveryId: steer,
        kind: "abandoned",
        code: "target-ended",
      });
    } finally {
      await harness.close();
    }
  });

  it.each([
    ["first request", "cancelled"],
    ["queued input", "completed"],
  ])(
    "applies a live cancel at %s with a queued follow-up sharing the request ID",
    async (messageId, kind) => {
      const harness = await startUnconsumedControlRunner({ firstCallSucceeds: true });
      try {
        const first = await harness.publish({ queue: "prompt", text: "first request" });
        await harness.firstStarted.promise;
        const followUp = acceptedRunnerDelivery({
          requestDeliveryId: crypto.randomUUID(),
          requestId: "discord:unconsumed-controls:request",
          sessionId: "unconsumed-controls",
          requestClient: "discord",
          queue: "followUp",
          messages: [{ role: "user", content: "queued input" }],
          raw: fromDiscordMessage("queued input", "unconsumed-controls"),
        });
        (await harness.runner.resumeAcceptedDelivery(followUp)).unwrap();
        await harness.cancel({ cancelQueued: true, messageId });
        harness.releaseFirst.resolve(undefined);
        await harness.runner.waitForIdle();
        expect(harness.terminalized).toContainEqual({
          requestDeliveryId: first,
          kind,
          code: undefined,
        });
        expect(harness.terminalized).toContainEqual({
          requestDeliveryId: followUp.requestDeliveryId,
          kind: "cancelled",
          code: "cancelled-while-queued",
        });
        expect(harness.resubmitted).toEqual([]);
      } finally {
        await harness.close();
      }
    },
  );

  it("stops an active run when maintenance recovers an unheld cancel", async () => {
    const harness = await startUnconsumedControlRunner({ firstCallSucceeds: true });
    try {
      const first = await harness.publish({ queue: "prompt", text: "first request" });
      await harness.firstStarted.promise;
      const cancel = acceptedRunnerDelivery({
        requestDeliveryId: crypto.randomUUID(),
        requestId: "discord:unconsumed-controls:request",
        sessionId: "unconsumed-controls",
        requestClient: "discord",
        queue: "interrupt",
        messages: [],
        raw: { cancel: true, cancelQueued: true },
      });
      (await harness.runner.resumeAcceptedDelivery(cancel)).unwrap();
      harness.releaseFirst.resolve(undefined);
      await harness.runner.waitForIdle();
      expect(harness.terminalized).toEqual([
        { requestDeliveryId: first, kind: "cancelled", code: undefined },
        {
          requestDeliveryId: cancel.requestDeliveryId,
          kind: "completed",
          code: "active-cancel-applied",
        },
      ]);
    } finally {
      await harness.close();
    }
  });

  it("hands over a message that comes after the cancel of its request", async () => {
    const harness = await startUnconsumedControlRunner({});
    try {
      await harness.publish({ queue: "prompt", text: "first request" });
      await harness.firstStarted.promise;
      await harness.publish({
        queue: "interrupt",
        text: "cancel",
        raw: { cancel: true, cancelQueued: true },
      });
      const followUp = await harness.publish({ queue: "followUp", text: "another question" });
      harness.releaseFirst.resolve(undefined);
      await harness.runner.waitForIdle();

      expect(harness.resubmitted).toMatchObject([{ requestDeliveryId: followUp }]);
    } finally {
      await harness.close();
    }
  });

  it("hands over a message that a queued prompt only names", async () => {
    const harness = await startUnconsumedControlRunner({});
    try {
      await harness.publish({ queue: "prompt", text: "first request" });
      await harness.firstStarted.promise;
      const steer = await harness.publish({ queue: "steer", text: "steer" });
      await harness.publish({
        queue: "prompt",
        text: "queued prompt",
        requestId: "discord:unconsumed-controls:queued",
        raw: { chainMessageIds: ["steer", "queued prompt"] },
      });
      harness.releaseFirst.resolve(undefined);
      await harness.runner.waitForIdle();

      expect(harness.resubmitted).toMatchObject([{ requestDeliveryId: steer }]);
    } finally {
      await harness.close();
    }
  });

  it("hands over an input that took along a message which the queued prompt lacks", async () => {
    const harness = await startUnconsumedControlRunner({});
    const endedRequestId = "discord:unconsumed-controls:request";
    const openRequestId = "discord:unconsumed-controls:queued";
    try {
      await harness.publish({ queue: "prompt", text: "first request" });
      await harness.firstStarted.promise;
      await harness.publish({
        queue: "prompt",
        text: "early",
        requestId: `queued:${endedRequestId}`,
        raw: { bufferedForActiveRequestId: endedRequestId },
      });
      await harness.publish({ queue: "steer", text: "steer" });
      await harness.publish({
        queue: "prompt",
        text: "other",
        requestId: "discord:unconsumed-controls:other",
      });
      await harness.publish({
        queue: "prompt",
        text: `${formatSurfaceMetadataLine({ platform: "discord", message_id: "steer" })}\nsteer`,
        requestId: openRequestId,
      });
      harness.releaseFirst.resolve(undefined);
      await harness.runner.waitForIdle();

      expect(harness.resubmitted).toMatchObject([
        {
          openRequestId,
          messageRef: { messageId: "steer" },
          absorbedMessageRefs: [{ messageId: "early" }],
        },
      ]);
    } finally {
      await harness.close();
    }
  });

  it.each([
    ["the router stops", async () => "deferred" as const],
    [
      "the router throws",
      async () => {
        throw new Error("no router");
      },
    ],
  ])("leaves a missed input accepted when %s", async (_name, resubmit) => {
    const harness = await startUnconsumedControlRunner({ resubmit });
    try {
      const first = await harness.publish({ queue: "prompt", text: "first request" });
      await harness.firstStarted.promise;
      await harness.publish({ queue: "steer", text: "steer" });
      harness.releaseFirst.resolve(undefined);
      await harness.runner.waitForIdle();

      expect(harness.modelCalls()).toBe(1);
      expect(harness.terminalized).toEqual([
        { requestDeliveryId: first, kind: "failed", code: undefined },
      ]);
    } finally {
      await harness.close();
    }
  });

  it("hands a missed input over later without holding up its session", async () => {
    const handedOver = Promise.withResolvers<void>();
    let routerWorks = false;
    const harness = await startUnconsumedControlRunner({
      resubmit: async () => {
        if (!routerWorks) return "deferred";
        handedOver.resolve(undefined);
        return "settled";
      },
    });
    try {
      await harness.publish({ queue: "prompt", text: "first request" });
      await harness.firstStarted.promise;
      const steer = await harness.publish({ queue: "steer", text: "steer" });
      await harness.publish({
        queue: "prompt",
        text: "next request",
        requestId: "discord:unconsumed-controls:next",
      });
      harness.releaseFirst.resolve(undefined);
      await harness.runner.waitForIdle();
      expect(harness.prompts).toEqual([["next request"]]);
      expect(harness.terminalized.map(({ requestDeliveryId }) => requestDeliveryId)).not.toContain(
        steer,
      );

      routerWorks = true;
      await handedOver.promise;
      await harness.runner.waitForIdle();
      expect(harness.terminalized).toContainEqual({
        requestDeliveryId: steer,
        kind: "abandoned",
        code: "target-ended",
      });
    } finally {
      await harness.close();
    }
  });

  it("cancels an input that is being handed over", async () => {
    const handedOver = Promise.withResolvers<void>();
    const releaseHandOver = Promise.withResolvers<void>();
    let waiting = true;
    const harness = await startUnconsumedControlRunner({
      resubmit: async (input) => {
        handedOver.resolve(undefined);
        await releaseHandOver.promise;
        waiting = input.isWaiting();
        return "settled";
      },
    });
    try {
      const first = await harness.publish({ queue: "prompt", text: "first request" });
      await harness.firstStarted.promise;
      const steer = await harness.publish({ queue: "steer", text: "steer" });
      const followUp = await harness.publish({ queue: "followUp", text: "follow-up" });
      harness.releaseFirst.resolve(undefined);
      await handedOver.promise;
      await harness.cancel();
      releaseHandOver.resolve(undefined);
      await harness.runner.waitForIdle();

      expect(waiting).toBe(false);
      expect(harness.resubmitted).toHaveLength(1);
      expect(harness.states).toEqual(["running", "failed"]);
      expect(harness.terminalized).toEqual([
        { requestDeliveryId: first, kind: "failed", code: undefined },
        { requestDeliveryId: steer, kind: "cancelled", code: "cancelled-while-queued" },
        { requestDeliveryId: followUp, kind: "cancelled", code: "cancelled-while-queued" },
      ]);
    } finally {
      releaseHandOver.resolve(undefined);
      await harness.close();
    }
  });

  it("cancels only the message that the user chose while its input is being handed over", async () => {
    const handedOver = Promise.withResolvers<void>();
    const releaseHandOver = Promise.withResolvers<void>();
    const waiting: boolean[] = [];
    const harness = await startUnconsumedControlRunner({
      resubmit: async (input) => {
        handedOver.resolve(undefined);
        await releaseHandOver.promise;
        waiting.push(input.isWaiting());
        return "settled";
      },
    });
    try {
      const first = await harness.publish({ queue: "prompt", text: "first request" });
      await harness.firstStarted.promise;
      const steer = await harness.publish({ queue: "steer", text: "steer" });
      const followUp = await harness.publish({ queue: "followUp", text: "follow-up" });
      harness.releaseFirst.resolve(undefined);
      await handedOver.promise;
      await harness.cancel(
        { cancelQueued: true, messageId: "steer" },
        "discord:unconsumed-controls:steer",
      );
      releaseHandOver.resolve(undefined);
      await harness.runner.waitForIdle();

      expect(waiting).toEqual([false, true]);
      expect(harness.states).toEqual(["running", "failed"]);
      expect(harness.terminalized).toMatchObject([
        { requestDeliveryId: first, kind: "failed" },
        { requestDeliveryId: steer, kind: "cancelled" },
        { requestDeliveryId: followUp, kind: "abandoned", code: "target-ended" },
      ]);
    } finally {
      releaseHandOver.resolve(undefined);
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

  async function startFinalizingRun(firstCallSucceeds: boolean) {
    const cleanupReached = Promise.withResolvers<void>();
    const releaseCleanup = Promise.withResolvers<void>();
    const harness = await startUnconsumedControlRunner({
      firstCallSucceeds,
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

  describe.each([
    { ending: "completed", firstCallSucceeds: true },
    { ending: "failed", firstCallSucceeds: false },
  ])("while a $ending run finalizes", ({ ending, firstCallSucceeds }) => {
    it("ends a steer that needs its run, without a model call", async () => {
      const { harness, first, releaseCleanup } = await startFinalizingRun(firstCallSucceeds);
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
          { requestDeliveryId: first, kind: ending, code: undefined },
        ]);
      } finally {
        releaseCleanup.resolve(undefined);
        await harness.close();
      }
    });

    it("hands over a steer", async () => {
      const { harness, first, releaseCleanup } = await startFinalizingRun(firstCallSucceeds);
      try {
        const steer = await harness.publish({ queue: "steer", text: "late steer" });
        await harness.handled(steer);
        releaseCleanup.resolve(undefined);

        await harness.runner.waitForIdle();

        expect(harness.modelCalls()).toBe(1);
        expect(harness.resubmitted).toMatchObject([{ requestDeliveryId: steer }]);
        expect(harness.terminalized).toEqual([
          { requestDeliveryId: first, kind: ending, code: undefined },
          { requestDeliveryId: steer, kind: "abandoned", code: "target-ended" },
        ]);
      } finally {
        releaseCleanup.resolve(undefined);
        await harness.close();
      }
    });
  });

  it("cancels missed inputs when a cancel lands during run finalization", async () => {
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

describe("controls that a restart recovers", () => {
  const sessionId = "recovered-controls";
  const requestId = "discord:recovered-controls:request";

  /** Recovers the inputs in order; the first one is the run that the restart interrupted, unless it comes last. */
  async function recover(input: {
    readonly checkpointed: boolean;
    readonly controls: readonly {
      readonly queue: "prompt" | "steer" | "followUp" | "interrupt";
      readonly text?: string;
      readonly requestId?: string;
      readonly raw?: object;
    }[];
    readonly firstRaw?: unknown;
    readonly firstText?: string;
    readonly firstCreatedAt?: number;
    readonly answers?: ReturnType<typeof createTestAnswers>["answers"];
    readonly onSetup?: () => void;
    readonly onPrepare?: () => void;
    readonly onDispatch?: () => void;
    readonly onAttempt?: (attempt: number) => void;
    readonly startupSteer?: boolean;
    readonly cancelReminder?: boolean;
    readonly failFirstRun?: boolean;
    readonly failFirstOutput?: boolean;
    readonly runComesLast?: boolean;
  }) {
    const terminalized: TerminalizedDelivery[] = [];
    const resubmitted: string[] = [];
    const schedules: MissedScheduledRun[] = [];
    const contexts: unknown[] = [];
    const prompts: string[] = [];
    const promptsAtCheckpoints: number[] = [];
    let agentsCreated = 0;
    let outputsOpened = 0;
    const advance = (handle: AgentRunRecoveryHead["handle"]) =>
      Result.ok({ ...handle, sequence: handle.sequence + 1 });
    const live = acceptedRunnerDelivery({
      requestDeliveryId: crypto.randomUUID(),
      requestId,
      sessionId,
      requestClient: "discord",
      queue: "steer",
      messages: [{ role: "user", content: "live steer" }],
      raw: { ...fromDiscordMessage("live", sessionId, "latest"), requiresActive: true },
    });
    const cancel = acceptedRunnerDelivery({
      requestDeliveryId: crypto.randomUUID(),
      requestId,
      sessionId,
      requestClient: "discord",
      queue: "interrupt",
      messages: [],
      raw: { cancel: true, cancelQueued: true, messageId: "message-0" },
    });
    const beforeMerge = Promise.withResolvers<void>();
    const resumeMerge = Promise.withResolvers<void>();
    let joining = input.startupSteer;
    await using harness = await startScriptedRunner({
      startPaused: true,
      answers: input.answers,
      jobs: idleJobs({
        hasPendingEvents: () => Boolean(joining),
        pendingEvents: async () => {
          joining = false;
          beforeMerge.resolve();
          await resumeMerge.promise;
          return [];
        },
      }),
      requestDelivery: recordingDelivery(
        terminalized,
        new Map([
          [live.requestDeliveryId, live],
          [cancel.requestDeliveryId, cancel],
        ]),
      ),
      resubmitMissedScheduledRun: async (run) => {
        schedules.push(run);
        return "settled";
      },
      resubmitMissedInput: async ({ requestDeliveryId }) => {
        resubmitted.push(requestDeliveryId);
        return "settled";
      },
      agentRunJournal: {
        openRun: (owner) => Result.ok({ ...owner, runId: owner.requestDeliveryId, sequence: 1 }),
        writeCheckpoint: (handle) => {
          promptsAtCheckpoints.push(prompts.length);
          return advance(handle);
        },
        markTerminal: advance,
        resetRun: () => Result.ok(undefined),
        removeReconciled: () => Result.ok(undefined),
      },
      createNativeOutput: () => {
        outputsOpened += 1;
        if (input.failFirstOutput && outputsOpened === 1) throw new Error("the store is full");
        return undefined;
      },
      createAgent: (options) => {
        input.onSetup?.();
        agentsCreated += 1;
        if (input.failFirstRun && agentsCreated === 1) throw new Error("the agent did not start");
        const agent = scriptedAgent("recovered-controls", async ({ prompt }) => {
          prompts.push(JSON.stringify(prompt.filter(({ role }) => role === "user")));
          input.onAttempt?.(prompts.length);
          return level1TextStep("done");
        })({
          ...options,
          recoveryCheckpointHandler: async (...checkpoint) => {
            await options.recoveryCheckpointHandler?.(...checkpoint);
            // Lets the background write finish before the agent goes on to the model.
            for (let turn = 0; turn < 5; turn += 1) await new Promise(setImmediate);
          },
        });
        if (input.onDispatch) {
          agent.subscribe((event) => {
            if (event.type === "model_request_sent") input.onDispatch?.();
          });
        }
        const setContext = agent.setContext.bind(agent);
        agent.setContext = (context) => {
          contexts.push(context);
          setContext(context);
        };
        if (input.onPrepare) {
          const install = agent.setDecorateRequestPayload.bind(agent);
          agent.setDecorateRequestPayload = (decorate) =>
            install((messages, context) => {
              input.onPrepare?.();
              return decorate?.(messages, context) ?? [...messages];
            });
        }
        return agent;
      },
    });
    const first = acceptedRunnerDelivery({
      requestDeliveryId: "first",
      requestId,
      sessionId,
      requestClient: "discord",
      queue: "prompt",
      messages: [{ role: "user", content: input.firstText ?? "first request" }],
      raw: input.firstRaw,
    });
    const lifecycle = await harness.observe(requestId);
    const resumeRun = () =>
      harness.runner.resumeAcceptedDelivery(
        input.firstCreatedAt === undefined ? first : { ...first, createdAt: input.firstCreatedAt },
        input.checkpointed
          ? {
              handle: { runId: "first", requestId, sessionId, sequence: 1 },
              state: "active",
              createdAt: Date.now(),
              updatedAt: Date.now(),
              checkpoint: {
                version: 1,
                messages: [{ role: "user", content: input.firstText ?? "first request" }],
                retainedRequestDeliveries: [],
              },
            }
          : undefined,
      );
    if (!input.runComesLast) (await resumeRun()).unwrap();
    for (const [index, control] of input.controls.entries()) {
      (
        await harness.runner.resumeAcceptedDelivery(
          acceptedRunnerDelivery({
            requestDeliveryId: `control-${index}`,
            requestId: control.requestId ?? requestId,
            sessionId,
            requestClient: "discord",
            queue: control.queue,
            messages: control.text ? [{ role: "user", content: control.text }] : [],
            raw: { ...fromDiscordMessage(`message-${index}`, sessionId), ...control.raw },
          }),
        )
      ).unwrap();
    }
    if (input.runComesLast) (await resumeRun()).unwrap();
    harness.runner.activate();
    if (input.startupSteer) {
      await beforeMerge.promise;
      try {
        await harness.publish({
          requestDeliveryId: live.requestDeliveryId,
          requestId,
          sessionId,
          requestClient: "discord",
          queue: "steer",
          text: "live steer",
          raw: live.work.data.raw,
        });
        if (input.cancelReminder)
          await harness.publish({
            requestDeliveryId: cancel.requestDeliveryId,
            requestId,
            sessionId,
            requestClient: "discord",
            queue: "interrupt",
            text: "",
            raw: cancel.work.data.raw,
          });
      } finally {
        resumeMerge.resolve();
      }
    }
    if (input.failFirstOutput) await lifecycle.terminal;
    await harness.runner.waitForIdle();
    return {
      prompts,
      resubmitted,
      schedules,
      contexts,
      promptsAtCheckpoints,
      states: lifecycle.states,
      outcomes: Object.fromEntries(
        terminalized.map(({ requestDeliveryId, kind, code }) => [
          requestDeliveryId,
          code ? `${kind} ${code}` : kind,
        ]),
      ),
    };
  }

  it.each([
    { checkpointed: true, name: "with a checkpoint" },
    { checkpointed: false, name: "without a checkpoint" },
  ])("cancels a run $name whose cancel was accepted before the restart", async (test) => {
    const recovered = await recover({
      checkpointed: test.checkpointed,
      controls: [
        { queue: "steer", text: "before the cancel" },
        { queue: "interrupt", raw: { cancel: true, requiresActive: true } },
        { queue: "followUp", text: "after the cancel" },
      ],
    });
    expect(recovered.states).toEqual(["running", "cancelled"]);
    expect(recovered.prompts).toEqual([]);
    expect(recovered.resubmitted).toEqual(["control-2"]);
    expect(recovered.outcomes).toEqual({
      first: "cancelled",
      "control-0": "cancelled cancelled-while-queued",
      "control-1": "completed active-cancel-applied",
      "control-2": "abandoned target-ended",
    });
  });

  it("cancels an input whose request had ended before the restart", async () => {
    const ended = "discord:recovered-controls:ended";
    const recovered = await recover({
      checkpointed: false,
      controls: [
        { queue: "steer", requestId: ended, text: "missed" },
        { queue: "interrupt", requestId: ended, raw: { cancel: true, requiresActive: true } },
        { queue: "steer", requestId: ended, text: "after the cancel" },
      ],
    });
    expect(recovered.resubmitted).toEqual(["control-2"]);
    expect(recovered.outcomes).toEqual({
      first: "completed",
      "control-0": "cancelled cancelled-while-queued",
      "control-1": "completed queued-cancel-applied",
      "control-2": "abandoned target-ended",
    });
  });

  it.each([
    { checkpointed: true, outcome: "completed active-control-projection-recovered" },
    { checkpointed: false, outcome: "completed coalesced-into-active-run" },
  ])(
    "reads a message once that the run had before its steer (checkpoint: $checkpointed)",
    async ({ checkpointed, outcome }) => {
      const recovered = await recover({
        checkpointed,
        firstText: `${discordText("1", "context")}\n\n${discordText("2", "question")}`,
        controls: [
          { queue: "steer", text: discordText("1", "context") },
          { queue: "steer", text: discordText("3", "news") },
        ],
      });
      expect(recovered.prompts).toHaveLength(1);
      expect(recovered.prompts[0]!.split("context")).toHaveLength(2);
      expect(recovered.prompts[0]).toContain("news");
      expect(recovered.outcomes).toEqual({
        first: "completed",
        "control-0": outcome,
        "control-1": outcome,
      });
    },
  );

  it("does not cancel a recovered run that only has the message in its conversation", async () => {
    const recovered = await recover({
      checkpointed: true,
      firstRaw: { chainMessageIds: ["message-1"] },
      controls: [
        {
          queue: "interrupt",
          requestId: "discord:recovered-controls:cancel",
          raw: { cancel: true, cancelQueued: true, messageId: "message-1" },
        },
      ],
    });
    expect(recovered.outcomes).toEqual({
      first: "completed",
      "control-0": "abandoned control-target-absent",
    });
  });

  it("cancels a recovered run that the cancel names by its message", async () => {
    const recovered = await recover({
      checkpointed: true,
      firstRaw: {
        authenticatedOrigin: {
          platform: "discord",
          userId: "user",
          messageRef: {
            platform: "discord",
            channelId: "recovered-controls",
            messageId: "message-1",
          },
        },
      },
      controls: [
        {
          queue: "interrupt",
          requestId: "discord:recovered-controls:cancel",
          raw: { cancel: true, cancelQueued: true, messageId: "message-1" },
        },
      ],
    });
    expect(recovered.prompts).toEqual([]);
    expect(recovered.outcomes).toEqual({
      first: "cancelled",
      "control-0": "completed active-cancel-applied",
    });
  });

  it("hands over a recovered steer and follow-up when their run fails before the model reads them", async () => {
    const recovered = await recover({
      checkpointed: true,
      failFirstRun: true,
      controls: [
        { queue: "steer", text: "recovered steer", raw: { requiresActive: true } },
        { queue: "followUp", text: "recovered follow-up" },
        { queue: "prompt", requestId: "discord:recovered-controls:next", text: "next request" },
      ],
    });
    expect(recovered.states).toEqual(["running", "failed"]);
    expect(recovered.resubmitted).toEqual(["control-0", "control-1"]);
    expect(recovered.prompts).toHaveLength(1);
    expect(recovered.prompts[0]).toContain("next request");
    expect(recovered.outcomes).toEqual({
      first: "failed",
      "control-0": "abandoned target-ended",
      "control-1": "abandoned target-ended",
      "control-2": "completed",
    });
  });

  it.each([true, false])(
    "excludes a cancelled follow-up from recovery (checkpoint %s)",
    async (checkpointed) => {
      const recovered = await recover({
        checkpointed,
        controls: [
          { queue: "followUp", text: "withdrawn input" },
          { queue: "interrupt", raw: { cancel: true, cancelQueued: true, messageId: "message-0" } },
        ],
      });
      expect(recovered.prompts).toHaveLength(1);
      expect(recovered.prompts[0]).not.toContain("withdrawn input");
      expect(recovered.outcomes).toEqual({
        first: "completed",
        "control-0": "cancelled cancelled-while-queued",
        "control-1": "completed queued-cancel-applied",
      });
    },
  );

  it.each([false, true])(
    "checks a scheduled steer after setup without dropping the original input (checkpoint %s)",
    async (checkpointed) => {
      const deadline = Date.now() + 60_000;
      const clock = spyOn(Date, "now");
      const { answers, database } = createTestAnswers();
      try {
        const recovered = await recover({
          checkpointed,
          answers,
          onSetup: () => clock.mockReturnValue(deadline),
          controls: [
            { queue: "steer", text: "stale instruction", raw: reminder(deadline) },
            { queue: "steer", text: "valid instruction", raw: reminder(deadline + 60_000) },
          ],
        });
        expect(recovered.prompts).toHaveLength(1);
        expect(recovered.prompts[0]).toContain("first request");
        expect(recovered.prompts[0]).toContain("valid instruction");
        expect(recovered.prompts[0]).not.toContain("stale instruction");
        expect(recovered.prompts[0]).toContain("expired before it reached the agent");
        expect(recovered.outcomes["control-0"]).toBe("abandoned schedule-expired");
      } finally {
        clock.mockRestore();
        database.close();
      }
    },
  );

  it.each(["onSetup", "onPrepare", "onDispatch"] as const)(
    "does not send a reminder that expires before the first model request (%s)",
    async (stage) => {
      const deadline = Date.now() + 60_000;
      const clock = spyOn(Date, "now");
      const { answers, database } = createTestAnswers();
      try {
        const recovered = await recover({
          checkpointed: false,
          answers,
          firstRaw: reminder(deadline),
          [stage]: () => clock.mockReturnValue(deadline),
          controls: [],
        });
        expect(recovered.prompts).toEqual([]);
        expect(recovered.outcomes.first).toBe("cancelled schedule-expired");
        expect(
          answers
            .pendingDisruptions(sessionId)
            .unwrap()
            .map(({ text }) => text)
            .join(" "),
        ).toContain("expired before it reached the agent");
      } finally {
        clock.mockRestore();
        database.close();
      }
    },
  );

  it.each([false, true])(
    "keeps a reminder before a later user's steer (checkpoint %s)",
    async (checkpointed) => {
      const recovered = await recover({
        checkpointed,
        firstRaw: fromDiscordMessage("request", sessionId),
        controls: [
          { queue: "steer", text: "scheduled first", raw: reminder(Date.now() + 60_000) },
          {
            queue: "steer",
            text: "personal second",
            raw: fromDiscordMessage("message-1", sessionId, "latest-user"),
          },
        ],
      });
      expect(recovered.prompts[0]).toMatch(/scheduled first.*personal second/);
      expect(recovered.contexts.at(-1)).toMatchObject({
        currentTurnUserId: "latest-user",
        currentTurnMessageRef: { messageId: "message-1" },
      });
    },
  );

  it("keeps a later live steer attached when its preceding reminder is cancelled", async () => {
    const recovered = await recover({
      checkpointed: true,
      firstRaw: fromDiscordMessage("request", sessionId),
      controls: [{ queue: "steer", text: "earlier reminder", raw: reminder(Date.now() + 60_000) }],
      startupSteer: true,
      cancelReminder: true,
    });
    expect(recovered.outcomes["control-0"]).toBe("cancelled cancelled-while-queued");
    expect(recovered.resubmitted).toEqual([]);
    expect(recovered.prompts).toHaveLength(1);
    expect(recovered.prompts[0]).not.toContain("earlier reminder");
    expect(recovered.prompts[0]).toContain("live steer");
    expect(recovered.contexts.at(-1)).toMatchObject({ currentTurnUserId: "latest" });
  });

  it("keeps a live steer received during startup after an earlier queued reminder", async () => {
    const recovered = await recover({
      checkpointed: true,
      firstRaw: fromDiscordMessage("request", sessionId),
      controls: [{ queue: "steer", text: "earlier reminder", raw: reminder(Date.now() + 60_000) }],
      startupSteer: true,
    });
    expect(recovered.prompts[0]).toMatch(/earlier reminder.*live steer/);
    expect(recovered.contexts.at(-1)).toMatchObject({
      currentTurnUserId: "latest",
      currentTurnMessageRef: { messageId: "live" },
    });
  });

  it.each([
    { standalone: false, joined: false, checkpointed: false },
    { standalone: true, joined: false, checkpointed: false },
    { standalone: true, joined: true, checkpointed: false },
    { standalone: true, joined: true, checkpointed: true },
  ])(
    "keeps unread reminder deadlines after a 429 (standalone $standalone, joined $joined, checkpoint $checkpointed)",
    async ({ standalone, joined, checkpointed }) => {
      const deadline = Date.now() + 60_000;
      const clock = spyOn(Date, "now");
      try {
        const recovered = await recover({
          checkpointed,
          firstRaw: standalone ? reminder(deadline) : undefined,
          controls: joined
            ? [{ queue: "steer", text: "a user message" }]
            : standalone
              ? []
              : [{ queue: "steer", text: "remind me", raw: reminder(deadline) }],
          onAttempt: (attempt) => {
            if (attempt !== 1) return;
            clock.mockReturnValue(deadline);
            throw new APICallError({
              message: "rate limited",
              url: "https://provider.test",
              requestBodyValues: {},
              statusCode: 429,
              responseHeaders: { "retry-after-ms": "0" },
              isRetryable: true,
            });
          },
        });
        expect(recovered.prompts).toHaveLength(1);
        expect(recovered.promptsAtCheckpoints).toEqual([]);
        if (joined) expect(recovered.prompts[0]).toContain("a user message");
        expect(recovered.resubmitted).toEqual(joined ? ["control-0"] : []);
        expect(recovered.outcomes).toEqual({
          ...(standalone ? { first: "cancelled schedule-expired" } : {}),
          ...(joined ? { "control-0": "abandoned target-ended" } : {}),
        });
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("keeps a joined steer applied after the scheduled turn responds", async () => {
    const recovered = await recover({
      checkpointed: false,
      firstRaw: reminder(Date.now() + 60_000),
      controls: [{ queue: "steer", text: "a user message" }],
    });
    expect(recovered.prompts).toHaveLength(1);
    expect(recovered.prompts[0]).toContain("a user message");
    expect(recovered.resubmitted).toEqual([]);
    expect(recovered.outcomes).toEqual({
      first: "completed",
      "control-0": "completed coalesced-into-active-run",
    });
  });

  it("waits for the first submission before checkpointing a standalone reminder", async () => {
    const recovered = await recover({
      checkpointed: false,
      firstRaw: reminder(Date.now() + 60_000),
      controls: [],
    });
    expect(recovered.prompts).toHaveLength(1);
    expect(recovered.promptsAtCheckpoints.length).toBeGreaterThan(0);
    expect(recovered.promptsAtCheckpoints).not.toContain(0);
  });

  it("expires a reminder with only a preflight checkpoint", async () => {
    const recovered = await recover({
      checkpointed: true,
      firstRaw: reminder(Date.now()),
      controls: [],
    });
    expect(recovered.prompts).toEqual([]);
    expect(recovered.outcomes.first).toBe("cancelled schedule-expired");
  });

  it("leaves unsent input accepted if a reminder expires after merging", async () => {
    const deadline = Date.now() + 60_000;
    const clock = spyOn(Date, "now");
    try {
      const recovered = await recover({
        checkpointed: true,
        onPrepare: () => clock.mockReturnValue(deadline),
        controls: [{ queue: "steer", text: "stale instruction", raw: reminder(deadline) }],
      });
      expect(recovered.prompts).toEqual([]);
      expect(recovered.outcomes).toEqual({});
    } finally {
      clock.mockRestore();
    }
  });

  it("leaves an expired steer accepted while storage refuses its missed notice", async () => {
    const { answers, database } = createTestAnswers();
    try {
      const save = spyOn(answers, "recordDisruption").mockReturnValue(
        Result.err(new AnswerStoreFailed({ code: "SQLITE_FULL", message: "database is full" })),
      );
      const recovered = await recover({
        checkpointed: true,
        answers,
        controls: [{ queue: "steer", text: "stale instruction", raw: reminder(Date.now()) }],
      });
      expect(save).toHaveBeenCalledWith(
        sessionId,
        expect.stringContaining("schedule:morning:"),
        expect.stringContaining("expired before it reached the agent"),
      );
      expect(recovered.prompts).toEqual([]);
      expect(recovered.outcomes["control-0"]).toBeUndefined();
      expect(recovered.schedules).toEqual([]);
    } finally {
      database.close();
    }
  });

  it("hands a valid scheduled steer back with its deadline after the target expires", async () => {
    const raw = reminder(Date.now() + 60_000);
    const recovered = await recover({
      checkpointed: false,
      firstCreatedAt: Date.now() - 86_400_000,
      controls: [{ queue: "steer", text: "still due", raw }],
    });
    expect(recovered.schedules).toMatchObject([
      { scheduledWake: raw.scheduledWake, promptText: "still due" },
    ]);
    expect(recovered.outcomes["control-0"]).toBe("abandoned target-ended");
  });

  it("expires earlier-listed controls with their prompt and runs an independent prompt", async () => {
    const recovered = await recover({
      checkpointed: false,
      firstCreatedAt: Date.now() - 86_400_000,
      runComesLast: true,
      controls: [
        { queue: "steer", text: "old steer" },
        { queue: "interrupt", text: "old interrupt" },
        { queue: "followUp", text: "old follow-up" },
        { queue: "prompt", requestId: "discord:recovered-controls:next", text: "next request" },
      ],
    });
    expect(recovered.prompts).toHaveLength(1);
    expect(recovered.prompts[0]).toContain("next request");
    expect(recovered.resubmitted).toEqual([]);
    expect(recovered.outcomes).toEqual({
      first: "failed interactive-expired",
      "control-0": "abandoned target-expired",
      "control-1": "abandoned target-expired",
      "control-2": "abandoned target-expired",
      "control-3": "completed",
    });
  });

  it("honors a recovered cancel listed before a prompt even at expiry", async () => {
    const recovered = await recover({
      checkpointed: false,
      firstCreatedAt: Date.now() - 86_400_000,
      runComesLast: true,
      controls: [{ queue: "interrupt", raw: { cancel: true, cancelQueued: true } }],
    });
    expect(recovered.prompts).toEqual([]);
    expect(recovered.outcomes).toEqual({
      first: "cancelled",
      "control-0": "completed active-cancel-applied",
    });
  });

  it("goes on with an interrupted run that the store lists after its steer", async () => {
    const recovered = await recover({
      checkpointed: true,
      runComesLast: true,
      controls: [{ queue: "steer", text: "recovered steer" }],
    });
    expect(recovered.prompts).toHaveLength(1);
    expect(recovered.prompts[0]).toMatch(/first request.*recovered steer/u);
    expect(recovered.outcomes).toEqual({
      first: "completed",
      "control-0": "completed active-control-projection-recovered",
    });
  });

  it("reads a recovered steer although the first attempt to resume its run was put off", async () => {
    const recovered = await recover({
      checkpointed: true,
      failFirstOutput: true,
      controls: [{ queue: "steer", text: "recovered steer" }],
    });
    expect(recovered.prompts).toHaveLength(1);
    expect(recovered.prompts[0]).toMatch(/first request.*recovered steer/u);
    expect(recovered.outcomes).toEqual({
      first: "completed",
      "control-0": "completed active-control-projection-recovered",
    });
  });

  it("stops a recovered run although the first attempt to take its cancel was put off", async () => {
    const recovered = await recover({
      checkpointed: true,
      failFirstOutput: true,
      controls: [{ queue: "interrupt", raw: { cancel: true, requiresActive: true } }],
    });
    expect(recovered.prompts).toEqual([]);
    expect(recovered.outcomes).toEqual({
      first: "cancelled",
      "control-0": "completed active-cancel-applied",
    });
  });

  it("does not checkpoint a recovered steer before the model reads it", async () => {
    const recovered = await recover({
      checkpointed: true,
      controls: [{ queue: "steer", text: "recovered steer" }],
    });
    expect(recovered.prompts).toHaveLength(1);
    expect(recovered.prompts[0]).toContain("recovered steer");
    expect(recovered.outcomes).toEqual({
      first: "completed",
      "control-0": "completed active-control-projection-recovered",
    });
    expect(recovered.promptsAtCheckpoints.length).toBeGreaterThan(0);
    expect(recovered.promptsAtCheckpoints).not.toContain(0);
  });

  it("drops a recovered cancel whose target has ended, and runs the next request", async () => {
    const recovered = await recover({
      checkpointed: true,
      controls: [
        {
          queue: "interrupt",
          requestId: "discord:recovered-controls:ended",
          raw: { cancel: true },
        },
        { queue: "prompt", requestId: "discord:recovered-controls:next", text: "next request" },
      ],
    });
    expect(recovered.prompts).toHaveLength(2);
    expect(recovered.outcomes).toEqual({
      first: "completed",
      "control-0": "abandoned control-target-absent",
      "control-1": "completed",
    });
  });
});

describe("input that a run takes before its next model request", () => {
  const sessionId = "taken-input";
  const requestId = "discord:taken-input:request";
  const deliveryIds = { prompt: crypto.randomUUID(), steer: crypto.randomUUID() };
  const nameOf = (id: string) =>
    Object.entries(deliveryIds).find(([, deliveryId]) => deliveryId === id)?.[0] ?? "cancel";

  /** The steer comes during the first model call, and `beforeRequest` runs before each request goes out. */
  async function steerRun(hooks: {
    readonly beforeRequest?: (step: number, cancel: () => Promise<unknown>) => Promise<void>;
    readonly secondCall?: () => Promise<Awaited<ReturnType<typeof level1TextStep>>>;
    readonly joined?: boolean;
  }) {
    const terminalized: TerminalizedDelivery[] = [];
    const resubmitted: string[] = [];
    const prompts: string[] = [];
    const checkpoints: { readonly retained: readonly string[]; readonly messages: string }[] = [];
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const accepted = new Map(
      (["prompt", "steer"] as const).map((queue) => {
        const delivery = acceptedRunnerDelivery({
          requestDeliveryId: deliveryIds[queue],
          requestId,
          sessionId,
          requestClient: "discord",
          queue,
          messages: [{ role: "user", content: `the ${queue}` }],
          raw: fromDiscordMessage(queue, sessionId),
        });
        return [delivery.requestDeliveryId, delivery] as const;
      }),
    );
    const advance = (handle: AgentRunRecoveryHead["handle"]) =>
      Result.ok({ ...handle, sequence: handle.sequence + 1 });
    await using harness = await startScriptedRunner({
      startPaused: hooks.joined === true,
      requestDelivery: recordingDelivery(terminalized, accepted),
      resubmitMissedInput: async ({ requestDeliveryId }) => {
        resubmitted.push(nameOf(requestDeliveryId));
        return "settled";
      },
      agentRunJournal: {
        openRun: (owner) => Result.ok({ ...owner, runId: owner.requestDeliveryId, sequence: 1 }),
        writeCheckpoint: (handle, checkpoint) => {
          checkpoints.push({
            retained: checkpoint.retainedRequestDeliveries.map(({ requestDeliveryId }) =>
              nameOf(requestDeliveryId),
            ),
            messages: JSON.stringify(checkpoint.messages),
          });
          return advance(handle);
        },
        markTerminal: advance,
        resetRun: () => Result.ok(undefined),
        removeReconciled: () => Result.ok(undefined),
      },
      createAgent: (options) =>
        scriptedAgent("taken-input", async ({ prompt }) => {
          prompts.push(JSON.stringify(prompt.filter(({ role }) => role !== "system")));
          if (prompts.length > 1) return hooks.secondCall?.() ?? level1TextStep("second answer");
          firstStarted.resolve();
          await releaseFirst.promise;
          return level1TextStep("first answer");
        })({
          ...options,
          recoveryCheckpointHandler: async (...checkpoint) => {
            await options.recoveryCheckpointHandler?.(...checkpoint);
            // Lets the background write finish before the agent goes on.
            for (let turn = 0; turn < 5; turn += 1) await new Promise(setImmediate);
          },
          beforeStep: async (context) => {
            await options.beforeStep?.(context);
            await hooks.beforeRequest?.(context.step, () =>
              harness.publish({
                requestId,
                sessionId,
                requestClient: "discord",
                queue: "interrupt",
                text: "",
                raw: { cancel: true },
              }),
            );
          },
        }),
    });
    const publish = (name: "prompt" | "steer") =>
      harness.publish({
        requestDeliveryId: deliveryIds[name],
        requestId,
        sessionId,
        requestClient: "discord",
        queue: name,
        text: `the ${name}`,
        raw: fromDiscordMessage(name, sessionId),
      });
    if (hooks.joined) {
      for (const delivery of accepted.values())
        (await harness.runner.resumeAcceptedDelivery(delivery)).unwrap();
      harness.runner.activate();
    } else {
      await publish("prompt");
      await firstStarted.promise;
      await publish("steer");
    }
    releaseFirst.resolve();
    await harness.runner.waitForIdle();
    return {
      prompts,
      checkpoints,
      resubmitted,
      outcomes: Object.fromEntries(
        terminalized.map(({ requestDeliveryId, kind, code }) => [
          nameOf(requestDeliveryId),
          code ? `${kind} ${code}` : kind,
        ]),
      ),
    };
  }

  it("hands over a steer when the run fails before the request", async () => {
    const run = await steerRun({
      beforeRequest: async (step) => {
        if (step === 2) throw new Error("compaction failed");
      },
    });
    expect(run.prompts).toHaveLength(1);
    expect(run.resubmitted).toEqual(["steer"]);
    expect(run.outcomes).toEqual({ prompt: "failed", steer: "abandoned target-ended" });
  });

  it("checkpoints what came before the steer, and the steer only once a model has it", async () => {
    const run = await steerRun({});
    expect(run.outcomes).toEqual({
      prompt: "completed",
      steer: "completed active-input-applied",
    });
    const unread = run.checkpoints.filter(({ messages }) => !messages.includes("the steer"));
    expect(unread.at(-1)?.messages).toContain("first answer");
    expect(unread.flatMap(({ retained }) => retained)).toEqual([]);
    const read = run.checkpoints.slice(unread.length);
    expect(read.length).toBeGreaterThan(0);
    for (const checkpoint of read) {
      expect(checkpoint.messages).toContain("second answer");
      expect(checkpoint.retained).toEqual(["steer"]);
    }
  });

  it("cancels a steer when the run is cancelled before the request", async () => {
    const run = await steerRun({
      beforeRequest: async (step, cancel) => {
        if (step === 2) await cancel();
      },
    });
    expect(run.prompts).toHaveLength(1);
    expect(run.resubmitted).toEqual([]);
    expect(run.outcomes).toMatchObject({
      prompt: "cancelled",
      steer: "cancelled cancelled-while-queued",
    });
  });

  it("applies a steer whose model call fails", async () => {
    const run = await steerRun({
      secondCall: async () => {
        throw new Error("provider rejected the request");
      },
    });
    expect(run.prompts.at(-1)).toContain("the steer");
    expect(run.resubmitted).toEqual([]);
    expect(run.outcomes).toEqual({ prompt: "failed", steer: "completed active-input-applied" });
  });

  it("fails an input that joined the request with it, and does not checkpoint it unread", async () => {
    const run = await steerRun({
      joined: true,
      beforeRequest: async () => {
        throw new Error("compaction failed");
      },
    });
    expect(run.prompts).toEqual([]);
    expect(run.checkpoints).toEqual([]);
    expect(run.outcomes).toEqual({ prompt: "failed", steer: "failed coalesced-into-active-run" });
  });
});

describe("takeRecoveredCancel", () => {
  const entry = (queueEntryId: string, raw?: AgentRunnerRaw): Enqueued => ({
    requestDeliveryId: queueEntryId,
    requestId: "wfr:agent",
    sessionId: "workflow:agent",
    requestClient: "unknown",
    queue: "prompt",
    runPolicy: "normal",
    messages: [],
    storedMessages: [],
    raw,
  });
  const prompt = (id: string, dispatchEpoch: string) =>
    entry(id, { workflow: { runId: "run", operationId: "operation", dispatchEpoch } });
  const cancel = entry("cancel", {
    cancel: true,
    cancelQueued: true,
    workflowDispatchEpoch: "dispatch-epoch-old",
  });

  it("cancels the dispatch that a workflow names, with its input, and keeps a newer one", () => {
    const steer = entry("steer");
    const newer = prompt("newer", "dispatch-epoch-new");
    const newerCancel = entry("newer-cancel", {
      cancel: true,
      cancelQueued: true,
      workflowDispatchEpoch: "dispatch-epoch-new",
    });
    const queue = [steer, newer, newerCancel, cancel];
    const taken = takeRecoveredCancel(prompt("older", "dispatch-epoch-old"), queue, new Set());
    expect(taken).toEqual({ cancel, cancelledInput: [steer] });
    expect(queue).toEqual([newer, newerCancel]);
  });

  it.each([
    ["prompt", "m1", ["m1", "m2"]],
    ["follow-up", "m2", ["m2"]],
    ["earlier message of the prompt", "m0", ["m1", "m2"]],
  ])("ends what a cancel at the %s means", (_, messageId, ended) => {
    const input = (id: string, queue: Enqueued["queue"]): Enqueued => ({
      ...entry(id, fromDiscordMessage(id, "chan")),
      queue,
    });
    const queue = [input("m1", "prompt"), input("m2", "followUp")];
    const control = parseRequestControlFromRaw({ cancel: true, cancelQueued: true, messageId });

    const matched = queue.filter((one) =>
      isEndedBy({ requestId: "wfr:agent", control }, one, queue),
    );
    expect(matched.map(({ requestDeliveryId }) => requestDeliveryId)).toEqual(ended);
  });

  it("leaves a run whose neighbour behind the same request was cancelled", () => {
    const waiting = (id: string): Enqueued =>
      entry(id, { ...fromDiscordMessage(id, "chan"), bufferedForActiveRequestId: "ended" });
    const cancelled = waiting("m2");
    const cancelOne = entry("cancel", { cancel: true, cancelQueued: true, messageId: "m2" });
    const queue = [cancelled, cancelOne];

    expect(takeRecoveredCancel(waiting("m3"), queue, new Set())).toBeNull();
    expect(queue).toEqual([cancelled, cancelOne]);
    expect(takeRecoveredCancel(waiting("m2"), [cancelOne], new Set())).not.toBeNull();
  });

  it("leaves a newer dispatch running", () => {
    const queue = [cancel];
    expect(takeRecoveredCancel(prompt("newer", "dispatch-epoch-new"), queue, new Set())).toBeNull();
    expect(queue).toEqual([cancel]);
  });
});

describe("unconsumedControlDisposition", () => {
  it("returns a primary run's unconsumed controls to the queue", () => {
    expect(unconsumedControlDisposition({ ...ended, workflowRequest: false })).toBe("requeue");
  });

  const ended = { terminalPanic: false, terminalized: true, cancelled: false };

  it("ends unconsumed controls with an expired run unless a cancellation won", () => {
    const expired = { ...ended, expired: true, workflowRequest: false };
    expect(unconsumedControlDisposition(expired)).toBe("expire");
    expect(unconsumedControlDisposition({ ...expired, cancelled: true })).toBe("cancel");
  });

  it("ends a workflow request's unconsumed controls with it", () => {
    expect(unconsumedControlDisposition({ ...ended, workflowRequest: true })).toBe("abandon");
  });

  it("cancels the controls of a cancelled run", () => {
    for (const workflowRequest of [false, true])
      expect(unconsumedControlDisposition({ ...ended, cancelled: true, workflowRequest })).toBe(
        "cancel",
      );
  });

  it("releases controls after a panic, or when a run is left for recovery", () => {
    for (const workflowRequest of [false, true]) {
      expect(unconsumedControlDisposition({ ...ended, terminalPanic: true, workflowRequest })).toBe(
        "release",
      );
      expect(
        unconsumedControlDisposition({
          ...ended,
          terminalized: false,
          cancelled: true,
          workflowRequest,
        }),
      ).toBe("release");
      expect(unconsumedControlDisposition({ ...ended, terminalized: false, workflowRequest })).toBe(
        "release",
      );
    }
  });
});

function queueState(running: boolean, activeRequestId: string | null): SessionQueue {
  return {
    running,
    agent: null,
    queue: [],
    activeRequestId,
    activeRun: null,
    compactedToolCallIds: new Set(),
  };
}

describe("shouldCancelIdleOnlyGlobalRequest", () => {
  it("cancels when another non-heartbeat session is running", () => {
    expect(
      shouldCancelIdleOnlyGlobalRequest({
        runPolicy: "idle_only_global",
        sessionId: "__heartbeat__",
        states: new Map([
          ["discord-session", queueState(true, "req:1")],
          ["__heartbeat__", queueState(false, null)],
        ]),
      }),
    ).toBe(true);
  });

  it("cancels when the heartbeat session is already running", () => {
    expect(
      shouldCancelIdleOnlyGlobalRequest({
        runPolicy: "idle_only_global",
        sessionId: "__heartbeat__",
        states: new Map([["__heartbeat__", queueState(true, "heartbeat:1")]]),
      }),
    ).toBe(true);
  });
});

describe("shouldCancelRunPolicyRequest", () => {
  it("cancels idle_only_session when the session is already running", () => {
    expect(
      shouldCancelRunPolicyRequest({
        runPolicy: "idle_only_session",
        sessionId: "chan",
        states: new Map([["chan", queueState(true, "req:1")]]),
      }),
    ).toBe(true);
  });
});

describe("mergeToSingleUserMessage", () => {
  it("keeps all user text when merging plain-text messages", () => {
    expect(
      mergeToSingleUserMessage([
        { role: "user", content: "B one" },
        { role: "assistant", content: "ignored" },
        { role: "user", content: "C two" },
        { role: "user", content: "D steer" },
      ]),
    ).toEqual({ role: "user", content: "B one\n\nC two\n\nD steer" });
  });

  it("preserves later metadata lines at merged block boundaries", () => {
    const first = '<LILAC_META:v1>{"platform":"discord","message_id":"m1"}</LILAC_META:v1>\nfirst';
    const second =
      '<LILAC_META:v1>{"platform":"discord","message_id":"m2"}</LILAC_META:v1>\nsecond';
    expect(
      mergeToSingleUserMessage([
        { role: "user", content: first },
        { role: "user", content: second },
      ]),
    ).toEqual({ role: "user", content: `${first}\n\n${second}` });
  });

  it("merges multipart and plain-text content in message order", () => {
    const text = { type: "text", text: "with image" } as const;
    const file = {
      type: "file",
      data: new Uint8Array([1, 2, 3]),
      mediaType: "image/png",
    } as const;
    const plain = { type: "text", text: "plain" } as const;
    const separator = { type: "text", text: "\n\n" } as const;
    expect(
      mergeToSingleUserMessage([
        { role: "user", content: [text, file] },
        { role: "user", content: "plain" },
      ]),
    ).toEqual({ role: "user", content: [text, file, separator, plain] });
    expect(
      mergeToSingleUserMessage([
        { role: "user", content: "plain" },
        { role: "user", content: [text, file] },
      ]),
    ).toEqual({ role: "user", content: [plain, separator, text, file] });
  });
});
