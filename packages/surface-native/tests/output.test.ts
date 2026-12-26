import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import { Result } from "better-result";

import {
  createNativeOutputPublisher,
  NativeOutputPublishFailed,
  type NativeOutputEvent,
  type NativeOutputPublication,
  type NativeOutputSink,
} from "../src/output";
import { projectNativeOutput } from "../src/output-projection";
import { slot } from "./helpers/native-output";

function fixture(mode: "paragraph" | "complete", sink?: NativeOutputSink) {
  const events: NativeOutputEvent[] = [];
  const publisher = createNativeOutputPublisher({
    threadId: "thread",
    turnId: "turn",
    generation: 1,
    requestId: "request",
    attemptId: "attempt-1",
    mode,
    now: () => 123,
    publish:
      sink ??
      (async (event) => {
        events.push(event);
        return Result.ok(undefined);
      }),
  });
  return { events, publisher };
}

function texts(events: readonly NativeOutputEvent[]) {
  return events.flatMap((event) => (event.payload.type === "text" ? [event.payload] : []));
}

describe("native semantic output", () => {
  test("paragraph delimiters and CRLF survive every provider split", async () => {
    const input = "first\r\n\r\n```ts\r\n\r\ncode\r\n```\r\ntail\r";
    const expected = ["first\n\n", "```ts\n\ncode\n```\ntail\r"];
    for (let split = 0; split <= input.length; split += 1) {
      const { events, publisher } = fixture("paragraph");
      publisher.textStart({ partId: "part", stepId: "step" });
      publisher.textDelta("part", input.slice(0, split));
      void publisher.captureBarrier();
      publisher.textDelta("part", input.slice(split));
      void publisher.captureBarrier();
      publisher.textEnd("part");
      await publisher.captureBarrier();
      expect(texts(events).map((part) => part.text)).toEqual(expected);
      expect(texts(events).every((part) => part.phase === "unspecified")).toBe(true);
    }
  });

  test("runs of blank lines split the same for every delta size", async () => {
    const input = "a\n\n\n\n\nb\r\n\r\n\r\nc\r\r\n";
    for (let size = 1; size <= input.length; size += 1) {
      const { events, publisher } = fixture("paragraph");
      publisher.textStart({ partId: "part", stepId: "step" });
      for (let start = 0; start < input.length; start += size) {
        publisher.textDelta("part", input.slice(start, start + size));
        void publisher.captureBarrier();
      }
      publisher.textEnd("part");
      await publisher.captureBarrier();
      const published = texts(events).map((part) => part.text);
      const paragraphs = ["a\n\n", "\n\n", "\nb\n\n", "\nc\r\n"];
      expect(published.join("")).toBe(paragraphs.join(""));
      expect(published.slice(0, -1).every((text) => text.endsWith("\n\n"))).toBe(true);
      if (size === 1) expect(published).toEqual(paragraphs);
    }
  });

  test("a long text without a blank line is not searched again for each delta", async () => {
    const { events, publisher } = fixture("paragraph");
    const delta = "A row of a long table.\n";
    const text = delta.repeat(500);
    let searched = 0;
    const { indexOf } = String.prototype;
    const search = spyOn(String.prototype, "indexOf").mockImplementation(function (
      this: string,
      ...args: Parameters<typeof indexOf>
    ) {
      if (args[0] === "\n\n") searched += this.length;
      return indexOf.apply(this, args);
    });
    try {
      publisher.textStart({ partId: "part", stepId: "step" });
      for (let index = 0; index < 500; index += 1) publisher.textDelta("part", delta);
      publisher.textEnd("part");
    } finally {
      search.mockRestore();
    }
    await publisher.captureBarrier();
    expect(texts(events).map((part) => part.text)).toEqual([text]);
    expect(searched).toBeLessThan(2 * text.length);
  });

  test("ordinary deltas do not publish until a whole paragraph or part end", async () => {
    const { events, publisher } = fixture("paragraph");
    publisher.textStart({ partId: "part", stepId: "step", phase: "commentary" });
    publisher.textDelta("part", "one\n");
    await publisher.captureBarrier();
    expect(events).toHaveLength(0);
    publisher.textDelta("part", "\ntwo");
    await publisher.captureBarrier();
    expect(texts(events).map((part) => part.text)).toEqual(["one\n\n"]);
    publisher.textEnd("part");
    await publisher.captureBarrier();
    expect(texts(events).map((part) => part.text)).toEqual(["one\n\n", "two"]);
  });

  test("complete mode preserves phase and timeline position through independent activity", async () => {
    const { events, publisher } = fixture("complete");
    publisher.textStart({ partId: "comment", stepId: "step", phase: "commentary" });
    publisher.textDelta("comment", "Working\n\n");
    publisher.textEnd("comment");
    publisher.activity({
      activityId: "tool",
      stepId: "step",
      kind: "tool",
      state: "start",
      label: "Search",
    });
    await publisher.captureBarrier();
    expect(events.map((event) => event.payload.type)).toEqual(["text", "activity"]);
    publisher.textStart({ partId: "final", stepId: "step", phase: "final_answer" });
    publisher.textDelta("final", "Answer");
    publisher.textEnd("final");
    publisher.stepEnd("tool-calls");
    await publisher.captureBarrier();
    expect(texts(events).map((part) => [part.text, part.position, part.phase])).toEqual([
      ["Working\n\n", 1, "commentary"],
      ["Answer", 3, "final_answer"],
    ]);
    expect(events.some((event) => event.payload.type === "terminal")).toBe(false);
  });

  test("abnormal termination flushes remainder once and fences subsequent text", async () => {
    for (const mode of ["paragraph", "complete"] as const) {
      const { events, publisher } = fixture(mode);
      publisher.textStart({ partId: "part", stepId: "step" });
      publisher.textDelta("part", "unfinished\r");
      await publisher.terminal("canceled");
      publisher.textDelta("part", "late");
      await publisher.terminal("canceled");
      expect(texts(events).map((part) => [part.text, part.incomplete])).toEqual([
        ["unfinished\r", true],
      ]);
      expect(events.filter((event) => event.payload.type === "terminal")).toHaveLength(1);
    }
  });

  test("length ends incomplete but normal model stop finishes complete", async () => {
    const { events, publisher } = fixture("complete");
    publisher.textStart({ partId: "part", stepId: "step-1" });
    publisher.textDelta("part", "cut");
    publisher.stepEnd("length");
    publisher.textStart({ partId: "part-2", stepId: "step-2" });
    publisher.textDelta("part-2", "done");
    publisher.stepEnd("stop");
    await publisher.captureBarrier();
    expect(texts(events).map((part) => part.incomplete)).toEqual([true, false]);
  });

  test("attempt reset discards unpublished text and identifies abandoned projection", async () => {
    const { events, publisher } = fixture("paragraph");
    publisher.textStart({ partId: "part", stepId: "step" });
    publisher.textDelta("part", "abandoned\n\npartial");
    publisher.reset("attempt-2");
    publisher.textStart({ partId: "part", stepId: "step" });
    publisher.textDelta("part", "replacement");
    await publisher.terminal("complete");
    expect(events[1]?.payload).toEqual({ type: "reset", previousAttemptId: "attempt-1" });
    expect(texts(events).map((part) => part.text)).toEqual(["abandoned\n\n", "replacement"]);
    expect(new Set(events.map((event) => event.eventId)).size).toBe(events.length);
    expect(events[0]?.attemptId).toBe("attempt-1");
    expect(events[1]?.attemptId).toBe("attempt-2");
  });

  test("publishes complete intermediate text at tool start before the enclosing turn ends", async () => {
    const { events, publisher } = fixture("complete");
    publisher.textStart({ partId: "intro", stepId: "step" });
    publisher.textDelta("intro", "I will inspect the files.");
    publisher.textEnd("intro");
    await publisher.captureBarrier();
    expect(events).toEqual([]);
    publisher.activity({ activityId: "read", stepId: "step", kind: "tool", state: "start" });
    await publisher.captureBarrier();
    expect(events.map((event) => event.payload.type)).toEqual(["text", "activity"]);
    expect(texts(events).map((part) => part.text)).toEqual(["I will inspect the files."]);
    publisher.textStart({ partId: "answer", stepId: "step" });
    publisher.textDelta("answer", "Done.");
    await publisher.terminal("complete");
    expect(texts(events).map((part) => part.text)).toEqual(["I will inspect the files.", "Done."]);
  });

  test("only publishes activity text the projector can keep", async () => {
    const label = "l".repeat(8_191) + "🐈";
    const detail = "d".repeat(8_191) + "🐈";
    const output = "o".repeat(4_095) + "🐈";
    for (const activity of [
      { kind: "tool", label, detail, output },
      { kind: "tool", label },
      { kind: "tool", label, detail: "" },
      { kind: "thinking", label, detail: "" },
      { kind: "thinking", detail },
    ] as const) {
      const { events, publisher } = fixture("paragraph");
      const input = { stepId: "step", activityId: "a", state: "complete" as const, ...activity };
      publisher.activity(input);
      await publisher.captureBarrier();
      const event = events[0]!;
      const payload = event.payload;
      if (payload.type !== "activity") throw new Error("Expected an activity");
      const labelLimit = payload.kind === "tool" && !payload.detail ? 8_192 : 256;
      expect(payload.label?.length ?? 0).toBeLessThanOrEqual(labelLimit);
      expect(payload.detail?.length ?? 0).toBeLessThanOrEqual(8_192);
      expect(payload.output?.length ?? 0).toBeLessThanOrEqual(4_096);
      const original = { ...event, payload: { ...payload, ...input } };
      expect(projectNativeOutput(slot(), event)).toEqual(projectNativeOutput(slot(), original));
    }
  });

  test("activity and compaction states keep stable position without reasoning content", async () => {
    const { events, publisher } = fixture("paragraph");
    publisher.activity({
      activityId: "thinking",
      stepId: "step",
      kind: "thinking",
      state: "start",
    });
    publisher.compaction({
      compactionId: "compact",
      state: "start",
      beforeCount: 10,
      boundary: "turn-1",
    });
    publisher.activity({
      activityId: "thinking",
      stepId: "step",
      kind: "thinking",
      state: "complete",
    });
    publisher.compaction({
      compactionId: "compact",
      state: "complete",
      beforeCount: 10,
      afterCount: 4,
      boundary: "turn-1",
    });
    await publisher.captureBarrier();
    expect(
      events.map((event) => ("position" in event.payload ? event.payload.position : null)),
    ).toEqual([1, 2, 1, 2]);
  });
});

