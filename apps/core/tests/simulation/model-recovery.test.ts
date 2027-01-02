import { expect, it } from "bun:test";
import { plainText } from "./models/model-speech";
import type { ModelCall } from "./models/language-model";
import type { Exchange } from "./models/model-stream";
import type { SummaryCall } from "./models/model-summaries";
import { HistoryChecks } from "./scenarios/core/history-checks";
import { RetryChecks } from "./scenarios/core/retry-checks";
import type { RunRequest, RunState } from "./scenarios/core/state";

it("reports the output tokens of a long answer in the same units as the next prompt", () => {
  expect(plainText("x".repeat(9_901), 5_000).at(-1)).toMatchObject({
    usage: { inputTokens: { total: 5_000 }, outputTokens: { total: 2_476, text: 2_476 } },
  });
});

const generation = { id: "core#1" };
const deliveryId = "delivery";
const request = { requestId: "request", inputs: [] } as unknown as RunRequest;
const setup = { system: "", at: 0 };

function state(calls: ModelCall[], exchanges: Exchange[]): RunState {
  return {
    simulation: {
      disturbedUntil: 0,
      violation({ invariant, operation }: { invariant: string; operation: string }) {
        throw new Error(`${invariant}: ${operation}`);
      },
    },
    model: { conduct: { kind: "small" }, calls, summaries: [], exchanges },
    requests: new Map([[deliveryId, request]]),
  } as unknown as RunState;
}

it("compares tool results within one agent, even when recovery recreates it in the same tick", () => {
  const previous = {
    generation,
    deliveryId,
    setup,
    results: ["effect-1"],
    tokens: 1,
    inputs: [],
    texts: [],
    prompted: [],
  } as unknown as ModelCall;
  const recovered = { ...previous, setup: { ...setup }, results: [] };
  const calls = [previous, recovered];
  const history = new HistoryChecks(state(calls, []));
  history.check();
  calls.push({ ...recovered, results: ["effect-2"] }, recovered);
  expect(() => history.check()).toThrow("prompt-keeps-its-results");
});

it("does not count repeated compaction across agents, but catches it within one", () => {
  const call = {
    generation,
    deliveryId,
    setup,
    results: ["effect-1"],
    tokens: 1,
    inputs: [],
    texts: [],
    prompted: [],
    isCompacted: true,
  } as unknown as ModelCall;
  const modelState = state([call], []);
  const history = new HistoryChecks(modelState);
  history.check();
  const summary = { setup, transcript: "TOOL_RESULT effect id=effect-1:" } as SummaryCall;
  modelState.model.summaries.push({ ...summary, setup: { ...setup } });
  history.check();
  modelState.model.summaries.push(summary);
  expect(() => history.check()).toThrow("history-is-compacted-once");
});

function chunk(prompt: string, at: number, broken = false): Exchange {
  return {
    generation,
    deliveryId,
    setup,
    prompt,
    transcript: prompt,
    startedAt: at,
    endedAt: at,
    trouble: broken ? { name: "broken", isTransient: true, arrives: "as a break" } : undefined,
  } as unknown as Exchange;
}

it("charges a retry of a multi-part summary even when the first chunk succeeds each time", () => {
  const exchanges: Exchange[] = [];
  const retries = new RetryChecks(state([], exchanges));
  for (const at of [1, 2_001, 6_001, 14_001]) {
    exchanges.push(chunk("first", at), chunk("second", at, true));
    retries.check();
    expect(retries.mayFail(request)).toBe(at === 14_001);
  }
  exchanges.push(chunk("first", 30_001));
  expect(() => retries.check()).toThrow("too often");
});

it("checks the backoff when a broken summary restarts at a different chunk", () => {
  const exchanges = [chunk("first", 1), chunk("second", 1, true), chunk("first", 2)];
  expect(() => new RetryChecks(state([], exchanges)).check()).toThrow("too soon");
});
