import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { Result } from "better-result";

import type { JobOwner, JobRecord } from "@stanley2058/lilac-execution/jobs/job-domain";
import { JobService } from "@stanley2058/lilac-execution/jobs/job-service";
import { SqliteJobStore } from "@stanley2058/lilac-execution/jobs/job-store";
import { nativeSessionId } from "@stanley2058/lilac-surface-contracts/native/native-protocol";
import { nativeFailure } from "@stanley2058/lilac-native-store/errors";
import {
  completed,
  createNativeIntegrationFixture,
  nativeFixtureTextResponse,
  nativePrompt,
  turnSettled,
  waitForStore,
} from "./integration-fixture";

async function harness(reply: (call: number) => string = () => "NO_REPLY") {
  const dir = mkdtempSync(path.join(tmpdir(), "lilac-native-jobs-"));
  const jobStore = new SqliteJobStore({ dbPath: path.join(dir, "jobs.db") });
  const jobs = new JobService({ store: jobStore, logDir: path.join(dir, "logs") });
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
        return nativeFixtureTextResponse(reply(prompts.length));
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
  const startService = async () =>
    (
      await jobs.start({
        owner,
        toolCallId: crypto.randomUUID(),
        mode: "service",
        label: "dev server",
        launch: {
          kind: "process" as const,
          target: { kind: "local" as const },
          spec: {
            args: ["bash", "-c", "sleep 60"],
            cwd: tmpdir(),
            env: process.env,
            inheritEnv: false,
            killTree: false,
          },
          cwd: tmpdir(),
          literalSecrets: [],
          redactedCommand: "sleep 60",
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

describe("rewinding", () => {
  test("stops jobs from the discarded turns and keeps earlier ones", async () => {
    const h = await harness();
    try {
      const kept = await h.startService();
      await submit(h, "first");
      const target = await submit(h, "second");
      const discarded = await h.startService();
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

  test("a restart that finishes the rewind silences the same jobs", async () => {
    const h = await harness();
    try {
      await submit(h, "first");
      const kept = await h.startService();
      const target = await submit(h, "second");
      const discarded = await h.startService();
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

  async function latestTurnId(h: Harness) {
    const synced = await h.client.threads.sync({ threadId: h.thread.id });
    return synced.kind === "window"
      ? synced.slots.findLast((slot) => slot.kind === "ready")?.turnId
      : undefined;
  }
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
});
