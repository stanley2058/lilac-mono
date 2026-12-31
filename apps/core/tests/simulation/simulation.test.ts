import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { readCase } from "./engine/case-file";
import { RecordedChooser, SeededChooser, seededRandom, type Decisions } from "./engine/decisions";
import { explore } from "./engine/explore";
import { SimulatedProcess } from "./engine/process";
import { runCase, type Scenario, type World } from "./engine/run-case";
import type { Generation, Simulation } from "./engine/simulation";
import { loadProduction } from "./production";
import { scenarioNamed, scenarioNames } from "./scenarios";

const REGRESSIONS = path.join(import.meta.dir, "regressions");
const DAY_MS = 24 * 60 * 60_000;
/** A busy host makes the CPU work of a case several times slower. */
const CASE_TIMEOUT_MS = 60_000;
const production = await loadProduction();

function scenarioOf(
  create: (simulation: Simulation, directory: string) => Partial<World>,
): Scenario {
  return {
    name: "test",
    limits: { events: 1_000, eventsPerInstant: 100, virtualMs: 2 * DAY_MS },
    recoveryMs: 1_000,
    rates: {},
    parameters: () => ({}),
    exhaustive: [],
    simpler: () => [],
    create: ({ simulation, directory }) =>
      Promise.resolve({
        processes: [],
        submitted: true,
        afterFaults() {},
        check() {},
        outstanding: () => [],
        probe() {},
        close() {},
        ...create(simulation, directory),
      }),
  };
}

function run(scenario: Scenario, decisions: Decisions = {}) {
  const chooser = new RecordedChooser(decisions);
  return runCase({ scenario, production, parameters: {}, chooser, sharedHost: true });
}

describe("simulated lifetimes", () => {
  /** Core writes a row, sends a command, and writes a second row once it has the answer. */
  function writer() {
    const rows: string[] = [];
    const executed: number[] = [];
    let cleanups = 0;
    const scenario = scenarioOf((simulation, directory) => {
      let done = false;
      const boot = (generation: Generation): void => {
        generation.task("work", async () => {
          const database = new Database(path.join(directory, "rows.db"));
          generation.onEnd(() => database.close());
          database.run("CREATE TABLE IF NOT EXISTS rows (text TEXT)");
          const write = (text: string) => database.run("INSERT INTO rows VALUES (?)", [text]);
          try {
            write(`${generation.id} before`);
            await generation.call("peer", "work", () => executed.push(generation.number));
            write(`${generation.id} after`);
            done = true;
          } finally {
            cleanups += 1;
          }
        });
      };
      const process = new SimulatedProcess(simulation, "core", boot);
      process.startAfter(0);
      return {
        processes: [process],
        outstanding: () => (done && simulation.idle ? [] : ["work"]),
        close() {
          const database = new Database(path.join(directory, "rows.db"));
          const all = database.query<{ text: string }, []>("SELECT text FROM rows").all();
          rows.push(...all.map(({ text }) => text));
          database.close();
        },
      };
    });
    return { scenario, rows, executed, cleanups: () => cleanups };
  }

  test("a crashed instance writes nothing more, even when its answer arrives", async () => {
    const { scenario, rows, executed, cleanups } = writer();
    const result = await run(scenario, {
      "reply:core#1>peer.work": 700,
      "crash:core@core#1>peer.work executed": 100,
    });
    expect(result.outcome).toEqual({ kind: "passed" });
    expect(executed).toEqual([1, 2]);
    expect(rows).toEqual(["core#1 before", "core#2 before", "core#2 after"]);
    expect(cleanups()).toBe(1);
    expect(result.trace).toContain("700 core#1>peer.work answered dropped, its instance has ended");
  });

  test("a command that was sent before the crash still takes effect", async () => {
    const sent = { "send:core#1>peer.work": 700, "crash:core@core starts (1)": 100 };
    const delivered = writer();
    await run(delivered.scenario, sent);
    expect(delivered.executed).toEqual([2, 1]);
    const lost = writer();
    await run(lost.scenario, { ...sent, "unsent:core#1>peer.work": "unsent" });
    expect(lost.executed).toEqual([2]);
  });

  test("commands on every connection are sent again after an outage, or fail when it is long", async () => {
    const play = async (duration: number) => {
      const events: string[] = [];
      const scenario = scenarioOf((simulation) => {
        let open = 3;
        const boot = (generation: Generation): void => {
          for (const link of ["peer", "peer/2", "other"]) {
            generation.task(link, async () => {
              const { answer } = generation.exchange<string>(link, "work", (reply) => {
                events.push(`${simulation.now} ${link} has it`);
                reply({ value: "done" });
              });
              const end = await answer.catch(() => "failed");
              events.push(`${simulation.now} ${link} ${end}`);
              open -= 1;
            });
          }
        };
        const outages = { service: "peer", durations: [0, duration], patienceMs: 500 } as const;
        const process = new SimulatedProcess(simulation, "core", boot, outages);
        process.startAfter(0);
        return { processes: [process], outstanding: () => (open > 0 ? ["work"] : []) };
      });
      // The first command has its effect, and its answer is lost. The second one is still on its way.
      const result = await run(scenario, {
        "send:core#1>peer/2.work": 40,
        "outage:core@core#1>peer.work executed": duration,
      });
      expect(result.outcome).toEqual({ kind: "passed" });
      return events;
    };
    const before = ["0 peer has it", "0 other has it", "0 other done"];
    const after = ["100 peer has it", "100 peer/2 has it", "100 peer done", "100 peer/2 done"];
    expect(await play(100)).toEqual([...before, ...after]);
    expect(await play(900)).toEqual([...before, "500 peer failed", "500 peer/2 failed"]);
  });

  test("a pause keeps the order of a connection", async () => {
    const received: string[] = [];
    const scenario = scenarioOf((simulation) => {
      const boot = (generation: Generation): void => {
        for (const [index, message] of ["first", "second"].entries()) {
          simulation.schedule({
            id: `sends ${message}`,
            at: index,
            owner: undefined,
            run: () => generation.deliver("peer", "<", message, () => void received.push(message)),
          });
        }
        simulation.schedule({
          id: "pauses",
          at: 0,
          owner: undefined,
          priority: -1,
          run: () => generation.pause(100),
        });
      };
      const process = new SimulatedProcess(simulation, "core", boot);
      process.startAfter(0);
      return {
        processes: [process],
        outstanding: () => (received.length < 2 ? ["a message"] : []),
      };
    });
    const { outcome } = await run(scenario, { "order:core#1<peer.second<": -1 });
    expect(outcome).toEqual({ kind: "passed" });
    expect(received).toEqual(["first", "second"]);
  });

  test("a wait that nothing can end is reported", async () => {
    const result = await run(
      scenarioOf((simulation) => {
        const process = new SimulatedProcess(simulation, "core", (generation) =>
          generation.task("stuck", () => new Promise(() => {})),
        );
        process.startAfter(0);
        return { processes: [process], outstanding: () => ["work"] };
      }),
    );
    expect(result.outcome).toMatchObject({
      kind: "violation",
      violation: { invariant: "progress" },
    });
  });

  test("a host operation that the driver does not control is a defect", async () => {
    const result = await run(
      scenarioOf((simulation) => {
        const process = new SimulatedProcess(simulation, "core", (generation) =>
          generation.task("reads a pipe", async () => {
            const child = Bun.spawn(["sh", "-c", "sleep 0.001"]);
            await child.exited;
          }),
        );
        process.startAfter(0);
        return { processes: [process], outstanding: () => ["work"] };
      }),
    );
    expect(result.outcome).toMatchObject({ kind: "defect" });
  });

  test("a day without work passes in one step", async () => {
    const seen: number[] = [];
    const result = await run(
      scenarioOf((simulation) => {
        const process = new SimulatedProcess(simulation, "core", (generation) =>
          generation.task("sleep", async () => {
            seen.push(Date.now(), performance.now());
            // test-wait-justification: the simulator's own clock, which takes no real time
            await Bun.sleep(DAY_MS);
            seen.push(Date.now(), performance.now());
          }),
        );
        process.startAfter(0);
        return { processes: [process], outstanding: () => (seen.length === 4 ? [] : ["sleep"]) };
      }),
    );
    expect(result).toMatchObject({ outcome: { kind: "passed" }, events: 2, virtualMs: DAY_MS });
    expect(seen[2]! - seen[0]!).toBe(DAY_MS);
    expect(seen[3]! - seen[1]!).toBe(DAY_MS);
  });
});

