import { expect, test } from "bun:test";
import { causeOf } from "./campaign/cause";
import { combined, Corpus, nearbyParameters } from "./campaign/corpus";
import { kindOf, statesOf } from "./campaign/features";
import type { CaseReport, RecordedDecisions } from "./campaign/protocol";
import { AvoidingChooser, RecordedChooser, seededRandom, type Domain } from "./engine/decisions";
import { scenarioNamed } from "./scenarios";

function reportOf(features: readonly number[], decisions: RecordedDecisions): CaseReport {
  return {
    parameters: { messages: 1 },
    decisions,
    outcome: { kind: "passed" },
    traceHash: "",
    events: 0,
    virtualMs: 0,
    hostMs: 0,
    crashes: 0,
    features,
  };
}

const decided = (count: number, name = "crash:a"): RecordedDecisions =>
  Object.fromEntries(Array.from({ length: count }, (_, index) => [`${name}${index}`, 1]));

test("an event is known by what happened, not by its names, numbers and texts", () => {
  expect(kindOf('core#1>redis/3.begin-invocation(evt.adapter 17-0)~2 = ["invoke","1"]')).toBe(
    "core#>redis/.begin-invocation(evt.adapter) = invoke",
  );
  expect(kindOf('core#1>tool.channel-1/message-1 = "channel-1/message-1 is done"')).toBe(
    "core#>tool.channel-/message- = ",
  );
  expect(
    kindOf("core#2 model reads channel-1/message-1 channel-1/message-2 and 0 tool results"),
  ).toBe(kindOf("core#1 model reads channel-2/message-3 and 4 tool results"));
  expect(kindOf("wfr:4e65d3fbe8ad6535681b:abb33533b177db60fba8:0 ended: failed")).toBe(
    "wfr::: ended: failed",
  );
});

test("a case is known by the states that it reached and by what its faults met", () => {
  const trace = [
    "0 core#1>a.x answered",
    "0 core#1 crashes",
    "5 core#1/poll(250) dropped, its instance has ended",
    "9 core#2 logs late",
  ];
  const states = statesOf({ trace, decisions: { "net:core#1>a.x": "refused" }, reported: ["one"] });
  for (const state of [
    "reports one",
    "decides net core#>a.x refused",
    "crash at core#>a.x answered",
    "core# logs late since crash",
  ]) {
    expect([...states]).toContain(state);
  }
  expect([...states]).toContain("crash cuts off core#/poll() dropped, its instance has ended");
});

test("the corpus keeps one example of each feature and picks the rare ones", () => {
  const corpus = new Corpus();
  corpus.add(reportOf([1, 2], decided(10)));
  corpus.add(reportOf([1, 3], decided(8)));
  expect(corpus.size).toBe(2);
  corpus.add(reportOf([1, 2], decided(2)));
  expect(corpus.save().entries.map(({ features }) => features)).toEqual([[3], [1, 2]]);
  corpus.add(reportOf([3], decided(1)), "known");
  expect(corpus.size).toBe(2);

  for (let time = 0; time < 200; time += 1) corpus.add(reportOf([1, 2], decided(2)));
  const random = seededRandom(1);
  const picked = Array.from({ length: 100 }, () => corpus.pick(random).features);
  expect(picked.filter(([feature]) => feature === 3).length).toBeGreaterThan(90);

  const loaded = new Corpus(JSON.parse(JSON.stringify(corpus.save())));
  expect(loaded.save()).toEqual(corpus.save());
  expect(loaded.pick(seededRandom(2))).toEqual(corpus.pick(seededRandom(2)));
});

test("a mix of two cases has all of the first, and its parameters are ones that the scenario draws", () => {
  const first = { "crash:a": 1, "net:b": "refused" };
  const second = { "crash:a": 2, "pause:c": 3, "pause:d": 4 };
  for (let seed = 0; seed < 20; seed += 1) {
    const mixed = combined(first, second, seededRandom(seed));
    expect(mixed).toMatchObject(first);
    expect("pause:c" in mixed).toBe("pause:d" in mixed);
  }
  const scenario = scenarioNamed("workflow");
  const start = scenario.parameters(seededRandom(1));
  for (let seed = 0; seed < 50; seed += 1) {
    const near = nearbyParameters(scenario, start, seededRandom(seed));
    expect(near).not.toEqual(start);
    if (near.plan === "reply" || near.redis === "outages") expect(near.adapter).toBe("up");
  }
});

test("a known failure loses its last condition, and other decisions stay", () => {
  const domain: Domain = [0, 1];
  const wanted = new RecordedChooser({ "crash:core#1": 1, "pause:core#2": 1, "crash:tab#1": 1 });
  const chooser = new AvoidingChooser(wanted, [["crash:core#", "pause:core#"]]);
  const keys = ["crash:core#1", "crash:tab#1", "pause:core#2"];
  expect(keys.map((key) => chooser.choose(key, domain))).toEqual([1, 1, 0]);
});

test("a cause is the last fault and the unusual logs after it", () => {
  const trace = [
    "0 core#1 logs early",
    "1 core#1 stands still for 5 ms",
    "2 core#1 logs usual",
    "3 core#1 logs lost 12 entries",
  ];
  const isRoutine = (kind: string): boolean => kind.endsWith("usual");
  expect(causeOf({ decisions: {}, trace }, isRoutine)).toBe(
    "after a silence, with the logs lost entries",
  );
  expect(causeOf({ decisions: { "net:a": "refused" }, trace: [] }, isRoutine)).toBe(
    "after a command that is refused",
  );
  expect(causeOf({ decisions: { "gap:a": 1 }, trace: [] }, isRoutine)).toBe("after no fault");
});