describe("joined paragraphs", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  function streaming() {
    jest.useFakeTimers();
    const { events, publisher } = fixture("paragraph");
    publisher.textStart({ partId: "part", stepId: "step" });
    return {
      publisher,
      add: (text: string) => publisher.textDelta("part", text),
      published: async () => {
        for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
        return texts(events).map((part) => part.text);
      },
      order: (): string[] => events.map((event) => event.payload.type),
    };
  }

  test("the first paragraph goes out at once, and those that follow closely share one event", async () => {
    const { add, published } = streaming();
    add("one\n\n");
    expect(await published()).toEqual(["one\n\n"]);
    add("two\n\n");
    jest.advanceTimersByTime(400);
    add("three\n\nrest");
    expect(await published()).toEqual(["one\n\n"]);
    jest.advanceTimersByTime(100);
    expect(await published()).toEqual(["one\n\n", "two\n\nthree\n\n"]);
    jest.advanceTimersByTime(500);
    add(" of four\n\n");
    expect(await published()).toEqual(["one\n\n", "two\n\nthree\n\n", "rest of four\n\n"]);
  });

  test("much text does not wait for the end of the window", async () => {
    const { add, published } = streaming();
    add("one\n\n");
    const paragraph = `${"x".repeat(1_022)}\n\n`;
    for (let index = 0; index < 64; index += 1) add(paragraph);
    expect(await published()).toEqual(["one\n\n", paragraph.repeat(64)]);
  });

  type Publisher = ReturnType<typeof fixture>["publisher"];
  const followers: [string, (publisher: Publisher) => unknown, string | undefined][] = [
    [
      "tool",
      (publisher) =>
        publisher.activity({ activityId: "tool", stepId: "step", kind: "tool", state: "complete" }),
      "activity",
    ],
    ["reset", (publisher) => publisher.reset("attempt-2"), "reset"],
    ["end", (publisher) => publisher.terminal("complete"), "terminal"],
    ["checkpoint", (publisher) => publisher.captureCheckpoint(), undefined],
  ];
  test.each(followers)("a %s sends the text that waits first", async (_name, follow, type) => {
    const { publisher, add, published, order } = streaming();
    add("one\n\n");
    add("two\n\n");
    expect(publisher.hasPendingText()).toBe(false);
    follow(publisher);
    expect(await published()).toEqual(["one\n\n", "two\n\n"]);
    expect(order()).toEqual(["text", "text", ...(type ? [type] : [])]);
    jest.advanceTimersByTime(1_000);
    expect(await published()).toHaveLength(2);
  });

  test("a checkpoint covers the text that waited", async () => {
    const { publisher, add } = streaming();
    add("one\n\n");
    add("two\n\n");
    expect(publisher.captureCheckpoint().frontier.ordinal).toBe(2);
    expect(publisher.captureCheckpoint().frontier.ordinal).toBe(2);
  });

  test.each([
    ["backticks", "```md\n[a](/b)\n\n[c](/d)\n```\n\n"],
    ["tildes around backticks", "~~~\n```\n\n[c](/d)\n~~~\n\n"],
    ["a longer fence around a shorter one", "````\n```\n\n```\n\n[c](/d)\n`````\n\n"],
    ["a line that only starts like an end", "```\n\n```js\n\n[c](/d)\n```\n\n"],
    ["a list", "1. One\n\n   - ```md\n     a\n\n     [c](/d)\n     ```\n\n"],
  ])("a code block with a blank line is not cut: %s", async (_name, block) => {
    const { publisher, add, published } = streaming();
    const start = block.startsWith("1.") ? "1. One\n\n" : "";
    if (start) add(start);
    for (const character of block.slice(start.length, -1)) add(character);
    jest.advanceTimersByTime(1_000);
    expect((await published()).join("")).toBe(start);
    expect(publisher.hasPendingText()).toBe(true);
    add("\n");
    expect((await published()).at(-1)).toBe(block.slice(start.length));
    add("after\n\n");
    jest.advanceTimersByTime(500);
    expect((await published()).at(-1)).toBe("after\n\n");
  });

  test("inline code at the start of a line does not hold the text back", async () => {
    const { add, published } = streaming();
    add("```code``` in a line\n\n");
    expect(await published()).toEqual(["```code``` in a line\n\n"]);
  });

  test("a long code block appears in pieces, and all of it at the end of its part", async () => {
    const { publisher, add, published } = streaming();
    add("```\n");
    const paragraph = `${"x".repeat(1_022)}\n\n`;
    for (let index = 0; index < 9; index += 1) add(paragraph);
    expect(await published()).toEqual([`\`\`\`\n${paragraph.repeat(8)}`]);
    publisher.textEnd("part");
    expect((await published()).at(-1)).toBe(paragraph);
  });
});

