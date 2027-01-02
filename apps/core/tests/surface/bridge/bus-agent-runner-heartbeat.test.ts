import { describe, expect, it } from "bun:test";
import {
  SqliteRequestDeliveryStore,
  coreRequestDeliveryCodecs,
} from "@stanley2058/lilac-request-delivery";
import type { MockLanguageModelV4 } from "ai/test";
import type { StoredMessageV1 } from "@stanley2058/lilac-event-bus";
import { HEARTBEAT_SESSION_ID } from "@stanley2058/lilac-surface-contracts/heartbeat-session";

import { hasFinishedHeartbeatWake } from "../../../src/heartbeat/heartbeat-history";
import {
  acceptedRunnerDelivery,
  level1OfferedToolNames,
  level1TextStep,
  level1ToolCallStep,
  scriptedModelConfig,
  startScriptedRunner,
  temporaryTranscriptStore,
  untilAborted,
  useTestBlobStore,
} from "./bus-agent-runner-test-support";

useTestBlobStore();

type Call = Parameters<MockLanguageModelV4["doStream"]>[0];
type Answer = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>;

const quiet = () => level1TextStep("HEARTBEAT_OK");
const wakeId = (name: string) => `heartbeat:${name}`;
const sentMessage = { platform: "discord", channelId: "channel", messageId: "sent" } as const;

async function startHeartbeat(
  answer: (call: Call) => Answer | Promise<Answer>,
  config = scriptedModelConfig(),
) {
  const transcripts = await temporaryTranscriptStore();
  config.agent.retry = { enabled: false, maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 };
  const harness = await startScriptedRunner({
    config,
    transcriptStore: transcripts.store,
    issueHeartbeatCapability: () => "heartbeat-capability",
    doStream: async (call) => await answer(call),
  });
  const publish = async (
    name: string,
    more: { queue?: "interrupt" | "steer"; raw?: unknown; text?: string } = {},
  ) =>
    await harness.publish({
      requestId: wakeId(name),
      sessionId: HEARTBEAT_SESSION_ID,
      requestClient: "unknown",
      text: `wake ${name}`,
      ...more,
    });
  return {
    harness,
    publish,
    store: transcripts.store,
    wake: async (name: string) => {
      const lifecycle = await harness.observe(wakeId(name));
      await publish(name);
      const state = await lifecycle.terminal;
      await harness.runner.waitForIdle();
      return state;
    },
    storedText: () =>
      JSON.stringify(
        transcripts.store.getLatestTranscriptBySession({ sessionId: HEARTBEAT_SESSION_ID }).unwrap()
          ?.messages,
      ),
    hasRow: (name: string) =>
      transcripts.store.getRequestTranscript({ requestId: wakeId(name) }).unwrap() !== null,
    [Symbol.asyncDispose]: async () => {
      await harness.close();
      await transcripts[Symbol.asyncDispose]();
    },
  };
}

