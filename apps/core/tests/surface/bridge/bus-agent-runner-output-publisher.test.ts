import { describe, expect, it } from "bun:test";
import { Panic, Result } from "better-result";
import {
  createLilacBus,
  lilacEventTypes,
  type Message,
  type PublishOptions,
  type RawBus,
  type RawDeliveryHandler,
  type SubscriptionOptions,
} from "@stanley2058/lilac-event-bus";

import {
  AGENT_OUTPUT_FLUSH_BYTES,
  AGENT_OUTPUT_FLUSH_INTERVAL_MS,
  AgentOutputPublishFailed,
  createAgentOutputPublisher,
  type AgentOutputFlushScheduler,
} from "../../../src/surface/bridge/bus-agent-runner/output-publisher";

function createRecordingRawBus(options?: {
  beforePublish?: (type: string) => Promise<void>;
  failTypes?: ReadonlySet<string>;
  replayDeadline?: number;
}): RawBus & { messages: Array<Message<unknown>> } {
  const messages: Array<Message<unknown>> = [];
  return {
    messages,
    publish: async <TData>(message: Omit<Message<TData>, "id" | "ts">, opts: PublishOptions) => {
      await options?.beforePublish?.(opts.type);
      if (options?.failTypes?.has(opts.type)) throw new Error(`failed ${opts.type}`);
      const id = String(messages.length + 1);
      messages.push({
        ...message,
        id,
        ts: Date.now(),
        topic: opts.topic,
        type: opts.type,
        key: opts.key,
        headers: opts.headers,
      });
      return {
        id,
        cursor: id,
        ...(options?.replayDeadline === undefined
          ? {}
          : { replayDeadline: options.replayDeadline }),
      };
    },
    subscribe: async (
      _topic: string,
      _options: SubscriptionOptions,
      _handler: RawDeliveryHandler,
    ) =>
      Result.ok({
        done: Promise.resolve(Result.ok(undefined)),
        stop: async () => Result.ok(undefined),
      }),
    fetch: async () => ({ messages: [] }),
    watermark: async () => null,
    close: async () => {},
  };
}

function createManualScheduler() {
  const scheduled: Array<{ callback: () => void; cancelled: boolean; delayMs: number }> = [];
  const schedule: AgentOutputFlushScheduler = (callback, delayMs) => {
    const entry = { callback, cancelled: false, delayMs };
    scheduled.push(entry);
    return () => {
      entry.cancelled = true;
    };
  };
  return {
    schedule,
    scheduled,
    runNext: () => {
      const next = scheduled.find((entry) => !entry.cancelled);
      if (!next) throw new Error("no scheduled flush");
      next.cancelled = true;
      next.callback();
    },
  };
}

function createPublisher(
  raw: ReturnType<typeof createRecordingRawBus>,
  scheduleFlush?: AgentOutputFlushScheduler,
  onError?: (label: string, error: AgentOutputPublishFailed) => void,
  reportFatalPanic: (panic: Panic) => void = () => undefined,
) {
  return createAgentOutputPublisher({
    bus: createLilacBus(raw),
    headers: {
      request_id: "request:coalescing",
      session_id: "session:coalescing",
      request_client: "unknown",
    },
    scheduleFlush,
    onError,
    reportFatalPanic,
  });
}