describe("native durability barrier", () => {
  test("checkpoint cannot pass captured output, later output does not delay its barrier", async () => {
    const first = Promise.withResolvers<NativeOutputPublication>();
    const second = Promise.withResolvers<NativeOutputPublication>();
    const enteredFirst = Promise.withResolvers<void>();
    const enteredSecond = Promise.withResolvers<void>();
    let calls = 0;
    const { publisher } = fixture("paragraph", async () => {
      calls += 1;
      if (calls === 1) {
        enteredFirst.resolve();
        return first.promise;
      }
      enteredSecond.resolve();
      return second.promise;
    });
    publisher.textStart({ partId: "part", stepId: "step" });
    publisher.textDelta("part", "one\n\n");
    const checkpointBarrier = publisher.captureBarrier();
    publisher.textDelta("part", "two\n\n");
    await enteredFirst.promise;
    let checkpointWritten = false;
    const checkpoint = checkpointBarrier.then((result) =>
      result.map(() => {
        checkpointWritten = true;
      }),
    );
    expect(checkpointWritten).toBe(false);
    first.resolve(Result.ok(undefined));
    await checkpoint;
    await enteredSecond.promise;
    expect(checkpointWritten).toBe(true);
    second.resolve(Result.ok(undefined));
    await publisher.captureBarrier();
  });

  test("failed publication prevents WAL success and successful terminalization", async () => {
    const failure = new NativeOutputPublishFailed({ message: "transport unavailable" });
    const attempted: NativeOutputEvent[] = [];
    const { publisher } = fixture("paragraph", async (event) => {
      attempted.push(event);
      return Result.err(failure);
    });
    publisher.textStart({ partId: "part", stepId: "step" });
    publisher.textDelta("part", "one\n\n");
    const checkpoint = await publisher.captureBarrier();
    let writes = 0;
    checkpoint.map(() => {
      writes += 1;
    });
    const terminal = await publisher.terminal("complete");
    terminal.map(() => {
      writes += 1;
    });
    expect(writes).toBe(0);
    expect(terminal.isErr()).toBe(true);
    expect(attempted.map((event) => event.payload.type)).toEqual(["text"]);
  });
});

