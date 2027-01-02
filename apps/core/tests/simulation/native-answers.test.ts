import { afterEach, expect, test } from "bun:test";
import { RecordedChooser } from "./engine/decisions";
import { Simulation } from "./engine/simulation";
import { SimulatedModel, type ModelCall } from "./models/language-model";
import type { AuthoritativeHistory } from "./models/native-history";
import { SimulatedRedis } from "./models/redis";
import { AgentAnswers } from "./scenarios/native/answers";
import { FileChecks } from "./scenarios/native/file-checks";
import { PromptChecks } from "./scenarios/native/prompt-checks";
import { NativeState, type Request } from "./scenarios/native/state";

const ID = "request-1";
const FAILURE = "Error: The answer breaks the rules";

const opened: NativeState[] = [];
afterEach(() => {
  for (const state of opened.splice(0)) state.close();
});

/** One request, what the model answered to it in each of its calls, and what its runs have published. */
function world(kind: "completed" | "failed" | "cancelled" | undefined, ...said: string[]) {
  const limits = { events: 100, eventsPerInstant: 100, virtualMs: 60_000 };
  const simulation = new Simulation(new RecordedChooser({}), limits);
  const redis = new SimulatedRedis(simulation);
  const model = new SimulatedModel(simulation, false);
  const state = new NativeState(
    simulation,
    {},
    model,
    redis,
    {} as AuthoritativeHistory,
    "/there-is-no-database",
  );
  opened.push(state);
  const outcome = kind && { kind };
  const request = { id: ID, requestId: ID, queue: "prompt", inputs: ["ask-1"], outcome };
  state.requests.set(ID, request as unknown as Request);
  for (const answer of said)
    model.calls.push({ deliveryId: ID, answer, inputs: ["ask-1"] } as unknown as ModelCall);
  const send = (...command: [string, ...string[]]): void =>
    redis.receive({ name: "test" }, [command], () => undefined);
  const answers = new AgentAnswers(state, model);
  return {
    agrees: (shown: string, answer: string) => answers.agreesWith(ID, { state: shown, answer }),
    tell(shown: "running" | "failed" | "cancelled", key = ID) {
      const fields = ["type", "evt.request.lifecycle.changed", "key", key];
      const data = JSON.stringify({ json: { state: shown } });
      send("XADD", redis.streamKey("evt.request"), "*", ...fields, "data", data);
    },
  };
}

test("a stopped answer may be the error of its run only when that run has told that it failed", () => {
  const failed = world("cancelled", "read ask-1");
  failed.tell("running");
  failed.tell("failed");
  failed.tell("running", "request-2");
  expect(failed.agrees("canceled", FAILURE)).toBe(true);
  expect(failed.agrees("canceled", "something else")).toBe(false);

  const stopped = world("cancelled", "read ask-1");
  stopped.tell("running");
  stopped.tell("failed", "request-2");
  expect(stopped.agrees("canceled", FAILURE)).toBe(false);
  stopped.tell("cancelled");
  expect(stopped.agrees("canceled", FAILURE)).toBe(false);

  const begunAgain = world("cancelled", "read ask-1");
  begunAgain.tell("failed");
  begunAgain.tell("running");
  expect(begunAgain.agrees("canceled", FAILURE)).toBe(false);

  const completed = world("completed", "read ask-1");
  completed.tell("failed");
  expect(completed.agrees("canceled", FAILURE)).toBe(false);
});

function afterRestart(reason: "news" | "length" | "none") {
  const simulation = new Simulation(new RecordedChooser({}), {
    events: 100,
    eventsPerInstant: 100,
    virtualMs: 60_000,
  });
  const answer = "read ask-1";
  const first = {
    deliveryId: ID,
    generation: 1,
    inputs: ["ask-1"],
    results: [],
    answered: new Set<string>(),
    answers: [],
    texts: [],
    answer,
    complete: true,
  } as unknown as ModelCall;
  const answered = { answered: new Set(["ask-1"]), answers: [answer] };
  const second = {
    ...first,
    ...(reason === "news" ? answered : {}),
    answer: reason === "news" ? "job report" : answer,
    isTooLong: reason === "length",
    complete: reason !== "news",
  };
  const resumed = { ...first, ...answered, generation: 2, complete: false };
  const calls = reason === "none" ? [first, resumed] : [first, second, resumed];
  const state = { simulation, requests: new Map(), model: { calls } } as unknown as NativeState;
  return new PromptChecks(state, (call) => reason === "news" && call === second);
}

test("a restart can continue a job report about a question already answered", () => {
  afterRestart("news").check();
});

test("a length-limited answer can have the same words as an earlier whole answer", () => {
  afterRestart("length").check();
});

test("a restart alone cannot ask the model to repeat a complete answer", () => {
  expect(() => afterRestart("none").check()).toThrow("has an answer to each");
});

test("an interrupted file can roll back, but its successful retry must appear", () => {
  const file = "for-ask-1.pdf";
  const filesInPlace = new Map([[file, "first"]]);
  const state = {
    simulation: new Simulation(new RecordedChooser({}), {
      events: 100,
      eventsPerInstant: 100,
      virtualMs: 60_000,
    }),
    lostOutputs: new Set<string>(),
    model: {
      begunFiles: [file, file],
      filesInPlace,
      calls: [{ prompted: [{ id: "first", isInterrupted: true }] }],
    },
    history: {
      inputs: [{ text: "ask-1", turnId: "turn", requestId: ID }],
      thread: () => ({ deleted: false }),
      latest: () => ({
        turns: [{ id: "turn", state: "complete", answer: "read ask-1", files: [] }],
      }),
    },
  } as unknown as NativeState;
  const check = new FileChecks(state);
  check.check();
  filesInPlace.set(file, "retry");
  expect(() => check.check()).toThrow("has for-ask-1.pdf 0 times");
});