describe("the transcript of the heartbeat", () => {
  it("skips queued discovery and expired reminders but tells the next valid wake exactly once", async () => {
    const deliveries = new SqliteRequestDeliveryStore({
      dbPath: ":memory:",
      codecs: coreRequestDeliveryCodecs,
    });
    const prompts: string[] = [];
    try {
      await using harness = await startScriptedRunner({
        answers: deliveries.answers,
        issueHeartbeatCapability: () => "heartbeat-capability",
        doStream: async ({ prompt }) => {
          prompts.push(JSON.stringify(prompt));
          return quiet();
        },
      });
      const resume = async (name: string, discovery: boolean) => {
        const past = Date.now() - 10_000;
        const record = acceptedRunnerDelivery({
          requestDeliveryId: crypto.randomUUID(),
          requestId: wakeId(name),
          sessionId: HEARTBEAT_SESSION_ID,
          queue: "prompt",
          messages: [{ role: "user", content: "stale work" }],
          raw: discovery
            ? undefined
            : {
                scheduledWake: {
                  scheduleId: name,
                  dueAt: past,
                  composedAt: past,
                  deadline: past + 1,
                },
              },
        });
        const data = {
          ...record.work.data,
          ...(discovery ? { runPolicy: "idle_only_global" as const } : {}),
        };
        (
          await harness.runner.resumeAcceptedDelivery({
            ...record,
            createdAt: past,
            work: { ...record.work, data },
          })
        ).unwrap();
        await harness.runner.waitForIdle();
      };
      await resume("discovery", true);
      await resume("expired-reminder", false);
      expect(prompts).toHaveLength(0);
      expect(deliveries.answers.pendingDisruptions(HEARTBEAT_SESSION_ID).unwrap()).toHaveLength(1);
      for (const name of ["first", "second"]) {
        await harness.publish({
          requestId: wakeId(name),
          sessionId: HEARTBEAT_SESSION_ID,
          requestClient: "unknown",
          text: name,
        });
        await harness.runner.waitForIdle();
      }
      expect(prompts).toHaveLength(2);
      expect(prompts[0]).toContain("expired-reminder");
      expect(prompts[0]).not.toContain("stale work");
      expect(deliveries.answers.pendingDisruptions(HEARTBEAT_SESSION_ID).unwrap()).toEqual([]);
    } finally {
      deliveries.close();
    }
  });

  it("does a follow-up that joined a wake which failed before reading it", async () => {
    const started = Promise.withResolvers<void>();
    const failed = Promise.withResolvers<Answer>();
    const prompts: string[] = [];
    await using heartbeat = await startHeartbeat(({ prompt }) => {
      prompts.push(JSON.stringify(prompt));
      if (prompts.length !== 2) return quiet();
      started.resolve();
      return failed.promise;
    });
    await heartbeat.wake("earlier");
    await heartbeat.publish("first");
    await started.promise;
    await heartbeat.publish("first", { queue: "steer", text: "the follow-up" });
    failed.reject(new Error("the provider rejected the request"));
    await heartbeat.harness.runner.waitForIdle();

    expect(prompts).toHaveLength(3);
    expect(prompts[1]).not.toContain("the follow-up");
    expect(prompts[2]).toMatch(/wake earlier.*wake first.*the follow-up/u);
    expect(heartbeat.storedText()).toMatch(/wake earlier.*wake first.*the follow-up/u);
  });

  it("goes on from the last wake, also a quiet one, and keeps one row", async () => {
    const prompts: string[] = [];
    await using heartbeat = await startHeartbeat(({ prompt }) => {
      prompts.push(JSON.stringify(prompt));
      return quiet();
    });

    for (const name of ["first", "second", "third"])
      expect(await heartbeat.wake(name)).toBe("resolved");

    expect(prompts[2]).toMatch(/wake first.*HEARTBEAT_OK.*wake second.*HEARTBEAT_OK.*wake third/u);
    expect(["first", "second", "third"].filter(heartbeat.hasRow)).toEqual(["third"]);
    expect(heartbeat.storedText()).toContain("wake first");
  });

  it("starts fresh after a row of an older version, which has only an answer", async () => {
    const prompts: string[] = [];
    await using heartbeat = await startHeartbeat(({ prompt }) => {
      prompts.push(JSON.stringify(prompt));
      return quiet();
    });
    heartbeat.store
      .saveRequestTranscript({
        requestId: wakeId("old"),
        sessionId: HEARTBEAT_SESSION_ID,
        requestClient: "unknown",
        messages: [{ role: "assistant", content: "old answer" }],
      })
      .unwrap();
    expect(hasFinishedHeartbeatWake(heartbeat.store)).toBe(false);

    expect(await heartbeat.wake("first")).toBe("resolved");
    expect(prompts[0]).not.toContain("old answer");
    expect(heartbeat.hasRow("old")).toBe(false);
    expect(hasFinishedHeartbeatWake(heartbeat.store)).toBe(true);
  });

  it("keeps the history when a wake fails", async () => {
    let steps = 0;
    await using heartbeat = await startHeartbeat(() => {
      steps += 1;
      if (steps === 2) throw new Error("the model refused");
      return quiet();
    });

    expect(await heartbeat.wake("first")).toBe("resolved");
    expect(await heartbeat.wake("second")).toBe("failed");
    expect(heartbeat.storedText()).toMatch(/wake first.*HEARTBEAT_OK.*wake second/u);
    expect(await heartbeat.wake("third")).toBe("resolved");
    expect(heartbeat.storedText()).toMatch(/wake first.*wake second.*wake third/u);
  });

  it("does not take a thought about the acknowledgment for one", async () => {
    await using heartbeat = await startHeartbeat(quiet);
    heartbeat.store
      .saveRequestTranscript({
        requestId: wakeId("first"),
        sessionId: HEARTBEAT_SESSION_ID,
        requestClient: "unknown",
        messages: [
          { role: "user", content: "wake first" },
          {
            role: "assistant",
            content: [
              { type: "reasoning", text: "HEARTBEAT_OK" },
              { type: "text", text: "The model refused." },
            ],
          },
        ],
      })
      .unwrap();
    expect(hasFinishedHeartbeatWake(heartbeat.store)).toBe(false);
  });

  it("does not count a first wake that failed as finished", async () => {
    let steps = 0;
    await using heartbeat = await startHeartbeat(() => {
      steps += 1;
      if (steps === 1) throw new Error("the model refused");
      return quiet();
    });
    heartbeat.store
      .saveRequestTranscript({
        requestId: wakeId("old"),
        sessionId: HEARTBEAT_SESSION_ID,
        requestClient: "unknown",
        messages: [{ role: "assistant", content: "HEARTBEAT_OK" }],
      })
      .unwrap();

    expect(await heartbeat.wake("first")).toBe("failed");
    expect(heartbeat.storedText()).toContain("wake first");
    expect(hasFinishedHeartbeatWake(heartbeat.store)).toBe(false);
    expect(await heartbeat.wake("second")).toBe("resolved");
    expect(hasFinishedHeartbeatWake(heartbeat.store)).toBe(true);
  });

  it("keeps the history when a wake is cancelled", async () => {
    const asked = Promise.withResolvers<void>();
    let steps = 0;
    await using heartbeat = await startHeartbeat(async ({ abortSignal }) => {
      steps += 1;
      if (steps === 2) {
        asked.resolve();
        await untilAborted(abortSignal);
      }
      return quiet();
    });
    await heartbeat.wake("first");

    const lifecycle = await heartbeat.harness.observe(wakeId("second"));
    await heartbeat.publish("second");
    await asked.promise;
    await heartbeat.publish("second", { queue: "interrupt", raw: { cancel: true } });

    expect(await lifecycle.terminal).toBe("cancelled");
    await heartbeat.harness.runner.waitForIdle();
    expect(heartbeat.storedText()).toMatch(/wake first.*HEARTBEAT_OK/u);
  });

  it("keeps the last row when a wake ends before it has an agent", async () => {
    const config = scriptedModelConfig();
    await using heartbeat = await startHeartbeat(quiet, config);
    await heartbeat.wake("first");

    config.models.main = { model: "removed/model" };
    expect(await heartbeat.wake("second")).toBe("failed");

    expect(heartbeat.hasRow("first")).toBe(true);
    expect(heartbeat.hasRow("second")).toBe(false);
  });

  it("keeps the history when a restart repeats the save of a finished wake", async () => {
    await using heartbeat = await startHeartbeat(quiet);
    await heartbeat.wake("first");
    const history: StoredMessageV1[] = [
      { role: "user", content: "wake first" },
      { role: "assistant", content: "HEARTBEAT_OK" },
      { role: "user", content: "wake second" },
      { role: "assistant", content: "HEARTBEAT_OK" },
    ];
    for (const _attempt of ["before the save", "after the save"]) {
      const accepted = acceptedRunnerDelivery({
        requestDeliveryId: crypto.randomUUID(),
        requestId: wakeId("second"),
        sessionId: HEARTBEAT_SESSION_ID,
        queue: "prompt",
        messages: [{ role: "user", content: "wake second" }],
      });
      const lifecycle = await heartbeat.harness.observe(wakeId("second"));
      (
        await heartbeat.harness.runner.resumeAcceptedDelivery(accepted, {
          state: "active",
          createdAt: 1,
          updatedAt: 2,
          handle: {
            runId: accepted.requestDeliveryId,
            requestId: wakeId("second"),
            sessionId: HEARTBEAT_SESSION_ID,
            sequence: 2,
          },
          checkpoint: {
            version: 1,
            messages: history,
            publishedText: "HEARTBEAT_OK",
            response: { start: 3, compactionCount: 0 },
            finishedReply: { start: 3, text: "HEARTBEAT_OK" },
            retainedRequestDeliveries: [],
          },
        })
      ).unwrap();
      expect(await lifecycle.terminal).toBe("resolved");
      await heartbeat.harness.runner.waitForIdle();
      expect(heartbeat.hasRow("first")).toBe(false);
      expect(heartbeat.storedText()).toMatch(/wake first.*wake second/u);
    }
  });

  it("has only the summary of what a compaction took out", async () => {
    const config = scriptedModelConfig();
    config.models.capability = {
      forceUnknownProviders: ["openrouter"],
      overrides: { "openrouter/openai/gpt-4o": { limit: { context: 4_000, output: 1_000 } } },
    };
    let compactions = 0;
    let answers = 0;
    await using heartbeat = await startHeartbeat((call) => {
      if (level1OfferedToolNames(call).length > 0)
        return answers++ < 3 ? level1TextStep(`note ${"x".repeat(6_000)}`) : quiet();
      compactions += 1;
      return level1TextStep("## Summary");
    }, config);

    await heartbeat.wake("first");
    await heartbeat.wake("second");
    await heartbeat.wake("third");
    await heartbeat.wake("fourth");

    expect(compactions).toBeGreaterThan(0);
    expect(heartbeat.storedText()).toContain("<context-compaction>");
    expect(heartbeat.storedText()).not.toContain("wake first");
    expect(hasFinishedHeartbeatWake(heartbeat.store)).toBe(true);
    expect(["first", "second", "third", "fourth"].filter(heartbeat.hasRow)).toEqual(["fourth"]);
  });
});

it.each(["resolved", "failed"] as const)(
  "gives a reply the work behind a sent message after later wakes, the wake %s",
  async (end) => {
    let steps = 0;
    await using heartbeat = await startHeartbeat(() => {
      steps += 1;
      if (steps === 1)
        return level1ToolCallStep([
          {
            toolCallId: "send",
            toolName: "builtin",
            input: JSON.stringify({ command: "tools surface.messages.send --text 'Tests fail'" }),
          },
        ]);
      if (steps !== 2) return quiet();
      heartbeat.store.linkSurfaceMessagesToRequest({
        requestId: wakeId("first"),
        created: [sentMessage],
        last: sentMessage,
      });
      if (end === "failed") throw new Error("the model refused");
      return quiet();
    });

    expect(await heartbeat.wake("first")).toBe(end);
    await heartbeat.wake("second");

    const replied = heartbeat.store.getTranscriptBySurfaceMessage(sentMessage).unwrap();
    expect(replied?.finalText).toBe("Tests fail");
    expect(JSON.stringify(replied?.messages)).toContain("surface.messages.send");
  },
);
