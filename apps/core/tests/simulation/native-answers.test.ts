import { afterEach, expect, test } from "bun:test";
import { RecordedChooser } from "./engine/decisions";
import { Simulation } from "./engine/simulation";
import { SimulatedModel, type ModelCall } from "./models/language-model";
import type { AuthoritativeHistory } from "./models/native-history";
import { SimulatedRedis } from "./models/redis";
import { AgentAnswers } from "./scenarios/native/answers";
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