describe("request-local agent output publisher", () => {
  it("records the final response replay deadline for request terminalization", async () => {
    const raw = createRecordingRawBus({ replayDeadline: 12_345 });
    const publisher = createPublisher(raw);

    await publisher.publishResponseText({ finalText: "done" });

    expect(publisher.getFinalReplayDeadline()).toBe(12_345);
  });

  it("flushes adjacent text after 40ms and reconstructs it exactly", async () => {
    const raw = createRecordingRawBus();
    const scheduler = createManualScheduler();
    const publisher = createPublisher(raw, scheduler.schedule);

    publisher.publishText("alpha ");
    publisher.publishText("beta\n");

    expect(raw.messages).toEqual([]);
    expect(scheduler.scheduled[0]?.delayMs).toBe(AGENT_OUTPUT_FLUSH_INTERVAL_MS);
    scheduler.runNext();
    await publisher.drain();

    expect(raw.messages).toHaveLength(1);
    expect(raw.messages[0]).toMatchObject({
      type: lilacEventTypes.EvtAgentOutputDeltaText,
      data: { delta: "alpha beta\n" },
    });
  });

  it("preserves OpenAI phase boundaries while coalescing text", async () => {
    const raw = createRecordingRawBus();
    const publisher = createPublisher(raw);

    publisher.publishText("commentary ", "commentary");
    publisher.publishText("continues", "commentary");
    publisher.publishText(" ", "final_answer");
    publisher.publishText("\n\nfinal ", "final_answer", 2);
    publisher.publishText("answer", "final_answer");
    await publisher.drain();

    expect(raw.messages.map((message) => message.data)).toEqual([
      { delta: "commentary continues", phase: "commentary", seq: 1 },
      { delta: " ", phase: "final_answer", seq: 2 },
      {
        delta: "\n\nfinal answer",
        phase: "final_answer",
        phaseBoundaryPrefixChars: 2,
        seq: 3,
      },
    ]);
  });

  it("numbers all output of a run", async () => {
    const raw = createRecordingRawBus();
    const publisher = createPublisher(raw);

    publisher.beginRun(3);
    publisher.publishText("text");
    await publisher.publishTextReset({ text: "" });
    publisher.publishReasoningSnapshot({ delta: "thought", seq: 1 }, 7);
    await publisher.publishReasoningBoundary({ delta: "" });
    await publisher.publishToolCall({ toolCallId: "tool", status: "start", display: "tool" });
    await publisher.publishActivity({ source: "model" });
    await publisher.publishResponseText({ finalText: "text" });

    expect(raw.messages).toHaveLength(7);
    for (const message of raw.messages) expect(message.data).toMatchObject({ run: 3 });
  });

  it("orders text rollback after pending deltas", async () => {
    const raw = createRecordingRawBus();
    const publisher = createPublisher(raw);

    publisher.publishText("transient commentary", "commentary");
    await publisher.publishTextReset({ text: "" });

    expect(raw.messages.map((message) => ({ type: message.type, data: message.data }))).toEqual([
      {
        type: lilacEventTypes.EvtAgentOutputDeltaText,
        data: { delta: "transient commentary", phase: "commentary", seq: 1 },
      },
      { type: lilacEventTypes.EvtAgentOutputTextReset, data: { text: "" } },
    ]);
  });

  it("uses the latest adjacent reasoning snapshot and preserves lane boundaries", async () => {
    const raw = createRecordingRawBus();
    const publisher = createPublisher(raw);

    await publisher.publishReasoningBoundary({ delta: "" });
    publisher.publishReasoningSnapshot({ delta: "first", seq: 1 }, Buffer.byteLength("first"));
    publisher.publishReasoningSnapshot(
      { delta: "first second", seq: 2 },
      Buffer.byteLength(" second"),
    );
    publisher.publishText("answer");
    await publisher.publishResponseText({ finalText: "answer" });

    expect(raw.messages.map((message) => ({ type: message.type, data: message.data }))).toEqual([
      { type: lilacEventTypes.EvtAgentOutputDeltaReasoning, data: { delta: "" } },
      {
        type: lilacEventTypes.EvtAgentOutputDeltaReasoning,
        data: { delta: "first second", seq: 2 },
      },
      { type: lilacEventTypes.EvtAgentOutputDeltaText, data: { delta: "answer", seq: 1 } },
      {
        type: lilacEventTypes.EvtAgentOutputResponseText,
        data: { finalText: "answer" },
      },
    ]);
  });

  it("counts new reasoning bytes after a cumulative snapshot crosses 4KiB", async () => {
    const raw = createRecordingRawBus();
    const publisher = createPublisher(raw);
    let snapshot = "x".repeat(AGENT_OUTPUT_FLUSH_BYTES - 1);

    publisher.publishReasoningSnapshot({ delta: snapshot, seq: 1 }, Buffer.byteLength(snapshot));
    snapshot += "x";
    publisher.publishReasoningSnapshot({ delta: snapshot, seq: 2 }, 1);

    const firstPublishedSnapshot = snapshot;
    const trailingDeltaCount = 128;
    for (let index = 0; index < trailingDeltaCount; index += 1) {
      snapshot += "y";
      publisher.publishReasoningSnapshot({ delta: snapshot, seq: index + 3 }, 1);
    }
    await publisher.drain();

    expect(raw.messages).toHaveLength(2);
    expect(raw.messages.map((message) => message.data)).toEqual([
      { delta: firstPublishedSnapshot, seq: 2 },
      { delta: snapshot, seq: trailingDeltaCount + 2 },
    ]);
  });

  it("flushes at 4KiB and keeps a following tool barrier ordered behind text", async () => {
    const textPublishStarted = Promise.withResolvers<void>();
    const releaseTextPublish = Promise.withResolvers<void>();
    const scheduler = createManualScheduler();
    const raw = createRecordingRawBus({
      beforePublish: async (type) => {
        if (type !== lilacEventTypes.EvtAgentOutputDeltaText) return;
        textPublishStarted.resolve();
        await releaseTextPublish.promise;
      },
    });
    const publisher = createPublisher(raw, scheduler.schedule);
    const text = "x".repeat(AGENT_OUTPUT_FLUSH_BYTES);

    publisher.publishText(text);
    expect(scheduler.scheduled.map(({ cancelled }) => cancelled)).toEqual([true]);
    const toolPublished = publisher.publishToolCall({
      toolCallId: "tool:1",
      status: "start",
      display: "read",
    });
    await textPublishStarted.promise;
    expect(raw.messages).toEqual([]);

    releaseTextPublish.resolve();
    await toolPublished;

    expect(raw.messages.map((message) => message.type)).toEqual([
      lilacEventTypes.EvtAgentOutputDeltaText,
      lilacEventTypes.EvtAgentOutputToolCall,
    ]);
    expect(raw.messages[0]?.data).toEqual({ delta: text, seq: 1 });
  });

  it("continues ordered publication after a best-effort failure", async () => {
    const errors: AgentOutputPublishFailed[] = [];
    const fatalPanics: Panic[] = [];
    const raw = createRecordingRawBus({
      failTypes: new Set([lilacEventTypes.EvtAgentOutputDeltaText]),
    });
    const publisher = createPublisher(
      raw,
      undefined,
      (_label, error) => errors.push(error),
      (panic) => fatalPanics.push(panic),
    );

    publisher.publishText("lost transport write");
    await publisher.publishToolCall({
      toolCallId: "tool:after-failure",
      status: "start",
      display: "grep",
    });

    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      _tag: "AgentOutputPublishFailed",
      label: "text delta",
      errorTag: "EventPublishTransportFailed",
      eventType: lilacEventTypes.EvtAgentOutputDeltaText,
    });
    expect(fatalPanics).toEqual([]);
    expect(raw.messages).toHaveLength(1);
    expect(raw.messages[0]?.type).toBe(lilacEventTypes.EvtAgentOutputToolCall);
  });

  it("reports a timer-triggered publication Panic to the fatal supervisor", async () => {
    const panic = new Panic({ message: "timer publication invariant failed" });
    const fatalPanicReported = Promise.withResolvers<Panic>();
    const scheduler = createManualScheduler();
    const raw = createRecordingRawBus({
      beforePublish: async () => {
        throw panic;
      },
    });
    const publisher = createPublisher(
      raw,
      scheduler.schedule,
      undefined,
      fatalPanicReported.resolve,
    );

    publisher.publishText("timer flush");
    scheduler.runNext();

    expect(await fatalPanicReported.promise).toBe(panic);
    await expect(publisher.drain()).rejects.toBe(panic);
  });

  it("reports a byte-triggered publication Panic to the fatal supervisor", async () => {
    const panic = new Panic({ message: "byte publication invariant failed" });
    const fatalPanicReported = Promise.withResolvers<Panic>();
    const raw = createRecordingRawBus({
      beforePublish: async () => {
        throw panic;
      },
    });
    const publisher = createPublisher(raw, undefined, undefined, fatalPanicReported.resolve);

    publisher.publishText("x".repeat(AGENT_OUTPUT_FLUSH_BYTES));

    expect(await fatalPanicReported.promise).toBe(panic);
    await expect(publisher.drain()).rejects.toBe(panic);
  });

  it("reports a detached publish-error handler Panic to the fatal supervisor", async () => {
    const panic = new Panic({ message: "publish error handler invariant failed" });
    const fatalPanicReported = Promise.withResolvers<Panic>();
    const scheduler = createManualScheduler();
    const raw = createRecordingRawBus({
      failTypes: new Set([lilacEventTypes.EvtAgentOutputDeltaText]),
    });
    const publisher = createPublisher(
      raw,
      scheduler.schedule,
      () => {
        throw panic;
      },
      fatalPanicReported.resolve,
    );

    publisher.publishText("failed timer flush");
    scheduler.runNext();

    expect(await fatalPanicReported.promise).toBe(panic);
    await expect(publisher.drain()).rejects.toBe(panic);
  });
});
