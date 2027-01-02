import { describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { Result } from "better-result";

import type { JobOwner, JobRecord } from "@stanley2058/lilac-execution/jobs/job-domain";
import { JobService } from "@stanley2058/lilac-execution/jobs/job-service";
import { JobStoreFailed, SqliteJobStore } from "@stanley2058/lilac-execution/jobs/job-store";
import { lilacEventTypes } from "@stanley2058/lilac-event-bus";
import { RequestDeliveryNotFound } from "@stanley2058/lilac-request-delivery/types";
import { nativeSessionId } from "@stanley2058/lilac-surface-contracts/native/native-protocol";
import { ScheduleService } from "@stanley2058/lilac-workflow/schedules/schedule-service";
import { SqliteScheduleStore } from "@stanley2058/lilac-workflow/schedules/schedule-store";
import { startJobWakes } from "../../../src/runtime/job-wakes";
import { runScheduleCheck } from "../../../src/runtime/schedule-check";
import { createSchedulePort } from "../../../src/runtime/schedule-port";
import { createScheduleTool } from "../../../src/tools/schedule";
import { nativeFailure } from "@stanley2058/lilac-native-store/errors";
import {
  completed,
  createNativeIntegrationFixture,
  nativeFixtureTextResponse,
  nativePrompt,
  turnSettled,
  waitForStore,
} from "./integration-fixture";

type ModelResponse = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>;

const thinkThenSkip = (): ModelResponse => ({
  stream: simulateReadableStream({
    chunks: [
      { type: "reasoning-start", id: "thinking" },
      { type: "reasoning-delta", id: "thinking", delta: "Still out of stock." },
      { type: "reasoning-end", id: "thinking" },
      {
        type: "tool-call",
        toolName: "skip_reply",
        toolCallId: crypto.randomUUID(),
        input: JSON.stringify({ reason: "Still out of stock." }),
      },
      {
        type: "finish",
        finishReason: { unified: "tool-calls", raw: "tool-calls" },
        usage: {
          inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 0, text: 0, reasoning: 0 },
        },
      },
    ],
  }),
});

