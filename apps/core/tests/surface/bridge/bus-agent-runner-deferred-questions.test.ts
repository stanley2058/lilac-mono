import { skipReplyTool } from "@stanley2058/lilac-surface-discord/skip-reply";
import type { QuestionService } from "@stanley2058/lilac-request-delivery/question-service";
import type { QuestionCall } from "@stanley2058/lilac-surface-contracts/question-domain";
import { describe, expect, it, spyOn } from "bun:test";
import path from "node:path";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { Result } from "better-result";
import { createCorePrimaryLineageFreshOnlyV2 } from "@stanley2058/lilac-event-bus";
import { isJobActive, type JobRecord } from "@stanley2058/lilac-execution/jobs/job-domain";
import { JobService } from "@stanley2058/lilac-execution/jobs/job-service";
import { SqliteJobStore } from "@stanley2058/lilac-execution/jobs/job-store";
import { isJobWakeRequestRaw } from "../../../src/surface/bridge/bus-agent-runner/raw";
import {
  acceptedRunnerDelivery,
  fictionalModelConfig,
  idleJobs,
  nativeRaw,
  scriptedAgent,
  startScriptedRunner,
  level1TestToolset,
  level1TextStep,
  level1ToolCallStep,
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

function deferredQuestion() {
  const observed = Promise.withResolvers<void>();
  const cancelled: string[] = [];
  let listener: ((requestId: string) => void) | undefined;
  let call: QuestionCall | undefined;
  let onRead: (() => void) | undefined;
  return {
    cancelled,
    observed: observed.promise,
    service: {
      subscribe: (callback: (requestId: string) => void) => {
        listener = callback;
        return () => {
          listener = undefined;
        };
      },
      listDeferred: () => {
        onRead?.();
        if (listener && call?.state === "pending") observed.resolve(undefined);
        return Result.ok(call ? [call] : []);
      },
      cancelDeferredDelivery: async (requestId: string, deliveryId: string) => {
        if (requestId === call?.requestId && deliveryId === call.requestDeliveryId)
          cancelled.push(deliveryId);
        return Result.ok(undefined);
      },
      cancelRequest: async (requestId: string) => {
        cancelled.push(requestId);
      },
    } as unknown as QuestionService,
    ask: (
      requestId: string,
      platform: "discord" | "native",
      sessionId: string,
      requestDeliveryId: string,
    ) => {
      call = {
        questionCallId: "q1",
        requestDeliveryId,
        requestId,
        toolCallId: "t1",
        platform,
        mode: "deferred",
        sessionId,
        userId: "u1",
        input: { questions: [] },
        currentIndex: 0,
        answers: [],
        messageId: "q1",
        state: "pending",
        createdAt: 1,
        updatedAt: 1,
      };
    },
    wakeWithoutAnswer: () => {
      if (!call) throw new Error("no question was asked");
      const checked = Promise.withResolvers<void>();
      onRead = checked.resolve;
      listener!(call.requestId);
      return checked.promise;
    },
    answer: (text: string | null, updatedAt = Date.now()) => {
      if (!call) throw new Error("no question was asked");
      call = {
        ...call,
        state: text === null ? "cancelled" : "answered",
        updatedAt,
        answers: text === null ? [] : [{ questionId: "target", answer: { kind: "custom", text } }],
      };
      listener?.(call.requestId);
    },
  };
}

describe("deferred questions in the production runner", () => {
  function discordDelivery() {
    return acceptedRunnerDelivery({
      requestId: "discord:channel:wait",
      requestDeliveryId: crypto.randomUUID(),
      sessionId: "channel",
      requestClient: "discord",
      queue: "prompt",
      messages: [{ role: "user", content: "Choose a target" }],
    });
  }

  it("closes the restored question when its owner cannot load its original attachment", async () => {
    const delivery = discordDelivery();
    const { requestId, requestDeliveryId } = delivery;
    delivery.work.data.messages = [
      {
        role: "user",
        content: [
          {
            type: "blob",
            mediaType: "image/png",
            filename: "missing.png",
            blob: {
              version: 1,
              objectId: `b1_${"11".repeat(16)}`,
              sha256: "22".repeat(32),
              byteLength: 1,
            },
          },
        ],
      },
    ];
    const question = deferredQuestion();
    question.ask(requestId, "discord", "channel", requestDeliveryId);
    await using harness = await startScriptedRunner({
      questions: question.service,
      startPaused: true,
    });
    const lifecycle = await harness.observe(requestId);
    (await harness.runner.resumeAcceptedDelivery(delivery)).unwrap();
    harness.runner.activate();
    expect(await lifecycle.terminal).toBe("failed");
    expect(question.cancelled).toEqual([requestDeliveryId]);
  });

  it.each([
    { scenario: "before the first checkpoint", pending: true },
    { scenario: "with a finished job after the deadline", pending: true, job: true },
    { scenario: "after a finished reply", pending: true, finished: true },
    { scenario: "after saving an answer", pending: false },
    { scenario: "after saving a dismissal", pending: false, dismissed: true },
    { scenario: "after a day without progress since the answer", pending: false, stale: true },
  ])(
    "restores a Discord question $scenario",
    async ({ pending, finished, dismissed, stale, job }) => {
      const original = discordDelivery();
      const at = original.createdAt - 25 * 60 * 60_000;
      const delivery = { ...original, createdAt: at, acceptedAt: at };
      const { requestId, requestDeliveryId } = delivery;
      const question = deferredQuestion();
      question.ask(requestId, "discord", "channel", requestDeliveryId);
      if (!pending) question.answer(dismissed ? null : "Use staging", stale ? at : Date.now());
      const prompts: string[] = [];
      await using harness = await startScriptedRunner({
        questions: question.service,
        jobs: job
          ? idleJobs({
              hasPendingEvents: (_session: string, reader: { read: ReadonlySet<string> }) =>
                !reader.read.has("earlier-build"),
              pendingEvents: async () => [
                { job: { jobId: "earlier-build", status: "exited", exitCode: 0 } },
              ],
            })
          : undefined,
        startPaused: true,
        doStream: async ({ prompt }) => {
          prompts.push(JSON.stringify(prompt));
          return level1TextStep("Done.");
        },
      });
      const lifecycle = await harness.observe(requestId);
      const head = finished
        ? {
            handle: { runId: requestDeliveryId, requestId, sessionId: "channel", sequence: 1 },
            state: "active" as const,
            createdAt: at,
            updatedAt: at,
            checkpoint: {
              version: 1 as const,
              messages: [
                ...delivery.work.data.messages,
                { role: "assistant" as const, content: "I asked." },
              ],
              retainedRequestDeliveries: [],
              finishedReply: { start: 1, text: "I asked." },
            },
          }
        : undefined;
      (await harness.runner.resumeAcceptedDelivery(delivery, head)).unwrap();
      harness.runner.activate();
      if (pending) {
        expect(
          await Promise.race([question.observed.then(() => "waiting"), lifecycle.terminal]),
        ).toBe("waiting");
        await question.wakeWithoutAnswer();
        expect(prompts).toEqual([]);
        question.answer("Use staging");
      }
      expect(await lifecycle.terminal, lifecycle.details.join("; ")).toBe(
        stale ? "failed" : "resolved",
      );
      expect(prompts).toHaveLength(stale ? 0 : 1);
      if (stale) return;
      expect(prompts[0]).toContain("Choose a target");
      if (job) expect(prompts[0]).toContain("earlier-build");
      expect(prompts[0]).toContain(dismissed ? "cancelled" : "Use staging");
      expect(prompts[0]?.match(/<question_result>/g)).toHaveLength(1);
    },
  );

  it("sends a recovered steer while the pre-checkpoint question is still pending", async () => {
    const delivery = discordDelivery();
    const { requestId, requestDeliveryId } = delivery;
    const question = deferredQuestion();
    question.ask(requestId, "discord", "channel", requestDeliveryId);
    const sent = Promise.withResolvers<void>();
    const prompts: string[] = [];
    await using harness = await startScriptedRunner({
      questions: question.service,
      startPaused: true,
      doStream: async ({ prompt }) => {
        prompts.push(JSON.stringify(prompt));
        sent.resolve(undefined);
        return level1TextStep(prompts.length === 1 ? "NO_REPLY" : "Done.");
      },
    });
    const lifecycle = await harness.observe(requestId);
    (await harness.runner.resumeAcceptedDelivery(delivery)).unwrap();
    (
      await harness.runner.resumeAcceptedDelivery(
        acceptedRunnerDelivery({
          requestId,
          requestDeliveryId: crypto.randomUUID(),
          requestClient: "discord",
          sessionId: "channel",
          queue: "steer",
          messages: [{ role: "user", content: "Also check the build" }],
        }),
      )
    ).unwrap();
    harness.runner.activate();
    expect(await Promise.race([sent.promise.then(() => "sent"), lifecycle.terminal])).toBe("sent");
    expect(prompts[0]).toContain("Also check the build");
    expect(prompts[0]).not.toContain("question_result");
    question.answer("Use staging");
    expect(await lifecycle.terminal).toBe("resolved");
    expect(prompts.at(-1)).toContain("Use staging");
  });

  it("keeps the Discord question open when a confirmed job crosses the deadline at idle", async () => {
    const delivery = discordDelivery();
    const { requestId, requestDeliveryId } = delivery;
    const question = deferredQuestion();
    question.ask(requestId, "discord", "channel", requestDeliveryId);
    const cutoff = delivery.createdAt + 24 * 60 * 60_000;
    const crossed = Promise.withResolvers<void>();
    const prompts: string[] = [];
    let notifyJob!: () => void;
    let jobReady = false;
    let confirmedAt: number | undefined;
    const clock = spyOn(Date, "now").mockReturnValue(delivery.createdAt);
    await using harness = await startScriptedRunner({
      questions: question.service,
      startPaused: true,
      jobs: idleJobs({
        subscribe: (notify: () => void) => {
          notifyJob = notify;
          return () => {};
        },
        hasPendingEvents: (_session: string, reader: { read: ReadonlySet<string> }) =>
          jobReady && !reader.read.has("waiting-build"),
        pendingEvents: async () => {
          confirmedAt ??= Date.now();
          return [{ job: { jobId: "waiting-build", status: "exited", exitCode: 0 } }];
        },
      }),
      createAgent: (options) => {
        const agent = scriptedAgent("idle-deadline", async ({ prompt }) => {
          prompts.push(JSON.stringify(prompt));
          return level1TextStep("Done.");
        })(options);
        const idle = agent.waitForIdle.bind(agent);
        agent.waitForIdle = async () => {
          await idle();
          if (confirmedAt === undefined || Date.now() >= cutoff) return;
          clock.mockReturnValue(cutoff);
          crossed.resolve(undefined);
        };
        return agent;
      },
    });
    try {
      const lifecycle = await harness.observe(requestId);
      (await harness.runner.resumeAcceptedDelivery(delivery)).unwrap();
      harness.runner.activate();
      await question.observed;
      await question.wakeWithoutAnswer();
      clock.mockReturnValue(cutoff - 1);
      jobReady = true;
      notifyJob();
      await crossed.promise;
      expect(confirmedAt).toBe(cutoff - 1);
      expect(
        await Promise.race([
          question.wakeWithoutAnswer().then(() => "waiting"),
          lifecycle.terminal,
        ]),
      ).toBe("waiting");
      expect(prompts).toHaveLength(0);
      expect(question.cancelled).toEqual([]);
      question.answer("Use staging");
      expect(await lifecycle.terminal).toBe("resolved");
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("Use staging");
      expect(prompts[0]).toContain("waiting-build");
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    { scenario: "a job notification after the deadline", late: true },
    { scenario: "an inconclusive read before the deadline", retry: true },
    { scenario: "a cancellation during job backoff", retry: true, cancel: true },
    { scenario: "an answer during the idle job drain", answer: "fresh" },
    { scenario: "an old answer during the idle job drain", answer: "stale" },
    { scenario: "the deadline passing during the idle job drain", lateDrain: true },
  ])(
    "keeps the question deadline independent of $scenario",
    async ({ late, retry, cancel, answer, lateDrain }) => {
      const requestId = "native:wait:job";
      const requestDeliveryId = crypto.randomUUID();
      const question = deferredQuestion();
      const waiting = Promise.withResolvers<void>();
      const read = Promise.withResolvers<void>();
      const secondTurn = Promise.withResolvers<void>();
      const inBackoff = Promise.withResolvers<void>();
      const releaseBackoff = Promise.withResolvers<void>();
      const prompts: string[] = [];
      let notifyJob!: () => void;
      let pending = false;
      let attempts = 0;
      let retryTime = 0;
      const now = Date.now();
      const later = now + 25 * 60 * 60_000;
      const clock = spyOn(Date, "now").mockReturnValue(now);
      await using harness = await startScriptedRunner({
        questions: question.service,
        startPaused: true,
        retryClock: {
          now: () => retryTime,
          sleep: async (ms) => {
            retryTime += ms;
            inBackoff.resolve(undefined);
            if (cancel) await releaseBackoff.promise;
          },
        },
        jobs: idleJobs({
          subscribe: (notify: () => void) => {
            notifyJob = notify;
            return () => {};
          },
          hasPendingEvents: (_session: string, reader: { read: ReadonlySet<string> }) =>
            pending && !reader.read.has("build"),
          pendingEvents: async () => {
            attempts++;
            if (retry && attempts === 1) return null;
            if (attempts === 2 && (answer || lateDrain)) {
              clock.mockReturnValue(later);
              if (answer) question.answer("Use staging", answer === "fresh" ? later : now);
            }
            if (late || attempts >= 2) read.resolve(undefined);
            return [{ job: { jobId: "build", status: "exited", exitCode: 0 } }];
          },
        }),
        nativeExecution: {
          validate: () => Result.ok({ safetyMode: "restricted" }),
          settled: async () => Result.ok(undefined),
          waiting: (_request, value) => {
            if (value) waiting.resolve(undefined);
          },
        },
        doStream: async ({ prompt }) => {
          prompts.push(JSON.stringify(prompt));
          if (prompts.length === 1) question.ask(requestId, "native", "wait", requestDeliveryId);
          else secondTurn.resolve(undefined);
          return level1TextStep(prompts.length === 1 ? "NO_REPLY" : "Done.");
        },
      });
      try {
        const lifecycle = await harness.observe(requestId);
        (
          await harness.runner.resumeAcceptedDelivery(
            acceptedRunnerDelivery({
              requestId,
              requestDeliveryId,
              sessionId: "native:wait",
              requestClient: "native",
              queue: "prompt",
              messages: [{ role: "user", content: "Choose a target" }],
              raw: nativeRaw(requestId, requestDeliveryId, "wait"),
            }),
          )
        ).unwrap();
        harness.runner.activate();
        await waiting.promise;
        if (late) clock.mockReturnValue(later);
        pending = true;
        notifyJob();
        if (cancel) {
          await inBackoff.promise;
          (await harness.runner.cancelNativeSession("native:wait")).unwrap();
          expect(await lifecycle.terminal).toBe("cancelled");
          expect(prompts).toHaveLength(1);
          return;
        }
        if (late || lateDrain) {
          await read.promise;
          expect(
            await Promise.race([
              question.wakeWithoutAnswer().then(() => "waiting"),
              lifecycle.terminal,
            ]),
          ).toBe("waiting");
          expect(prompts).toHaveLength(1);
          question.answer("Use staging");
        }
        if (retry) {
          await secondTurn.promise;
          expect(retryTime).toBeGreaterThan(0);
          question.answer("Use staging");
        }
        expect(await lifecycle.terminal).toBe(answer === "stale" ? "failed" : "resolved");
        if (answer === "stale") {
          expect(prompts).toHaveLength(1);
          return;
        }
        expect(prompts[1]).toContain("build");
        expect(prompts.at(-1)).toContain("Use staging");
        if (!retry) expect(prompts).toHaveLength(2);
      } finally {
        releaseBackoff.resolve(undefined);
        clock.mockRestore();
      }
    },
  );

  it.each(["shutdown", "unavailable job events"] as const)(
    "preserves the deferred question of an accepted request left behind by %s",
    async (reason) => {
      const delivery = discordDelivery();
      const { requestId, requestDeliveryId } = delivery;
      const question = deferredQuestion();
      let now = 0;
      let asked = false;
      await using harness = await startScriptedRunner({
        questions: question.service,
        startPaused: true,
        retryClock: {
          now: () => now,
          sleep: async (ms) => {
            now += ms;
          },
        },
        jobs: idleJobs({
          hasPendingEvents: () => asked && reason === "unavailable job events",
          pendingEvents: async () => null,
        }),
        doStream: async () => {
          question.ask(requestId, "discord", "channel", requestDeliveryId);
          asked = true;
          return level1TextStep("NO_REPLY");
        },
      });
      (await harness.runner.resumeAcceptedDelivery(delivery)).unwrap();
      harness.runner.activate();
      const idle = harness.runner.waitForIdle();
      if (reason === "shutdown") {
        await question.observed;
        await harness.runner.stop();
      }
      await idle;
      expect(asked).toBe(true);
      expect(question.cancelled).toEqual([]);
    },
  );

  it.each([false, true])(
    "uses the stored answer time during a job read, stale: %s",
    async (stale) => {
      const delivery = discordDelivery();
      const { requestId, requestDeliveryId } = delivery;
      const question = deferredQuestion();
      let reading = false;
      const prompts: string[] = [];
      const now = Date.now();
      const clock = spyOn(Date, "now").mockReturnValue(now);
      await using harness = await startScriptedRunner({
        questions: question.service,
        startPaused: true,
        jobs: idleJobs({
          hasPendingEvents: () => reading,
          pendingEvents: async () => {
            reading = false;
            clock.mockReturnValue(now + 25 * 60 * 60_000);
            question.answer("Use staging", stale ? now : Date.now());
            return [];
          },
        }),
        doStream: async ({ prompt }) => {
          prompts.push(JSON.stringify(prompt));
          if (prompts.length > 1) return level1TextStep("Done.");
          question.ask(requestId, "discord", "channel", requestDeliveryId);
          reading = true;
          return level1TextStep("NO_REPLY");
        },
      });
      try {
        const lifecycle = await harness.observe(requestId);
        (await harness.runner.resumeAcceptedDelivery(delivery)).unwrap();
        harness.runner.activate();
        expect(await lifecycle.terminal, lifecycle.details.join("; ")).toBe(
          stale ? "failed" : "resolved",
        );
        expect(prompts).toHaveLength(stale ? 1 : 2);
        if (!stale) expect(prompts[1]).toContain("Use staging");
      } finally {
        clock.mockRestore();
      }
    },
  );

  it.each([
    { scenario: "an immediate answer", hours: 0, text: "Use staging" },
    { scenario: "a late answer", hours: 25, text: "Use staging" },
    { scenario: "a late dismissal", hours: 25, text: null },
    { scenario: "an unrelated wake before the answer", hours: 25, text: "Use staging", wake: true },
    { scenario: "an inconclusive job lookup", hours: 25, text: "Use staging", unknownJob: true },
    { scenario: "an answer saved a day earlier", hours: 25, text: "Use staging", stale: true },
    {
      scenario: "an unrelated wake and an old answer",
      hours: 25,
      text: "Use staging",
      wake: true,
      stale: true,
    },
  ])(
    "handles a deferred question wait with $scenario",
    async ({ hours, text, wake, stale, unknownJob }) => {
      const requestId = "native:wait:test";
      const requestDeliveryId = crypto.randomUUID();
      const waiting = Promise.withResolvers<void>();
      const reports: Array<{ requestId: string; waiting: boolean }> = [];
      let modelCalls = 0;
      let resumedPrompt = "";
      const question = deferredQuestion();
      let notifyJob: (() => void) | undefined;
      let failedLookup = false;
      const jobRead = Promise.withResolvers<void>();
      await using harness = await startScriptedRunner({
        questions: question.service,
        jobs: unknownJob
          ? idleJobs({
              subscribe: (notify: () => void) => {
                notifyJob = notify;
                return () => {};
              },
              hasPendingEvents: () => failedLookup,
              pendingEvents: async () => {
                failedLookup = false;
                jobRead.resolve(undefined);
                return null;
              },
            })
          : undefined,
        startPaused: true,
        config: fictionalModelConfig("openai/question-test"),
        nativeExecution: {
          validate: () => Result.ok({ safetyMode: "restricted" }),
          settled: async () => Result.ok(undefined),
          waiting: (request, value) => {
            reports.push({ requestId: request.requestId, waiting: value });
            if (value) waiting.resolve(undefined);
          },
        },
        doStream: async ({ prompt }) => {
          modelCalls++;
          if (modelCalls > 1) {
            resumedPrompt = JSON.stringify(prompt);
            return level1TextStep("Done.");
          }
          question.ask(requestId, "native", "wait", requestDeliveryId);
          return level1TextStep("NO_REPLY");
        },
      });
      const lifecycle = await harness.observe(requestId);
      const accepted = acceptedRunnerDelivery({
        requestId,
        requestDeliveryId,
        sessionId: "native:wait",
        requestClient: "native",
        queue: "prompt",
        messages: [{ role: "user", content: "Choose a target" }],
        raw: nativeRaw(requestId, requestDeliveryId, "wait"),
      });
      (await harness.runner.resumeAcceptedDelivery(accepted)).unwrap();
      harness.runner.activate();
      expect(
        await Promise.race([waiting.promise.then(() => "waiting"), lifecycle.terminal]),
        lifecycle.details.join("; "),
      ).toBe("waiting");
      expect(reports).toEqual([{ requestId, waiting: true }]);
      const now = Date.now() + hours * 60 * 60_000;
      const clock = spyOn(Date, "now").mockReturnValue(now);
      try {
        if (unknownJob) {
          failedLookup = true;
          notifyJob!();
          expect(await Promise.race([jobRead.promise.then(() => "read"), lifecycle.terminal])).toBe(
            "read",
          );
        }
        if (wake) {
          const checked = question.wakeWithoutAnswer();
          expect(await Promise.race([checked.then(() => "checked"), lifecycle.terminal])).toBe(
            "checked",
          );
        }
        question.answer(text, stale ? now - 24 * 60 * 60_000 : now);
        expect(await lifecycle.terminal, lifecycle.details.join("; ")).toBe(
          stale ? "failed" : "resolved",
        );
        expect(modelCalls).toBe(stale ? 1 : 2);
        if (stale) return;
        expect(resumedPrompt).toContain("question_result");
        expect(resumedPrompt).toContain(text ?? "cancelled");
      } finally {
        clock.mockRestore();
      }
      expect(reports).toEqual([
        { requestId, waiting: true },
        { requestId, waiting: false },
      ]);
    },
  );

  describe("background jobs", () => {
    function jobHarness() {
      const dir = mkdtempSync(path.join(tmpdir(), "lilac-runner-jobs-"));
      const store = new SqliteJobStore({ dbPath: path.join(dir, "jobs.db") });
      const jobs = new JobService({ store, logDir: path.join(dir, "logs") });
      return {
        dir,
        store,
        jobs,
        untilEnded: (jobId: string) =>
          new Promise<JobRecord>((resolve) => {
            const check = () => {
              const job = store.get(jobId).match({ ok: (value) => value, err: () => null });
              if (!job || isJobActive(job.status)) return;
              unsubscribe();
              resolve(job);
            };
            const unsubscribe = jobs.subscribe(check);
            check();
          }),
        [Symbol.asyncDispose]: async () => {
          await jobs.close();
          store.close();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    }

    const jobOwner = (requestId: string, sessionId: string) => ({
      requestId,
      requestDeliveryId: null,
      sessionId,
      platform: "native" as const,
      userId: "starter",
      originMessageId: "test",
      runProfile: "primary",
    });

    const launch = (command: string) => ({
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
    });

    function promptHasJobEvent(prompt: unknown, jobId: string): boolean {
      const text = JSON.stringify(prompt);
      return text.includes("LILAC_GENERATED") && text.includes(jobId);
    }

    it("parks the request on an await job, then resumes with its event", async () => {
      await using harness = jobHarness();
      const pluginManager = skipReplyPluginManager();
      const requestId = "native:job-await:test";
      const requestDeliveryId = crypto.randomUUID();
      const parked = Promise.withResolvers<void>();
      const gate = path.join(harness.dir, "gate");
      let jobId = "";
      let modelCalls = 0;
      let secondPrompt: unknown;
      await using scripted = await startScriptedRunner({
        pluginManager,
        jobs: harness.jobs,
        config: fictionalModelConfig("openai/job-test"),
        nativeExecution: {
          validate: () => Result.ok({ safetyMode: "trusted" }),
          settled: async () => Result.ok(undefined),
          waiting: (_request, value) => {
            if (value) parked.resolve(undefined);
          },
        },
        doStream: async (call) => {
          modelCalls++;
          if (modelCalls > 1) {
            secondPrompt = call.prompt;
            return level1TextStep("The build finished.");
          }
          const started = await harness.jobs.start({
            owner: jobOwner(requestId, "native:job-await"),
            toolCallId: "call-1",
            mode: "await",
            label: "build",
            launch: launch(`until [ -e '${gate}' ]; do sleep 0.02; done; echo built`),
          });
          jobId = started.unwrap().jobId;
          return level1ToolCallStep([
            {
              toolName: "skip_reply",
              toolCallId: "await-skip",
              input: JSON.stringify({ reason: "Waiting for the build." }),
            },
          ]);
        },
      });
      const lifecycle = await scripted.observe(requestId);
      await scripted.publish({
        requestId,
        requestDeliveryId,
        sessionId: "native:job-await",
        requestClient: "native",
        text: "Run the build",
        raw: nativeRaw(requestId, requestDeliveryId, "job-await"),
      });
      expect(
        await Promise.race([parked.promise.then(() => "parked"), lifecycle.terminal]),
        lifecycle.details.join("; "),
      ).toBe("parked");
      expect(modelCalls).toBe(1);

      writeFileSync(gate, "");

      expect(await lifecycle.terminal).toBe("resolved");
      expect(modelCalls).toBe(2);
      expect(JSON.stringify(secondPrompt)).toContain("Waiting for the build.");
      expect(promptHasJobEvent(secondPrompt, jobId)).toBe(true);
      expect(JSON.stringify(secondPrompt)).toContain("built");
      await scripted.runner.waitForIdle();
      expect(harness.jobs.hasPendingEvents("native:job-await")).toBe(false);
    });

    it("hands an event left over from an earlier run to the next run's first turn", async () => {
      await using harness = jobHarness();
      const requestId = "native:job-next:test";
      const requestDeliveryId = crypto.randomUUID();
      const exited = Promise.withResolvers<void>();
      const unsubscribe = harness.jobs.subscribe(() => exited.resolve(undefined));
      const started = await harness.jobs.start({
        owner: jobOwner("earlier-request", "native:job-next"),
        toolCallId: "call-earlier",
        mode: "service",
        label: "dev server",
        launch: launch("echo crashed; exit 1"),
      });
      const jobId = started.unwrap().jobId;
      await exited.promise;
      unsubscribe();
      let firstPrompt: unknown;
      await using scripted = await startScriptedRunner({
        jobs: harness.jobs,
        config: fictionalModelConfig("openai/job-test"),
        nativeExecution: {
          validate: () => Result.ok({ safetyMode: "trusted" }),
          settled: async () => Result.ok(undefined),
        },
        doStream: async (call) => {
          firstPrompt ??= call.prompt;
          return level1TextStep("The server crashed earlier.");
        },
      });
      const lifecycle = await scripted.observe(requestId);
      await scripted.publish({
        requestId,
        requestDeliveryId,
        sessionId: "native:job-next",
        requestClient: "native",
        text: "How is the server?",
        raw: nativeRaw(requestId, requestDeliveryId, "job-next"),
      });
      expect(await lifecycle.terminal, lifecycle.details.join("; ")).toBe("resolved");
      expect(promptHasJobEvent(firstPrompt, jobId)).toBe(true);
      await scripted.runner.waitForIdle();
      expect(harness.jobs.hasPendingEvents("native:job-next")).toBe(false);
    });

    it("stops await jobs on the user's Stop and leaves service jobs running", async () => {
      await using harness = jobHarness();
      const requestId = "native:job-stop:test";
      const requestDeliveryId = crypto.randomUUID();
      const parked = Promise.withResolvers<void>();
      const jobIds = { await: "", service: "" };
      await using scripted = await startScriptedRunner({
        jobs: harness.jobs,
        config: fictionalModelConfig("openai/job-test"),
        nativeExecution: {
          validate: () => Result.ok({ safetyMode: "trusted" }),
          settled: async () => Result.ok(undefined),
          waiting: (_request, value) => {
            if (value) parked.resolve(undefined);
          },
        },
        doStream: async () => {
          for (const mode of ["await", "service"] as const) {
            const started = await harness.jobs.start({
              owner: jobOwner(requestId, "native:job-stop"),
              toolCallId: `call-${mode}`,
              mode,
              label: mode,
              launch: launch("sleep 60"),
            });
            jobIds[mode] = started.unwrap().jobId;
          }
          return level1TextStep("NO_REPLY");
        },
      });
      const { runner } = scripted;
      const lifecycle = await scripted.observe(requestId);
      const read = (jobId: string) =>
        harness.store.get(jobId).match({ ok: (value) => value, err: () => null });
      const raw = nativeRaw(requestId, requestDeliveryId, "job-stop");
      await scripted.publish({
        requestId,
        requestDeliveryId,
        sessionId: "native:job-stop",
        requestClient: "native",
        text: "Run both",
        raw,
      });
      expect(
        await Promise.race([parked.promise.then(() => "parked"), lifecycle.terminal]),
        lifecycle.details.join("; "),
      ).toBe("parked");

      // The web's Stop reaches the runner through this call.
      const canceled = await runner.cancelNativeSession("native:job-stop");
      expect(canceled.match({ ok: () => true, err: () => false })).toBe(true);

      expect(await lifecycle.terminal).toBe("cancelled");
      expect(read(jobIds.await)?.stopReason).toBe("user_stop");
      expect(read(jobIds.await)?.delivery).toBe("suppressed");
      expect(read(jobIds.service)?.status).toBe("running");
    });

    it("stops await jobs when an interrupt cancels the run", async () => {
      await using harness = jobHarness();
      const requestId = "github:job-interrupt:test";
      const started = Promise.withResolvers<string>();
      await using scripted = await startScriptedRunner({
        jobs: harness.jobs,
        config: fictionalModelConfig("openai/job-test"),
        doStream: async () => {
          const job = await harness.jobs.start({
            owner: jobOwner(requestId, "job-interrupt"),
            toolCallId: "call-1",
            mode: "await",
            label: "build",
            launch: launch("sleep 60"),
          });
          started.resolve(job.unwrap().jobId);
          return level1TextStep("NO_REPLY");
        },
      });
      const lifecycle = await scripted.observe(requestId);
      await scripted.publish({
        requestId,
        sessionId: "job-interrupt",
        text: "Run the build",
      });
      const jobId = await started.promise;
      await scripted.publish({
        requestId,
        sessionId: "job-interrupt",
        queue: "interrupt",
        text: "",
        messages: [],
        raw: { cancel: true },
      });
      expect(await lifecycle.terminal, lifecycle.details.join("; ")).toBe("cancelled");
      // The run can end before the stopped process has exited.
      expect((await harness.untilEnded(jobId)).stopReason).toBe("user_stop");
    });

    it("gives a Discord wake the authority of the message that started the job", async () => {
      const contexts: Record<string, unknown>[] = [];
      const pluginManager = corePrimaryTestPluginManager((requestContext) => {
        contexts.push(requestContext as Record<string, unknown>);
      });
      const sessionId = "wake-channel";
      const originRef = { platform: "discord", channelId: sessionId, messageId: "origin" };
      const raw = {
        authenticatedOrigin: { platform: "discord", userId: "owner", messageRef: originRef },
      };
      const plainRequestId = `discord:${sessionId}:origin`;
      const wakeRequestId = `discord:${sessionId}:origin:wake:${crypto.randomUUID()}`;
      await using scripted = await startScriptedRunner({
        pluginManager,
        config: fictionalModelConfig("openai/job-test"),
        doStream: async () => level1TextStep("NO_REPLY"),
      });
      for (const requestId of [plainRequestId, wakeRequestId]) {
        const lifecycle = await scripted.observe(requestId);
        await scripted.publish({
          requestId,
          sessionId,
          requestClient: "discord",
          text: "Background job update",
          corePrimaryLineage: createCorePrimaryLineageFreshOnlyV2("job-wake", 0).unwrap(),
          raw: requestId === wakeRequestId ? { ...raw, jobWake: true } : raw,
        });
        expect(await lifecycle.terminal, lifecycle.details.join("; ")).toBe("resolved");
      }
      expect(contexts).toHaveLength(2);
      const [plain, wake] = contexts;
      expect(wake?.["safetyMode"]).toBe(plain?.["safetyMode"]);
      expect(wake?.["currentTurnUserId"]).toBe("owner");
      expect(wake?.["requestInitiator"]).toEqual(plain?.["requestInitiator"]);
      expect(wake?.["serverOwnedRequest"]).toBe(plain?.["serverOwnedRequest"]);
    });

    it("does not treat a wake as input from a person", () => {
      expect(isJobWakeRequestRaw({ jobWake: true })).toBe(true);
      expect(isJobWakeRequestRaw({ native: { authorUserId: "lilac" } })).toBe(true);
      expect(isJobWakeRequestRaw({ native: { authorUserId: "participant" } })).toBe(false);
      expect(isJobWakeRequestRaw(undefined)).toBe(false);
    });
  });

  it.each(["answer", "cancel"] as const)(
    "settles a silent pending-question request on %s",
    async (action) => {
      const requestId = "question-runner-test";
      const requestDeliveryId = crypto.randomUUID();
      let modelCalls = 0;
      const question = deferredQuestion();
      await using harness = await startScriptedRunner({
        questions: question.service,
        config: fictionalModelConfig("openai/question-test"),
        doStream: async ({ prompt }) => {
          modelCalls++;
          if (modelCalls === 1) {
            question.ask(requestId, "discord", "question-channel", requestDeliveryId);
            return level1TextStep("NO_REPLY");
          }
          expect(JSON.stringify(prompt)).toContain("question_result");
          expect(JSON.stringify(prompt)).toContain("Use staging");
          return level1TextStep("Using staging.");
        },
      });
      const lifecycle = await harness.observe(requestId);
      await harness.publish({
        requestId,
        requestDeliveryId,
        sessionId: "question-channel",
        requestClient: "discord",
        text: "Choose a target",
      });
      expect(
        await Promise.race([question.observed.then(() => "pending"), lifecycle.terminal]),
        lifecycle.details.join("; "),
      ).toBe("pending");
      if (action === "cancel") {
        await harness.publish({
          requestId,
          sessionId: "question-channel",
          requestClient: "discord",
          queue: "interrupt",
          text: "cancel",
          raw: { cancel: true },
        });
        expect(await lifecycle.terminal).toBe("cancelled");
        expect(modelCalls).toBe(1);
        return;
      }
      question.answer("Use staging");
      expect(await lifecycle.terminal).toBe("resolved");
      expect(modelCalls).toBe(2);
    },
  );
});