/** Repeating a case shows the same for any seed. A case of `workers` takes up to half a minute, so it gets a short one. */
const REPEATED_SEEDS: Readonly<Record<string, readonly number[]>> = { workers: [11] };

test.each(
  scenarioNames().flatMap((name) =>
    (REPEATED_SEEDS[name] ?? [3, 4, 5]).map((seed) => [name, seed] as const),
  ),
)(
  "%s: seed %i gives the same events, and so do its decisions",
  async (name, seed) => {
    const scenario = scenarioNamed(name);
    const parameters = scenario.parameters(seededRandom(seed));
    const input = { scenario, production, parameters, sharedHost: true };
    // Bun fails a test for a rejection that nobody handles, and Core can end with one in these two ways.
    const rates = { ...scenario.rates, cut: [0], sqlite: [0] };
    const seeded = () => runCase({ ...input, chooser: new SeededChooser(seed, rates) });
    const first = await seeded();
    expect((await seeded()).trace).toEqual(first.trace);
    const chooser = new RecordedChooser(first.decisions);
    expect((await runCase({ ...input, chooser })).trace).toEqual(first.trace);
  },
  CASE_TIMEOUT_MS,
);

describe("publication", () => {
  const scenario = scenarioNamed("publication");

  test("no single fault loses or repeats a request", async () => {
    const parameters = { requests: 1, claimWait: "startup", recovery: "restart" };
    const failed = [];
    for await (const result of explore({
      scenario,
      production,
      parameters,
      deviations: 1,
      sharedHost: true,
    })) {
      if (result.outcome.kind !== "passed") failed.push([result.decisions, result.outcome]);
    }
    expect(failed).toEqual([]);
  });
});

test.each(await readdir(REGRESSIONS))(
  "%s does not fail again",
  async (file) => {
    const recorded = await readCase(path.join(REGRESSIONS, file));
    const result = await runCase({
      scenario: scenarioNamed(recorded.scenario),
      production,
      parameters: recorded.parameters,
      chooser: new RecordedChooser(recorded.decisions),
      sharedHost: true,
    });
    expect(result.outcome).toEqual({ kind: "passed" });
    expect(result.decisions).toEqual(recorded.decisions);
  },
  CASE_TIMEOUT_MS,
);