test("recovery publishes a suffix reset and resumes checkpoint ordinals and display ordering", async () => {
  const old = fixture("paragraph");
  old.publisher.textStart({ partId: "safe", stepId: "step-1" });
  old.publisher.textDelta("safe", "retained\n\n");
  old.publisher.textEnd("safe");
  const checkpoint = old.publisher.captureCheckpoint();
  old.publisher.textStart({ partId: "discard", stepId: "step-2" });
  old.publisher.textDelta("discard", "abandoned\n\n");
  await old.publisher.captureBarrier();
  const recoveredEvents: NativeOutputEvent[] = [];
  const recovered = createNativeOutputPublisher({
    threadId: "thread",
    turnId: "turn",
    generation: 1,
    requestId: "request",
    attemptId: "attempt-2",
    previousAttemptId: "attempt-1",
    recoveryFrontier: checkpoint.frontier,
    mode: "paragraph",
    publish: async (event) => {
      recoveredEvents.push(event);
      return Result.ok(undefined);
    },
  });
  recovered.textStart({ partId: "new", stepId: "step-3" });
  recovered.textDelta("new", "recovered\n\n");
  await recovered.captureBarrier();
  expect(recoveredEvents[0]?.payload).toEqual({
    type: "reset",
    previousAttemptId: "attempt-1",
    retainThroughOrdinal: checkpoint.frontier.ordinal,
  });
  expect(recoveredEvents[0]?.ordinal).toBe(checkpoint.frontier.ordinal + 1);
  expect(texts(recoveredEvents)[0]?.position).toBe(checkpoint.frontier.position + 1);
  expect(recovered.captureCheckpoint().frontier.ordinal).toBe(checkpoint.frontier.ordinal + 2);
});

test("attachments share the output publication barrier and stop at terminal", async () => {
  const { publisher, events } = fixture("paragraph");
  publisher.activity({ activityId: "tool", stepId: "current-step", kind: "tool", state: "start" });
  expect(publisher.currentStepId()).toBe("current-step");
  const resource = {
    stepId: publisher.currentStepId(),
    resourceId: "upload",
    filename: "report.txt",
    mediaType: "text/plain",
    size: 5,
  };
  (await publisher.resource(resource)).unwrap();
  expect(publisher.captureCheckpoint().frontier).toEqual({ ordinal: 2, position: 2 });
  expect(events[1]!.payload).toMatchObject({
    type: "resource",
    resourceId: "upload",
    stepId: "current-step",
  });
  (await publisher.terminal("complete")).unwrap();
  expect((await publisher.resource(resource)).isErr()).toBe(true);
  expect(events).toHaveLength(3);
});