async function harness(
  reply: (call: number) => string | ModelResponse | Promise<string> = () => "NO_REPLY",
  wakeRetryDelaysMs?: readonly number[],
) {
  const dir = mkdtempSync(path.join(tmpdir(), "lilac-native-jobs-"));
  const jobStore = new SqliteJobStore({ dbPath: path.join(dir, "jobs.db") });
  const jobs = new JobService({
    store: jobStore,
    logDir: path.join(dir, "logs"),
    ...(wakeRetryDelaysMs ? { wakeRetryDelaysMs } : {}),
  });
  const prompts: string[] = [];
  const fixture = await createNativeIntegrationFixture({
    jobs,
    additionalLocalUsers: [
      { userId: "reader", username: "reader", password: "reader-fixture-password" },
    ],
    model: new MockLanguageModelV4({
      modelId: "job-lifecycle-fixture",
      doStream: async ({ prompt }) => {
        prompts.push(JSON.stringify(prompt));
        const response = await reply(prompts.length);
        return typeof response === "string" ? nativeFixtureTextResponse(response) : response;
      },
    }),
  });
  const client = fixture.connect().client;
  const thread = await client.threads.create({ commandId: crypto.randomUUID(), title: "Jobs" });
  const sessionId = nativeSessionId(thread.id);
  const owner: JobOwner = {
    requestId: "request",
    requestDeliveryId: null,
    sessionId,
    platform: "native",
    userId: thread.starterId,
    originMessageId: null,
    runProfile: "primary",
  };
  const startService = async (requestId = owner.requestId, command = "sleep 60") =>
    (
      await jobs.start({
        owner: { ...owner, requestId },
        toolCallId: crypto.randomUUID(),
        mode: "service",
        label: "dev server",
        launch: {
          kind: "process" as const,
          target: { kind: "local" as const },
          spec: {
            args: ["bash", "-c", command],
            cwd: tmpdir(),
            env: process.env,
            inheritEnv: false,
            killTree: false,
          },
          cwd: tmpdir(),
          literalSecrets: [],
          redactedCommand: command,
        },
      })
    ).unwrap();
  const read = (jobId: string) =>
    jobStore.get(jobId).match<JobRecord | null>({ ok: (job) => job, err: () => null });
  const untilStopped = (jobId: string) =>
    new Promise<JobRecord>((resolve) => {
      const check = () => {
        const job = read(jobId);
        if (job && job.status !== "running" && job.status !== "starting") {
          stop();
          resolve(job);
        }
      };
      const stop = jobs.subscribe(check);
      check();
    });
  return {
    fixture,
    client,
    thread,
    jobs,
    jobStore,
    prompts,
    /** What a new Core process does with the jobs of one that crashed. */
    reconcileJobs: () =>
      new JobService({ store: jobStore, logDir: path.join(dir, "logs") }).reconcileAfterRestart(),
    startService,
    read,
    untilStopped,
    close: async () => {
      await jobs.close();
      await fixture.close();
      jobStore.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

type Harness = Awaited<ReturnType<typeof harness>>;

async function submit(h: Harness, text: string) {
  const receipt = await h.client.inputs.submit(nativePrompt(h.thread.id, text));
  await completed(h.fixture.store, receipt.inputId);
  return receipt;
}

const requestOf = (h: Harness, inputId: string) =>
  h.fixture.store.getInput(inputId).unwrap().requestId;
const submitAs = async (h: Harness, text: string) => requestOf(h, (await submit(h, text)).inputId);

const deliver = (h: Harness, wakeId: string) =>
  h.fixture.runtime.deliverJobWake({
    wakeId,
    threadId: h.thread.id,
    userId: h.thread.starterId,
    text: "Background job update:\n- dev server exited with code 1",
  });
const wake = (h: Harness, wakeId = crypto.randomUUID()) => deliver(h, wakeId).unwrap();
const idle = (h: Harness) =>
  waitForStore(h.fixture.store, () =>
    h.fixture.store
      .getThreadRecord(h.thread.id)
      .match({ ok: (thread) => thread.activeRunId === undefined, err: () => false }),
  );

async function latestTurn(h: Harness) {
  const synced = await h.client.threads.sync({ threadId: h.thread.id });
  return synced.kind === "window"
    ? synced.slots.findLast((slot) => slot.kind === "ready")
    : undefined;
}
const latestTurnId = async (h: Harness) => (await latestTurn(h))?.turnId;

describe("native thread actions stop jobs without telling the agent", () => {
  test("settling the thread", async () => {
    const h = await harness();
    try {
      const job = await h.startService();
      await h.client.sidebar.move({ threadId: h.thread.id, section: "settled" });
      const stopped = await h.untilStopped(job.jobId);
      expect(stopped.stopReason).toBe("thread_settled");
      expect(stopped.delivery).toBe("suppressed");
      expect(h.prompts).toEqual([]);
    } finally {
      await h.close();
    }
  });

  test("a reader settling their own sidebar leaves the jobs running", async () => {
    const h = await harness();
    try {
      const job = await h.startService();
      await h.client.participants.set({ threadId: h.thread.id, userId: "reader", role: "read" });
      const reader = h.fixture.connect(
        await h.fixture.loginAs("reader", "reader-fixture-password"),
      ).client;
      const stopSession = spyOn(h.jobs, "stopSession");
      await reader.sidebar.move({ threadId: h.thread.id, section: "settled" });
      expect(stopSession).not.toHaveBeenCalled();
      expect(h.read(job.jobId)?.status).toBe("running");
    } finally {
      await h.close();
    }
  });

  test("archiving the thread", async () => {
    const h = await harness();
    try {
      const job = await h.startService();
      await h.client.threads.update({
        threadId: h.thread.id,
        archived: true,
        expectedRevision: h.fixture.store
          .getThreadRecord(h.thread.id)
          .match({ ok: (thread) => thread.revision, err: () => 0 }),
      });
      const stopped = await h.untilStopped(job.jobId);
      expect(stopped.stopReason).toBe("thread_archived");
      expect(stopped.delivery).toBe("suppressed");
    } finally {
      await h.close();
    }
  });

  test("deleting the thread", async () => {
    const h = await harness();
    try {
      const job = await h.startService();
      await h.client.threads.delete({
        threadId: h.thread.id,
        commandId: crypto.randomUUID(),
        historyGeneration: 0,
      });
      expect(h.read(job.jobId)?.stopReason).toBe("thread_deleted");
    } finally {
      await h.close();
    }
  });
});

describe("deleting", () => {
  test("the maintenance stops the jobs of a deletion that failed halfway", async () => {
    const h = await harness();
    try {
      const job = await h.startService();
      const { store, runtime } = h.fixture;
      using _runner = spyOn(h.fixture.runner, "cancelNativeSession").mockResolvedValueOnce(
        Result.err(new Error("the run does not end")),
      );
      const deletion = () =>
        runtime.execution.deleteThread("owner", {
          threadId: h.thread.id,
          commandId: crypto.randomUUID(),
        });
      expect((await deletion()).isErr()).toBe(true);
      expect(h.read(job.jobId)?.status).toBe("running");

      using _suppress = spyOn(h.jobStore, "suppressPendingForSession").mockReturnValueOnce(
        Result.err(new JobStoreFailed({ code: "SQLITE_FULL", message: "disk full" })),
      );
      await runtime.maintain();
      expect(store.getThreadRecord(h.thread.id).unwrap().mutationPending).toBe(true);

      (await runtime.maintain()).unwrap();
      expect(store.getThreadRecord(h.thread.id).unwrap().mutationPending).toBe(false);
      expect(h.read(job.jobId)).toMatchObject({
        stopReason: "thread_deleted",
        delivery: "suppressed",
      });
    } finally {
      await h.close();
    }
  });
});

test("a deletion that cannot finish leaves the maintenance of the others alone", async () => {
  const h = await harness();
  try {
    const { store, runtime } = h.fixture;
    const [stuck, expired] = await Promise.all(
      ["stuck", "expired"].map((title) =>
        h.client.threads.create({ commandId: crypto.randomUUID(), title }),
      ),
    );
    const suppress = h.jobStore.suppressPendingForSession.bind(h.jobStore);
    using _suppress = spyOn(h.jobStore, "suppressPendingForSession").mockImplementation((id) =>
      id === nativeSessionId(stuck!.id)
        ? Result.err(new JobStoreFailed({ code: "SQLITE_CORRUPT", message: "damaged" }))
        : suppress(id),
    );
    const settings = store.getDeployment().unwrap();
    using _deployment = spyOn(store, "getDeployment").mockReturnValue(
      Result.ok({ ...settings, settings: { ...settings.settings, storageRetentionMaxAgeMs: 0 } }),
    );
    using _expired = spyOn(store, "listExpiredThreadIds").mockReturnValue(
      Result.ok([stuck!.id, expired!.id]),
    );
    using kick = spyOn(runtime.execution, "kick");

    (await runtime.maintain()).unwrap();
    (await runtime.maintain()).unwrap();

    expect(kick).toHaveBeenCalledWith();
    expect(store.getThreadRecord(stuck!.id).unwrap()).toMatchObject({
      deleted: true,
      mutationPending: true,
    });
    expect(store.getThreadRecord(expired!.id).unwrap()).toMatchObject({
      deleted: true,
      mutationPending: false,
    });
  } finally {
    await h.close();
  }
});

test("messages are sent again also when no rewind or deletion can be recovered", async () => {
  const h = await harness();
  try {
    const { store, runtime } = h.fixture;
    using _pending = spyOn(store, "listPendingMutations").mockReturnValue(
      Result.err(nativeFailure("sqlite", "disk I/O error")),
    );
    using kick = spyOn(runtime.execution, "kick");

    expect((await runtime.maintain()).isErr()).toBe(true);

    expect(kick).toHaveBeenCalledWith();
  } finally {
    await h.close();
  }
});

describe("rewinding", () => {
  test("stops jobs from the discarded turns and keeps earlier ones", async () => {
    const h = await harness();
    try {
      const kept = await h.startService(await submitAs(h, "first"));
      const target = await submit(h, "second");
      const discarded = await h.startService(requestOf(h, target.inputId));
      if (!target.turnId) throw new Error("Full turn missing stable identity");
      const before = await h.client.threads.sync({ threadId: h.thread.id });

      await h.client.threads.rewind({
        threadId: h.thread.id,
        commandId: crypto.randomUUID(),
        historyGeneration: 0,
        expectedRevision: before.checkpoint.projectionRevision,
        turnId: target.turnId,
      });

      expect(h.read(discarded.jobId)?.stopReason).toBe("thread_rewound");
      expect(h.read(kept.jobId)?.status).toBe("running");
    } finally {
      await h.close();
    }
  });

  test("the maintenance finishes a rewind that failed halfway", async () => {
    const h = await harness();
    try {
      const target = await submit(h, "first");
      if (!target.turnId) throw new Error("Full turn missing stable identity");
      const { store, runtime } = h.fixture;
      await turnSettled(store, h.thread.id, target.turnId);
      const finish = store.finishMutation.bind(store);
      store.finishMutation = () => Result.err(nativeFailure("sqlite", "disk I/O error"));
      const rewound = await runtime.execution.rewind("owner", {
        threadId: h.thread.id,
        commandId: crypto.randomUUID(),
        turnId: target.turnId,
        historyGeneration: 0,
        revision: store.getThreadRecord(h.thread.id).unwrap().revision,
      });
      store.finishMutation = finish;
      expect(rewound.isErr()).toBe(true);
      expect(store.getThreadRecord(h.thread.id).unwrap().mutationPending).toBe(true);

      (await runtime.maintain()).unwrap();
      expect(store.getThreadRecord(h.thread.id).unwrap().mutationPending).toBe(false);
    } finally {
      await h.close();
    }
  });

  test("a restart that finishes the rewind silences the same jobs", async () => {
    const h = await harness();
    try {
      const kept = await h.startService(await submitAs(h, "first"));
      const target = await submit(h, "second");
      const discarded = await h.startService(requestOf(h, target.inputId));
      if (!target.turnId) throw new Error("Full turn missing stable identity");
      const { store, runtime } = h.fixture;
      await turnSettled(store, h.thread.id, target.turnId);
      store
        .beginRewind("owner", {
          threadId: h.thread.id,
          commandId: crypto.randomUUID(),
          turnId: target.turnId,
          historyGeneration: 0,
          revision: store.getThreadRecord(h.thread.id).unwrap().revision,
        })
        .unwrap();

      h.reconcileJobs();
      (await runtime.execution.recoverMutations()).unwrap();

      expect(store.getThreadRecord(h.thread.id).unwrap().mutationPending).toBe(false);
      expect(h.read(discarded.jobId)).toMatchObject({ status: "lost", delivery: "suppressed" });
      expect(h.read(kept.jobId)).toMatchObject({ status: "lost", delivery: "pending" });
    } finally {
      await h.close();
    }
  });

  test("a rewind that cannot silence the jobs stays unfinished until it can", async () => {
    const h = await harness();
    try {
      await submit(h, "first");
      const target = await submit(h, "second");
      const discarded = await h.startService(requestOf(h, target.inputId));
      if (!target.turnId) throw new Error("Full turn missing stable identity");
      const { store, runtime } = h.fixture;
      await turnSettled(store, h.thread.id, target.turnId);
      using _suppress = spyOn(h.jobStore, "suppressForRequests").mockReturnValueOnce(
        Result.err(new JobStoreFailed({ code: "SQLITE_FULL", message: "disk full" })),
      );

      const rewound = await runtime.execution.rewind("owner", {
        threadId: h.thread.id,
        commandId: crypto.randomUUID(),
        turnId: target.turnId,
        historyGeneration: 0,
        revision: store.getThreadRecord(h.thread.id).unwrap().revision,
      });

      expect(rewound.isErr()).toBe(true);
      expect(store.getThreadRecord(h.thread.id).unwrap().mutationPending).toBe(true);

      (await runtime.execution.recoverMutations()).unwrap();

      expect(store.getThreadRecord(h.thread.id).unwrap().mutationPending).toBe(false);
      expect(h.read(discarded.jobId)).toMatchObject({
        stopReason: "thread_rewound",
        delivery: "suppressed",
      });
    } finally {
      await h.close();
    }
  });
});

describe("native scheduled runs", () => {
  const card = { title: "Restock watch", note: "Watch the shop." };
  const run = (h: Harness, wakeId: string = crypto.randomUUID()) =>
    h.fixture.runtime
      .deliverJobWake({
        wakeId,
        threadId: h.thread.id,
        userId: h.thread.starterId,
        text: "Scheduled run of the restock watch",
        scheduledRun: card,
      })
      .unwrap();
  const latestMessages = async (h: Harness) => (await latestTurn(h))?.messages ?? [];

  test("a reply shows below the card, without the prompt", async () => {
    const h = await harness((call) => (call === 1 ? "Watching." : "It is back in stock."));
    try {
      await submit(h, "watch the shop");
      const sent = h.prompts.length;
      expect(run(h)).toBe("accepted");
      await waitForStore(h.fixture.store, () => h.prompts.length > sent);
      await idle(h);

      const messages = await latestMessages(h);
      expect(messages.map((message) => message.role)).toEqual(["system", "assistant"]);
      expect(messages[0]?.parts).toMatchObject([{ type: "data-schedule", data: card }]);
      expect(JSON.stringify(messages)).toContain("It is back in stock.");
      expect(JSON.stringify(messages)).not.toContain("Scheduled run of the restock watch");
    } finally {
      await h.close();
    }
  });

  test("a repeated delivery starts one run, even when the thread has changed since", async () => {
    const h = await harness((call) => (call === 1 ? "Watching." : "It is back in stock."));
    try {
      await submit(h, "watch the shop");
      const wakeId = crypto.randomUUID();
      const sent = h.prompts.length;
      expect(run(h, wakeId)).toBe("accepted");
      // The thread now has an active run, so a new wake would steer it.
      expect(run(h, wakeId)).toBe("accepted");
      await waitForStore(h.fixture.store, () => h.prompts.length > sent);
      await idle(h);
      expect(run(h, wakeId)).toBe("accepted");
      await idle(h);
      expect(h.prompts).toHaveLength(sent + 1);
    } finally {
      await h.close();
    }
  });

  test("commands follow the tool access of the thread's starter", async () => {
    const h = await harness(() => "Watching.");
    const starter = h.thread.starterId;
    const allowed = (userId: string | null) =>
      h.fixture.runtime.canRunCommands({ threadId: h.thread.id, userId });
    try {
      for (const method of ["getThreadRecord", "authorizeThread", "getUser"] as const) {
        using _lookup = spyOn(h.fixture.store, method).mockReturnValueOnce(
          Result.err(nativeFailure("sqlite", "SQLITE_BUSY")),
        );
        expect(allowed(starter)).toBeUndefined();
      }
      expect(allowed(starter)).toBe(true);
      expect(allowed(null)).toBe(true);
      expect(allowed("stranger")).toBe(false);
      const user = h.fixture.store.getUser(starter).unwrap();
      h.fixture.store.upsertUser({ ...user, toolMode: "restricted" }).unwrap();
      expect(allowed(starter)).toBe(false);
    } finally {
      await h.close();
    }
  });

  test("a run that worked without a reply shows its work and keeps the thread's status", async () => {
    const h = await harness((call) => (call === 1 ? "Watching." : thinkThenSkip()));
    const status = async () =>
      (await h.client.threads.get({ threadId: h.thread.id })).displayStatus;
    try {
      await submit(h, "watch the shop");
      const answered = (await latestTurnId(h)) ?? "";
      expect(await status()).toBe("completed");
      const sent = h.prompts.length;
      run(h);
      await waitForStore(h.fixture.store, () => h.prompts.length > sent);
      await idle(h);

      expect((await latestMessages(h)).map((message) => message.parts[0]?.type)).toEqual([
        "data-schedule",
        "data-activity",
      ]);
      expect(await status()).toBe("completed");
      // The older reply is still unread, but its notification must not repeat.
      expect(h.fixture.store.notificationContent(h.thread.starterId, h.thread.id).isErr()).toBe(
        true,
      );
      await h.client.threads.markRead({ threadId: h.thread.id, turnId: answered });
      expect(await status()).toBe("idle");
    } finally {
      await h.close();
    }
  });

  test("a steer before the first output shows below the card", async () => {
    const started = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<string>();
    const h = await harness((call) => {
      if (call !== 2) return "Watching.";
      started.resolve();
      return answer.promise;
    });
    try {
      await submit(h, "watch the shop");
      run(h);
      await started.promise;
      await h.client.inputs.submit({
        ...nativePrompt(h.thread.id, "Check the other shop too"),
        mode: "steer",
      });
      answer.resolve("It is back in stock.");
      await idle(h);
      const parts = (await latestMessages(h)).map((message) => message.parts[0]);
      expect(parts.slice(0, 2)).toMatchObject([
        { type: "data-schedule", data: card },
        { type: "text", text: "Check the other shop too" },
      ]);
      expect(parts.filter((part) => part?.type === "data-schedule")).toHaveLength(1);
    } finally {
      answer.resolve("");
      await h.close();
    }
  });

  test("a run that is due while the agent works joins that work at once", async () => {
    const started = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<string>();
    const h = await harness((call) => {
      if (call !== 1) return "Both are done.";
      started.resolve();
      return answer.promise;
    });
    try {
      await h.client.inputs.submit(nativePrompt(h.thread.id, "write the report"));
      await started.promise;
      expect(run(h)).toBe("accepted");
      await waitForStore(
        h.fixture.store,
        () => h.fixture.store.listPendingInputs(h.thread.id).unwrap().at(-1)?.state === "admitted",
      );
      answer.resolve("The report is done.");
      await idle(h);

      expect(h.prompts).toHaveLength(2);
      expect(h.prompts[1]).toContain("Scheduled run of the restock watch");
      const messages = await latestMessages(h);
      expect(messages.map((message) => message.parts[0])).toMatchObject([
        { type: "text", text: "write the report" },
        { type: "data-schedule", data: card },
        { type: "text", text: "The report is done." },
        { type: "text", text: "Both are done." },
      ]);
      expect(messages[1]).toMatchObject({
        role: "user",
        metadata: { inputMode: "steer" },
      });
      expect(JSON.stringify(messages)).not.toContain("Scheduled run of the restock watch");
    } finally {
      answer.resolve("");
      await h.close();
    }
  });

  test.each([
    ["expiry", "readable"],
    ["the last attempt", "readable"],
    ["expiry", "temporarily unavailable"],
    ["the last attempt", "temporarily unavailable"],
    ["expiry", "damaged"],
  ] as const)(
    "a native schedule keeps its command receipt after a lost acknowledgement at %s, receipt %s",
    async (limit, receipt) => {
      const h = await harness();
      const store = new SqliteScheduleStore({ dbPath: ":memory:" });
      let now = Date.now();
      const open = () =>
        new ScheduleService({
          store,
          runCheck: runScheduleCheck,
          now: () => now,
          ...(limit === "expiry" ? {} : { retryDelaysMs: [] }),
        });
      let service = open();
      const owner = {
        platform: "native" as const,
        sessionId: nativeSessionId(h.thread.id),
        userId: h.thread.starterId,
        originMessageId: null,
      };
      const port = createSchedulePort({
        runner: () => ({ isSessionBusy: () => false }),
        isBashDisabled: () => false,
        safetyMode: () => "trusted",
        native: () => h.fixture.runtime,
        discord: () => null,
        heartbeat: () => null,
      });
      const missed: string[] = [];
      let sends = 0;
      const lookup = spyOn(h.fixture.runtime, "hasJobWake");
      const unavailable = receipt === "temporarily unavailable";
      if (unavailable) lookup.mockReturnValue(Result.err(new Error("temporary read failure")));
      const send = async (run: Parameters<typeof port.deliver>[0]) => {
        sends += 1;
        expect((await port.deliver(run)).unwrap()).toBe("accepted");
        return Result.err(new Error("lost acknowledgement"));
      };
      const recordMissed: NonNullable<typeof port.recordMissed> = (_schedule, _wakeId, text) => {
        missed.push(text);
        return Result.ok(undefined);
      };
      try {
        const dueAt = now + 60_000;
        const { scheduleId } = service
          .create({
            owner,
            launchKey: crypto.randomUUID(),
            ...card,
            timing: { kind: "at", at: dueAt },
          })
          .unwrap();
        now = dueAt;
        service.start({
          ...port,
          recordMissed,
          deliver: send,
        });
        await service.tick();
        if (limit === "expiry")
          expect(service.get(owner, scheduleId).unwrap().pendingRun?.retry?.attempt).toBe(1);
        await service.stop();
        await waitForStore(h.fixture.store, () => h.prompts.length === 1);
        await idle(h);
        if (receipt === "damaged") {
          const database = new Database(path.join(h.fixture.dataDir, "native-surface.db"));
          const damage = database.run(
            "UPDATE native_records SET data_json='{}' WHERE kind='command' AND json_extract(data_json, '$.value.id') LIKE 'job-wake:%'",
          );
          database.close();
          expect(damage.changes).toBe(1);
        }
        now += 7 * 24 * 60 * 60_000;
        service = open();
        service.start({ ...port, recordMissed, deliver: send });
        await service.tick();
        if (unavailable) {
          expect(missed).toEqual([]);
          expect(service.get(owner, scheduleId).unwrap().pendingRun?.retry?.attempt).toBe(1);
          lookup.mockRestore();
          await service.tick();
        }
        expect(service.get(owner, scheduleId).unwrap()).toMatchObject({
          pendingRun: null,
          lastRunAt: dueAt,
          lastError: null,
        });
        expect(missed).toEqual([]);
        expect(sends).toBe(1);
        expect(h.prompts).toHaveLength(1);
      } finally {
        lookup.mockRestore();
        await service.stop();
        store.close();
        await h.close();
      }
    },
  );

  test("a schedule from the tool runs once its check passes, and ends with its thread", async () => {
    const h = await harness((call) => (call === 1 ? "Watching." : "It is back in stock."));
    const dir = mkdtempSync(path.join(tmpdir(), "lilac-native-schedules-"));
    const store = new SqliteScheduleStore({ dbPath: path.join(dir, "schedules.db") });
    let now = Date.now();
    const schedules = new ScheduleService({ store, runCheck: runScheduleCheck, now: () => now });
    const tool = createScheduleTool({
      service: schedules,
      cwd: dir,
      isHeartbeatEnabled: false,
      isHeartbeatRun: false,
      heartbeatOwner: {
        id: h.thread.starterId,
        linkedDiscordIds: async () => Result.ok([]),
      },
    });
    const call = (input: Parameters<NonNullable<typeof tool.execute>>[0]) =>
      tool.execute!(input, {
        toolCallId: crypto.randomUUID(),
        messages: [],
        context: {
          requestId: "request",
          sessionId: nativeSessionId(h.thread.id),
          requestClient: "native",
          currentTurnUserId: h.thread.starterId,
        },
      });
    const anHourLater = async () => {
      now += 60 * 60_000;
      await schedules.tick();
      await schedules.checksSettled();
      await schedules.tick();
    };
    try {
      await submit(h, "watch the shop");
      await call({
        action: "create",
        title: card.title,
        note: card.note,
        everyMinutes: 60,
        check: "grep -s 'in stock' page || exit 1",
      });
      schedules.start(
        createSchedulePort({
          runner: () => ({ isSessionBusy: () => false }),
          isBashDisabled: () => false,
          safetyMode: () => "trusted",
          native: () => h.fixture.runtime,
          discord: () => null,
          heartbeat: () => null,
        }),
      );
      const sent = h.prompts.length;
      await anHourLater();
      expect(h.prompts).toHaveLength(sent);

      writeFileSync(path.join(dir, "page"), "in stock: 3\n");
      await anHourLater();
      await waitForStore(h.fixture.store, () => h.prompts.length > sent);
      await idle(h);
      expect(h.prompts.at(-1)).toContain("in stock: 3");
      expect((await latestMessages(h)).map((message) => message.parts[0])).toMatchObject([
        { type: "data-schedule", data: card },
        { type: "text", text: "It is back in stock." },
      ]);

      await h.client.threads.delete({
        threadId: h.thread.id,
        commandId: crypto.randomUUID(),
        historyGeneration: 0,
      });
      await anHourLater();
      expect(await call({ action: "list" })).toMatchObject({
        schedules: [{ state: "ended", endReason: "conversation_closed" }],
      });
    } finally {
      await schedules.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
      await h.close();
    }
  });

  test("a silent run shows nothing", async () => {
    const h = await harness((call) => (call === 1 ? "Watching." : "NO_REPLY"));
    try {
      await submit(h, "watch the shop");
      const sent = h.prompts.length;
      run(h);
      await waitForStore(h.fixture.store, () => h.prompts.length > sent);
      await idle(h);
      expect(JSON.stringify(await h.client.threads.sync({ threadId: h.thread.id }))).not.toContain(
        card.title,
      );
    } finally {
      await h.close();
    }
  });
});

describe("native job wakes", () => {
  test("the model sees the wake, and a silent reply leaves nothing for people", async () => {
    const h = await harness();
    try {
      await submit(h, "start the server");
      const before = await h.client.threads.get({ threadId: h.thread.id });
      const beforeOutline = await h.client.threads.outline({ threadId: h.thread.id });
      await h.client.threads.markRead({
        threadId: h.thread.id,
        turnId: (await latestTurnId(h)) ?? "",
      });

      const sent = h.prompts.length;
      expect(wake(h)).toBe("accepted");
      await waitForStore(h.fixture.store, () => h.prompts.length > sent);
      expect(h.prompts.at(-1)).toContain("dev server exited with code 1");
      await idle(h);

      const synced = JSON.stringify(await h.client.threads.sync({ threadId: h.thread.id }));
      expect(synced).not.toContain("dev server exited with code 1");
      const after = await h.client.threads.get({ threadId: h.thread.id });
      expect(after.displayStatus).toBe("idle");
      expect(before.title).toBe(after.title);
      const afterOutline = await h.client.threads.outline({ threadId: h.thread.id });
      expect(afterOutline.positions).toEqual(beforeOutline.positions);
    } finally {
      await h.close();
    }
  });

  test("a retry under the same ID does not start another run", async () => {
    const h = await harness();
    try {
      await submit(h, "start the server");
      const wakeId = crypto.randomUUID();
      const sent = h.prompts.length;
      expect(wake(h, wakeId)).toBe("accepted");
      await waitForStore(h.fixture.store, () => h.prompts.length > sent);
      await idle(h);

      expect(wake(h, wakeId)).toBe("accepted");
      expect(h.fixture.store.listPendingInputs(h.thread.id).unwrap()).toEqual([]);
      await h.fixture.runtime.execution.kick(h.thread.id);
      expect(h.prompts).toHaveLength(sent + 1);
    } finally {
      await h.close();
    }
  });

  test("job news waits for the next message after a stop", async () => {
    const answer = Promise.withResolvers<string>();
    const called = Promise.withResolvers<void>();
    const h = await harness((call) => {
      called.resolve();
      return call === 1 ? answer.promise : "NO_REPLY";
    });
    try {
      const claims = (wakeId: string) =>
        h.jobStore
          .claimWake({ sessionId: nativeSessionId(h.thread.id), jobIds: [], wakeId })
          .unwrap();
      await h.client.inputs.submit(nativePrompt(h.thread.id, "start the server"));
      await called.promise;
      expect(claims("before")).toBe(true);
      await h.client.runs.cancel({
        threadId: h.thread.id,
        commandId: crypto.randomUUID(),
        historyGeneration: 0,
      });
      answer.resolve("late");
      await idle(h);
      expect(claims("after the stop")).toBe(false);

      await submit(h, "go on");
      expect(claims("after the message")).toBe(true);
    } finally {
      answer.resolve("late");
      await h.close();
    }
  });

  test("abandons the wake when the thread is archived", async () => {
    const h = await harness();
    try {
      await h.client.threads.update({
        threadId: h.thread.id,
        archived: true,
        expectedRevision: h.fixture.store
          .getThreadRecord(h.thread.id)
          .match({ ok: (thread) => thread.revision, err: () => 0 }),
      });
      expect(wake(h)).toBe("abandon");
    } finally {
      await h.close();
    }
  });

  test("keeps the wake for a retry when the store cannot be read", async () => {
    const h = await harness();
    const busy = Result.err(nativeFailure("sqlite", "SQLITE_BUSY"));
    try {
      for (const method of ["getThreadRecord", "authorizeThread"] as const) {
        const lookup = spyOn(h.fixture.store, method).mockReturnValueOnce(busy);
        expect(deliver(h, crypto.randomUUID()).isErr()).toBe(true);
        lookup.mockRestore();
      }
      expect(wake(h)).toBe("accepted");
      await idle(h);
    } finally {
      await h.close();
    }
  });
});

describe("a wake the agent answers", () => {
  test("appears as a reply, with no wake message above it", async () => {
    const h = await harness((call) => `Reply number ${call}.`);
    try {
      await submit(h, "start");
      expect(wake(h)).toBe("accepted");
      await waitForStore(h.fixture.store, () => h.prompts.length === 2);
      await idle(h);

      const synced = JSON.stringify(await h.client.threads.sync({ threadId: h.thread.id }));
      expect(synced).not.toContain("Background job update");
      expect(synced).toContain("Reply number 2.");
      const summary = await h.client.threads.get({ threadId: h.thread.id });
      expect(summary.displayStatus).toBe("completed");
    } finally {
      await h.close();
    }
  });

  test("comes once when its request is slow to reach the runner", async () => {
    const h = await harness((call) => `Reply number ${call}.`, [1]);
    const { bus, runner, runtime, store } = h.fixture;
    const reached = Promise.withResolvers<void>();
    const publish = bus.publish.bind(bus);
    const entered = Promise.withResolvers<void>();
    const slowPublish: typeof bus.publish = async (type, ...rest) => {
      if (type === lilacEventTypes.CmdRequestMessage) {
        entered.resolve();
        await reached.promise;
      }
      return publish(type, ...rest);
    };
    try {
      const requestId = await submitAs(h, "start");
      await idle(h);
      const publishing = spyOn(bus, "publish").mockImplementation(slowPublish);
      const looks = Promise.withResolvers<void>();
      const isSessionBusy = runner!.isSessionBusy.bind(runner);
      const looking = spyOn(runner!, "isSessionBusy").mockImplementation((sessionId) => {
        if (looking.mock.calls.length === 10) looks.resolve();
        return isSessionBusy(sessionId);
      });
      const missing = new RequestDeliveryNotFound({ message: "Not a Discord request" });
      startJobWakes(
        h.jobs,
        { agentRunner: runner!, native: runtime, router: null },
        { state: () => Result.err(missing) },
      );

      const job = await h.startService(requestId, "exit 1");
      await entered.promise;
      const later = await h.startService(requestId, "exit 0");
      await looks.promise;
      expect(store.listPendingInputs(h.thread.id).unwrap()).toHaveLength(1);
      reached.resolve();
      await waitForStore(store, () => h.read(job.jobId)?.delivery === "acknowledged");
      await idle(h);

      expect(store.listPendingInputs(h.thread.id).unwrap()).toEqual([]);
      expect(h.read(later.jobId)?.delivery).toBe("acknowledged");
      expect(h.prompts).toHaveLength(2);
      const synced = JSON.stringify(await h.client.threads.sync({ threadId: h.thread.id }));
      expect(synced).toContain("Reply number 2.");
      publishing.mockRestore();
    } finally {
      reached.resolve();
      await h.close();
    }
  });
});
