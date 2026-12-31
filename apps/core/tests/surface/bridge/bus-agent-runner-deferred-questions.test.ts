import { skipReplyTool } from "@stanley2058/lilac-surface-discord/skip-reply";
import type { QuestionService } from "@stanley2058/lilac-request-delivery/question-service";
import type { QuestionCall } from "@stanley2058/lilac-surface-contracts/question-domain";
import { describe, expect, it } from "bun:test";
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
  fictionalModelConfig,
  nativeRaw,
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
  let listener: ((requestId: string) => void) | undefined;
  let call: QuestionCall | undefined;
  return {
    observed: observed.promise,
    service: {
      subscribe: (callback: (requestId: string) => void) => {
        listener = callback;
        return () => {
          listener = undefined;
        };
      },
      listDeferred: () => {
        if (call?.state === "pending") observed.resolve(undefined);
        return Result.ok(call ? [call] : []);
      },
      cancelRequest: async () => {},
    } as unknown as QuestionService,
    ask: (requestId: string, platform: "discord" | "native", sessionId: string) => {
      call = {
        questionCallId: "q1",
        requestDeliveryId: "d1",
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
    answer: (text: string) => {
      if (!call) throw new Error("no question was asked");
      call = {
        ...call,
        state: "answered",
        answers: [{ questionId: "target", answer: { kind: "custom", text } }],
      };
      listener!(call.requestId);
    },
  };
}

describe("deferred questions in the production runner", () => {
  it("reports a native run as waiting until the answer resumes the model", async () => {
    const requestId = "native:wait:test";
    const requestDeliveryId = crypto.randomUUID();
    const waiting = Promise.withResolvers<void>();
    const reports: Array<{ requestId: string; waiting: boolean }> = [];
    let modelCalls = 0;
    const question = deferredQuestion();
    await using harness = await startScriptedRunner({
      questions: question.service,
      config: fictionalModelConfig("openai/question-test"),
      nativeExecution: {
        validate: () => Result.ok({ safetyMode: "restricted" }),
        settled: async () => Result.ok(undefined),
        waiting: (request, value) => {
          reports.push({ requestId: request.requestId, waiting: value });
          if (value) waiting.resolve(undefined);
        },
      },
      doStream: async () => {
        modelCalls++;
        if (modelCalls > 1) return level1TextStep("Using staging.");
        question.ask(requestId, "native", "wait");
        return level1TextStep("NO_REPLY");
      },
    });
    const lifecycle = await harness.observe(requestId);
    await harness.publish({
      requestId,
      requestDeliveryId,
      sessionId: "native:wait",
      requestClient: "native",
      text: "Choose a target",
      raw: nativeRaw(requestId, requestDeliveryId, "wait"),
    });
    expect(
      await Promise.race([waiting.promise.then(() => "waiting"), lifecycle.terminal]),
      lifecycle.details.join("; "),
    ).toBe("waiting");
    expect(reports).toEqual([{ requestId, waiting: true }]);
    question.answer("Use staging");
    expect(await lifecycle.terminal).toBe("resolved");
    expect(reports).toEqual([
      { requestId, waiting: true },
      { requestId, waiting: false },
    ]);
  });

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
      let modelCalls = 0;
      const question = deferredQuestion();
      await using harness = await startScriptedRunner({
        questions: question.service,
        config: fictionalModelConfig("openai/question-test"),
        doStream: async ({ prompt }) => {
          modelCalls++;
          if (modelCalls === 1) {
            question.ask(requestId, "discord", "question-channel");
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
        requestDeliveryId: crypto.randomUUID(),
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
