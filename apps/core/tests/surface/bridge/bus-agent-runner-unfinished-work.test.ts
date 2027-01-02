import { describe, expect, it } from "bun:test";
import { createLilacBus, lilacEventTypes } from "@stanley2058/lilac-event-bus";
import type { StoredMessageV1 } from "@stanley2058/lilac-event-bus";
import type { AgentRunCheckpointV1 } from "@stanley2058/lilac-request-delivery/agent-run-journal";
import type { MockLanguageModelV4 } from "ai/test";
import {
  acceptedRunnerDelivery,
  createInMemoryRawBus,
  level1OfferedToolNames,
  level1TextAndToolCallStep,
  level1TextStep,
  scriptedModelConfig,
  startScriptedRunner,
  temporaryTranscriptStore,
  useTestBlobStore,
} from "./bus-agent-runner-test-support";

useTestBlobStore();

type ModelStream = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"];
type ModelStreamPart = ModelStream extends ReadableStream<infer Part> ? Part : never;

const request = {
  requestId: "discord:channel:1",
  sessionId: "channel",
  requestClient: "discord",
} as const;
const question: StoredMessageV1 = { role: "user", content: "what is the answer?" };
const cancel = { cancel: true };

/** The model says the beginning of an answer. Then it fails, or says nothing more. */
function halfAnAnswer(failure: Error | undefined) {
  return {
    stream: new ReadableStream<ModelStreamPart>({
      start(controller) {
        controller.enqueue({ type: "text-start", id: "text" });
        controller.enqueue({ type: "text-delta", id: "text", delta: "The answer is" });
        if (!failure) return;
        controller.enqueue({ type: "error", error: failure });
        controller.close();
      },
    }),
  };
}

const kindsOf = (messages: readonly StoredMessageV1[] | undefined) =>
  messages?.map((message) => {
    const text = JSON.stringify(message.content);
    if (text.includes("<context-compaction>")) return "summary";
    if (text.includes("Checking first.")) return "call";
    return message.role === "tool" ? "result" : message.content;
  });

/** Discord shows all of this, and the next prompt takes the row in its place. */
const shownWork = ["call", "result", "The answer is"];

describe("the row of a run that did not finish", () => {
  it.each([
    { end: "failed", isCompacted: false },
    { end: "cancelled", isCompacted: false },
    { end: "failed", isCompacted: true },
    { end: "cancelled", isCompacted: true },
  ] as const)(
    "has what the chat shows of a $end run, compacted: $isCompacted",
    async ({ end, isCompacted }) => {
      await using transcripts = await temporaryTranscriptStore();
      const config = scriptedModelConfig();
      config.agent.retry = { enabled: false, maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 };
      if (isCompacted)
        config.models.capability = {
          forceUnknownProviders: ["openrouter"],
          overrides: { "openrouter/openai/gpt-4o": { limit: { context: 4_000, output: 1_000 } } },
        };
      const failure = Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
      const shown = Promise.withResolvers<void>();
      const onPublish = (type: string, data: unknown): void => {
        if (type !== lilacEventTypes.EvtAgentOutputDeltaText) return;
        if (JSON.stringify(data).includes("The answer is")) shown.resolve();
      };
      let steps = 0;
      await using harness = await startScriptedRunner({
        bus: createLilacBus(createInMemoryRawBus({ onPublish })),
        config,
        transcriptStore: transcripts.store,
        doStream: async (options) => {
          if (level1OfferedToolNames(options).length === 0) return level1TextStep("## Summary");
          steps += 1;
          return steps === 1
            ? level1TextAndToolCallStep("Checking first.", {
                toolCallId: "check",
                toolName: "builtin",
              })
            : halfAnAnswer(end === "failed" ? failure : undefined);
        },
      });
      const lifecycle = await harness.observe(request.requestId);
      const earlier = Array.from({ length: isCompacted ? 40 : 0 }, (_, index): StoredMessageV1 => ({
        role: index % 2 === 0 ? "user" : "assistant",
        content: `earlier message ${index} ${"x".repeat(index % 2 === 0 ? 10_000 : 0)}`,
      }));
      await harness.publish({ ...request, text: "", messages: [...earlier, question] });
      await shown.promise;
      if (end === "cancelled")
        await harness.publish({ ...request, queue: "interrupt", text: "", raw: cancel });

      expect(await lifecycle.terminal).toBe(end);
      await harness.runner.waitForIdle();
      const row = transcripts.store.getRequestTranscript(request).unwrap();
      expect(kindsOf(row?.messages)).toEqual([
        ...(isCompacted ? ["summary", "what is the answer?"] : []),
        ...shownWork,
      ]);
    },
  );

  it.each([
    { end: "failed", response: { start: 1, compactionCount: 0 }, stored: shownWork },
    { end: "cancelled", response: { start: 1, compactionCount: 0 }, stored: shownWork },
    {
      end: "failed",
      response: { start: 1, compactionCount: 1 },
      stored: ["what is the answer?", ...shownWork],
    },
    // Such a checkpoint is of an earlier version. The row must not have the history as its own work.
    { end: "failed", response: undefined, stored: [] },
  ] as const)(
    "has the work from before the restart when the run $end before it has an agent, $response",
    async ({ end, response, stored }) => {
      await using transcripts = await temporaryTranscriptStore();
      const config = scriptedModelConfig();
      if (end === "failed") config.models.main = { model: "removed/model" };
      await using harness = await startScriptedRunner({
        startPaused: true,
        config,
        transcriptStore: transcripts.store,
        doStream: async () => level1TextStep("not asked for"),
      });
      const deliver = (more: { queue: "prompt" | "interrupt"; raw?: object }) =>
        acceptedRunnerDelivery({
          ...request,
          requestDeliveryId: crypto.randomUUID(),
          messages: more.queue === "prompt" ? [question] : [],
          ...more,
        });
      const checkpoint: AgentRunCheckpointV1 = {
        version: 1,
        messages: [
          question,
          {
            role: "assistant",
            content: [
              { type: "text", text: "Checking first." },
              { type: "tool-call", toolCallId: "check", toolName: "builtin", input: {} },
            ],
          },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: "check",
                toolName: "builtin",
                output: { type: "text", value: "done" },
              },
            ],
          },
        ],
        publishedText: "Checking first.\n\nThe answer is",
        ...(response ? { response } : {}),
        retainedRequestDeliveries: [],
      };
      const accepted = deliver({ queue: "prompt" });
      const lifecycle = await harness.observe(request.requestId);
      (
        await harness.runner.resumeAcceptedDelivery(accepted, {
          state: "active",
          createdAt: accepted.createdAt,
          updatedAt: accepted.acceptedAt,
          handle: {
            runId: accepted.requestDeliveryId,
            requestId: request.requestId,
            sessionId: request.sessionId,
            sequence: 2,
          },
          checkpoint,
        })
      ).unwrap();
      if (end === "cancelled")
        (
          await harness.runner.resumeAcceptedDelivery(deliver({ queue: "interrupt", raw: cancel }))
        ).unwrap();
      harness.runner.activate();

      expect(await lifecycle.terminal).toBe(end);
      await harness.runner.waitForIdle();
      const row = transcripts.store.getRequestTranscript(request).unwrap();
      expect(kindsOf(row?.messages)).toEqual([...stored]);
      expect(row?.promptComposedTs).toBe(accepted.createdAt);
    },
  );
});
