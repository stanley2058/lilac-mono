import { expect, test } from "bun:test";
import { createRunSpeedTracker } from "./run-speed";

function fixture() {
  const clock = { now: 1_000 };
  return { clock, tracker: createRunSpeedTracker(() => clock.now) };
}

test("ttft runs from the request send to the first model output", () => {
  const { clock, tracker } = fixture();
  tracker.requestSent();
  clock.now += 800;
  tracker.modelOutput();
  clock.now += 200;
  tracker.modelOutput();
  expect(tracker.measure(undefined).ttftMs).toBe(800);
});

test("a retry measures ttft from its own send and tps from the first send", () => {
  const { clock, tracker } = fixture();
  tracker.requestSent();
  clock.now += 3_000; // the first attempt fails without output
  tracker.requestSent();
  clock.now += 1_000;
  tracker.modelOutput();
  tracker.turnEnded();
  expect(tracker.measure(200)).toEqual({ ttftMs: 1_000, tokensPerSecond: 50 });
});

test("tps excludes overlapping tool calls and async tool waits", () => {
  const { clock, tracker } = fixture();
  tracker.requestSent();
  clock.now += 1_000;
  tracker.modelOutput();
  clock.now += 1_000;
  tracker.turnEnded();
  tracker.toolStarted("a");
  clock.now += 2_000;
  tracker.toolStarted("b");
  clock.now += 2_000;
  tracker.toolEnded("a");
  clock.now += 1_000;
  tracker.toolEnded("b");
  tracker.enterIdleWait();
  clock.now += 60_000; // deferred subagent
  tracker.resume();
  tracker.requestSent();
  clock.now += 2_000;
  tracker.modelOutput();
  tracker.turnEnded();
  tracker.resume();

  // 69s wall since the first send, 65s of tools and waits.
  expect(tracker.measure(400)).toEqual({ ttftMs: 1_000, tokensPerSecond: 100 });
});

test("tps ignores waits after the last turn ended", () => {
  const { clock, tracker } = fixture();
  tracker.requestSent();
  clock.now += 2_000;
  tracker.modelOutput();
  tracker.turnEnded();
  tracker.enterIdleWait();
  clock.now += 10_000;
  tracker.resume();
  expect(tracker.measure(100).tokensPerSecond).toBe(50);
});

test("a run without model output reports no speed", () => {
  const { tracker } = fixture();
  tracker.requestSent();
  tracker.turnEnded();
  expect(tracker.measure(10)).toEqual({ ttftMs: null, tokensPerSecond: null });
});
