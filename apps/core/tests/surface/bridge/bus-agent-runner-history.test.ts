import { describe, expect, it } from "bun:test";
import { buildCoreLineageManifestV2, type StoredMessageV1 } from "@stanley2058/lilac-event-bus";
import { createFreshOnlyLineage } from "@stanley2058/lilac-event-bus/run-primary-lineage";
import { buildJobEventMessage } from "@stanley2058/lilac-execution/jobs/job-events";
import { skipReplyTool } from "@stanley2058/lilac-surface-discord/skip-reply";
import {
  acceptedRunnerDelivery,
  admitPrimarySurface,
  corePrimaryTestPluginManager,
  idleJobs,
  level1TestToolset,
  level1TextStep,
  level1ToolCallStep,
  startScriptedRunner,
  temporaryTranscriptStore,
  useTestBlobStore,
} from "./bus-agent-runner-test-support";

useTestBlobStore();

const skip = (output: string): StoredMessageV1[] => [
  {
    role: "assistant",
    content: [
      {
        type: "tool-call",
        toolCallId: "wait",
        toolName: "skip_reply",
        input: { reason: "Later." },
      },
    ],
  },
  {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: "wait",
        toolName: "skip_reply",
        output: { type: "text", value: output },
      },
    ],
  },
];

it("uses a tool after a stored history that repeats a tool call", async () => {
  await using transcripts = await temporaryTranscriptStore();
  const { store } = transcripts;
  const sessionId = "repeated-call";
  const requestId = `discord:${sessionId}:newest`;
  const segments = [
    [{ role: "user" as const, content: "first question" }, ...skip("interrupted"), ...skip("done")],
    [{ role: "user" as const, content: "newest question" }],
  ].map((messages, index) => admitPrimarySurface(store, sessionId, `input-${index}`, messages));
  const lineage = buildCoreLineageManifestV2(segments, { currentSegmentIndex: 1 }).unwrap();
  const prompts: string[] = [];
  await using harness = await startScriptedRunner({
    startPaused: true,
    transcriptStore: store,
    pluginManager: corePrimaryTestPluginManager(undefined, level1TestToolset()),
    doStream: async ({ prompt }) => {
      prompts.push(JSON.stringify(prompt));
      if (prompts.length > 1) return level1TextStep("the answer");
      return level1ToolCallStep([{ toolCallId: "work", toolName: "builtin" }]);
    },
  });
  const lifecycle = await harness.observe(requestId);
  (
    await harness.runner.resumeAcceptedDelivery(
      acceptedRunnerDelivery({
        requestDeliveryId: crypto.randomUUID(),
        requestId,
        sessionId,
        requestClient: "discord",
        queue: "prompt",
        messages: segments.flatMap((segment) => segment.canonicalMessages),
        corePrimaryLineage: lineage,
      }),
    )
  ).unwrap();
  harness.runner.activate();
  await expect(lifecycle.terminal).resolves.toBe("resolved");
  await harness.runner.waitForIdle();

  expect(prompts).toHaveLength(2);
  expect(prompts[0]).toContain("newest question");
  expect(prompts[0]).toContain("interrupted");
  expect(prompts[0]?.split('"type":"tool-call"')).toHaveLength(2);
  const saved = store.getRequestTranscript({ requestId }).unwrap();
  expect(saved?.messages.map(({ role }) => role)).toEqual(["assistant", "tool", "assistant"]);
});

describe("a job wake that says nothing", () => {
  const history: StoredMessageV1[] = [
    { role: "user", content: "start the build" },
    { role: "assistant", content: "Started." },
  ];
  const wake: StoredMessageV1 = { role: "user", content: "Background job update" };

  async function runWake(input: { isRestarted: boolean }) {
    await using transcripts = await temporaryTranscriptStore();
    const { store } = transcripts;
    const sessionId = "woken";
    const requestId = `discord:${sessionId}:origin:wake:one`;
    const toolset = level1TestToolset();
    const prompts: string[] = [];
    const event = {
      job: { jobId: "job-1", status: "exited", exitCode: 0 },
    } as Parameters<typeof buildJobEventMessage>[0];
    const news = JSON.parse(JSON.stringify(buildJobEventMessage(event))) as StoredMessageV1;
    await using harness = await startScriptedRunner({
      startPaused: true,
      transcriptStore: store,
      jobs: idleJobs({ hasPendingEvents: () => true, pendingEvents: async () => [event] }),
      pluginManager: corePrimaryTestPluginManager(undefined, {
        ...toolset,
        tools: { ...toolset.tools, skip_reply: skipReplyTool },
        directToolNames: new Set(["skip_reply"]),
      }),
      doStream: async ({ prompt }) => {
        prompts.push(JSON.stringify(prompt));
        return level1ToolCallStep([
          {
            toolCallId: "wait",
            toolName: "skip_reply",
            input: JSON.stringify({ reason: "Nothing to say." }),
          },
        ]);
      },
    });
    const lifecycle = await harness.observe(requestId);
    const requestDeliveryId = crypto.randomUUID();
    const messages = [...history, news, wake];
    const corePrimaryLineage = createFreshOnlyLineage("job-wake", messages.length - 1);
    const accepted = acceptedRunnerDelivery({
      requestDeliveryId,
      requestId,
      sessionId,
      requestClient: "discord",
      queue: "prompt",
      messages,
      raw: { jobWake: true },
      corePrimaryLineage,
    });
    const resumed = await harness.runner.resumeAcceptedDelivery(
      accepted,
      input.isRestarted
        ? {
            state: "active",
            createdAt: 1,
            updatedAt: 2,
            handle: { runId: requestDeliveryId, requestId, sessionId, sequence: 2 },
            checkpoint: {
              version: 1,
              messages,
              corePrimaryLineage,
              retainedRequestDeliveries: [],
            },
          }
        : undefined,
    );
    resumed.unwrap();
    harness.runner.activate();
    await expect(lifecycle.terminal).resolves.toBe("resolved");
    await harness.runner.waitForIdle();
    return { prompts, saved: store.getRequestTranscript({ requestId }).unwrap()?.messages };
  }

  it.each([false, true])(
    "stores its own turn and not the history before it, restarted: %s",
    async (isRestarted) => {
      const { saved } = await runWake({ isRestarted });
      expect(saved?.[0]).toEqual(wake);
      expect(JSON.stringify(saved)).toContain("Nothing to say.");
      expect(JSON.stringify(saved)).not.toContain("start the build");
    },
  );

  it("does not get news of a job that its history has", async () => {
    const { prompts } = await runWake({ isRestarted: false });
    expect(prompts[0]?.split("LILAC_GENERATED:v1>\\n")).toHaveLength(2);
  });
});
