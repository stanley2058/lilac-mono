import { expect, it } from "bun:test";
import { buildCoreLineageManifestV2, type StoredMessageV1 } from "@stanley2058/lilac-event-bus";
import {
  acceptedRunnerDelivery,
  admitPrimarySurface,
  corePrimaryTestPluginManager,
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
