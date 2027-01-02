import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { Result } from "better-result";
import { isCompactionSummaryMessage } from "@stanley2058/lilac-agent";
import { buildCoreLineageManifestV2, type StoredMessageV1 } from "@stanley2058/lilac-event-bus";
import { createFreshOnlyLineage } from "@stanley2058/lilac-event-bus/run-primary-lineage";
import { buildJobEventMessage } from "@stanley2058/lilac-execution/jobs/job-events";
import type { ResourceAccess } from "@stanley2058/lilac-transcript/resource/service";
import { skipReplyTool } from "@stanley2058/lilac-surface-discord/skip-reply";
import {
  acceptedRunnerDelivery,
  admitPrimarySurface,
  corePrimaryTestPluginManager,
  idleJobs,
  level1TestToolset,
  level1TextStep,
  level1ToolCallStep,
  nativeRaw,
  scriptedModelConfig,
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

it("stores a file message that joins a run with the link to its file", async () => {
  await using transcripts = await temporaryTranscriptStore();
  const { store } = transcripts;
  const sessionId = "joined-file";
  const requestId = `github:${sessionId}:first`;
  const resourceId = "r1_00000000000000000000000000000001";
  const uri = `resource://${resourceId}` as const;
  store
    .registerOrGet({
      candidateResourceId: resourceId,
      origin: {
        version: 1,
        kind: "discord-attachment",
        channelId: sessionId,
        messageId: "joined",
        ordinal: 0,
      },
      declaredMediaType: "image/png",
      createdAt: 1,
    })
    .unwrap();
  const image = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const joined: StoredMessageV1 = {
    role: "user",
    content: [
      { type: "text", text: "look at this too" },
      { type: "resource", uri, mediaType: "image/png" },
    ],
  };
  const resourceAccess: Pick<ResourceAccess, "describe" | "open"> = {
    describe: () => Result.ok({ uri, detectedMediaType: "image/png" }),
    open: async () => {
      const blob = {
        version: 1 as const,
        objectId: "b1_00000000000000000000000000000001" as const,
        sha256: createHash("sha256").update(image).digest("hex"),
        byteLength: image.byteLength,
      };
      return Result.ok({
        descriptor: { uri, detectedMediaType: "image/png" },
        classification: { kind: "image" as const, mediaType: "image/png" },
        blob,
        stream: new Blob([image]).stream(),
        completion: Promise.resolve(Result.ok(blob)),
      });
    },
  };
  const started = Promise.withResolvers<void>();
  const goOn = Promise.withResolvers<void>();
  const prompts: string[] = [];
  await using harness = await startScriptedRunner({
    transcriptStore: store,
    resourceAccess,
    doStream: async ({ prompt }) => {
      prompts.push(JSON.stringify(prompt));
      started.resolve(undefined);
      await goOn.promise;
      return level1TextStep("the answer");
    },
  });
  const lifecycle = await harness.observe(requestId);
  await harness.publish({ requestId, sessionId, text: "look at this" });
  await started.promise;
  await harness.publish({
    requestId,
    sessionId,
    queue: "steer",
    text: "look at this too",
    messages: [joined],
  });
  goOn.resolve(undefined);
  await expect(lifecycle.terminal).resolves.toBe("resolved");
  await harness.runner.waitForIdle();

  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain('"mediaType":"image/png"');
  const saved = store.getRequestTranscript({ requestId }).unwrap();
  expect(saved?.messages.filter(({ role }) => role === "user")).toEqual([joined]);
});

describe("a job wake that says nothing", () => {
  const history: StoredMessageV1[] = [
    { role: "user", content: "start the build" },
    { role: "assistant", content: "Started." },
  ];
  const wake: StoredMessageV1 = { role: "user", content: "Background job update" };

  async function runWake(input: { isRestarted: boolean; history?: StoredMessageV1[] }) {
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
        const text = JSON.stringify(prompt);
        if (text.includes("anchored context summarization")) return level1TextStep("Condensed.");
        prompts.push(text);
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
    const messages = [...(input.history ?? history), news, wake];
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

  it("stores the summary too when it compacted, so that the next wake need not", async () => {
    const long = Array.from({ length: 40 }, (_, index) => [
      { role: "user" as const, content: `question ${index} ${"lorem ipsum ".repeat(1500)}` },
      { role: "assistant" as const, content: `answer ${index} ${"dolor sit ".repeat(1500)}` },
    ]).flat();
    const { saved = [] } = await runWake({ isRestarted: false, history: [...history, ...long] });
    expect(isCompactionSummaryMessage(saved[0]!)).toBe(true);
    expect(JSON.stringify(saved[0])).toContain("Condensed.");
    expect(saved).toContainEqual(wake);
    expect(JSON.stringify(saved)).toContain("Nothing to say.");
    expect(JSON.stringify(saved)).not.toContain("question 0");
  });

  it("does not get news of a job that its history has", async () => {
    const { prompts } = await runWake({ isRestarted: false });
    const marker = String.raw`<LILAC_GENERATED:v1>\n{\"kind\":\"job_event\"`;
    expect(prompts[0]?.split(marker)).toHaveLength(2);
  });
});

it.each(["discord", "github", "native"] as const)(
  "keeps the stored answer of a %s request that fails before its agent exists after a restart",
  async (requestClient) => {
    await using transcripts = await temporaryTranscriptStore();
    const { store } = transcripts;
    const sessionId = `${requestClient}:answered`;
    const requestId = `${requestClient}:${sessionId}:first`;
    const requestDeliveryId = crypto.randomUUID();
    const accepted = acceptedRunnerDelivery({
      requestDeliveryId,
      requestId,
      sessionId,
      requestClient,
      queue: "prompt",
      messages: [{ role: "user", content: "the question" }],
      ...(requestClient === "native"
        ? { raw: nativeRaw(requestId, requestDeliveryId, sessionId) }
        : {}),
    });
    const live = async (config: ReturnType<typeof scriptedModelConfig>) => {
      await using harness = await startScriptedRunner({
        config,
        transcriptStore: store,
        nativeExecution: {
          validate: () => Result.ok({ safetyMode: "restricted" }),
          settled: async () => Result.ok(undefined),
        },
        doStream: async () => level1TextStep("the answer"),
      });
      const lifecycle = await harness.observe(requestId);
      (await harness.runner.resumeAcceptedDelivery(accepted)).unwrap();
      const ended = await lifecycle.terminal;
      await harness.runner.waitForIdle();
      return { ended, saved: store.getRequestTranscript({ requestId }).unwrap() };
    };
    const first = await live(scriptedModelConfig());
    expect(first.ended).toBe("resolved");
    expect(JSON.stringify(first.saved?.messages)).toContain("the answer");

    const config = scriptedModelConfig();
    config.models.main = { model: "removed/model" };
    const second = await live(config);
    expect(second.ended).toBe("failed");
    expect(second.saved).toEqual(first.saved);
  },
);
