import { Database } from "bun:sqlite";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type Redis from "ioredis";
import { readCase } from "./engine/case-file";
import { RecordedChooser, type Decisions } from "./engine/decisions";
import { explore } from "./engine/explore";
import { running } from "./engine/globals";
import { SimulatedProcess } from "./engine/process";
import { runCase, type Scenario, type World } from "./engine/run-case";
import { Generation, Simulation } from "./engine/simulation";
import { SimulatedRedis } from "./models/redis";
import { createSimulatedRedisClient } from "./models/redis-client";
import { StoredRows, watchDatabase } from "./models/sqlite-rows";
import { loadProduction } from "./production";
import { scenarioNamed } from "./scenarios";

const REGRESSIONS = path.join(import.meta.dir, "regressions");
const DAY_MS = 24 * 60 * 60_000;
/** A busy host makes the CPU work of a case several times slower. */
const CASE_TIMEOUT_MS = 60_000;
setDefaultTimeout(CASE_TIMEOUT_MS);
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

  test("a crash between events lets pending callbacks unwind before the next clock tick", async () => {
    const seen: number[] = [];
    const scenario = scenarioOf((simulation) => {
      const process = new SimulatedProcess(simulation, "core", (generation) => {
        if (generation.number !== 1) return;
        const end = Promise.withResolvers<void>();
        generation.onEnd(end.resolve);
        running.run(generation, () => {
          seen.push(Date.now());
          void end.promise.then(() => seen.push(Date.now()));
        });
      });
      process.startAfter(0);
      return { processes: [process], outstanding: () => (process.starts < 2 ? ["restart"] : []) };
    });
    const result = await run(scenario, { "crash:core@core starts (1)": 100 });
    expect(result.outcome).toEqual({ kind: "passed" });
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(seen[0]);
    expect(result.virtualMs).toBe(100);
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

  describe("a process that is late runs its timers as Bun does", () => {
    type Program = {
      readonly generation: Generation;
      readonly say: (word: string) => void;
      /** Something reaches the process over a connection. */
      readonly arrives: (name: string, at: number, then?: () => void) => void;
    };

    async function said(start: (program: Program) => void): Promise<string> {
      const words: string[] = [];
      const scenario = scenarioOf((simulation) => {
        const boot = (generation: Generation): void => {
          const say = (word: string): void => void words.push(word);
          const arrives = (name: string, at: number, then = () => {}): void => {
            const receive = (): void => {
              say(name);
              then();
            };
            simulation.schedule({
              id: `sends ${name}`,
              at,
              owner: undefined,
              run: () => generation.deliver(name, "<", "message", receive),
            });
          };
          generation.task("program", async () => start({ generation, say, arrives }));
        };
        const process = new SimulatedProcess(simulation, "core", boot);
        process.startAfter(0);
        return {
          processes: [process],
          outstanding: () => (simulation.idle ? [] : ["the program"]),
        };
      });
      const { outcome } = await run(scenario);
      expect(outcome).toEqual({ kind: "passed" });
      return words.join(" ");
    }

    test("by the time at which they are due, and else in the order in which they were set", async () => {
      const order = await said(({ generation, say }) => {
        for (const ms of [80, 20, 50]) setTimeout(say, ms, `${ms}`);
        setTimeout(say, 50, "50-again");
        generation.spend(10);
        setTimeout(say, 40, "50-set-later");
        generation.spend(110);
      });
      expect(order).toBe("20 50 50-again 50-set-later 80");
    });

    test("an interval once, and then from the start of its callback", async () => {
      const order = await said(({ generation, say }) => {
        let left = 2;
        const interval = setInterval(() => {
          say("interval");
          left -= 1;
          if (left === 0) return clearInterval(interval);
          setTimeout(say, 29, "before");
          setTimeout(say, 31, "after");
          generation.spend(20);
        }, 30);
        for (const ms of [70, 20, 40]) setTimeout(say, ms, `${ms}`);
        generation.spend(120);
      });
      expect(order).toBe("20 interval 40 70 before interval after");
    });

    test("with all microtasks between two of them", async () => {
      const order = await said(({ generation, say }) => {
        for (const [name, ms] of [
          ["b", 30],
          ["a", 20],
        ] as const) {
          setTimeout(() => {
            say(name);
            queueMicrotask(() => {
              say(`${name}1`);
              void Promise.resolve().then(() => say(`${name}2`));
            });
          }, ms);
        }
        generation.spend(100);
      });
      expect(order).toBe("a a1 a2 b b1 b2");
    });

    test("those that one of them sets after all that were due", async () => {
      const order = await said(({ generation, say }) => {
        setTimeout(say, 90, "b");
        setTimeout(() => {
          say("a");
          setTimeout(say, 1, "new");
          generation.spend(50);
        }, 20);
        generation.spend(100);
      });
      expect(order).toBe("a b new");
    });

    test("before what has arrived, after a turn that was no timer or a pause", async () => {
      const busy = await said(({ generation, say, arrives }) => {
        arrives("first", 10, () => generation.spend(100));
        arrives("second", 15);
        for (const ms of [50, 20]) setTimeout(say, ms, `${ms}`);
      });
      const paused = await said(({ generation, say, arrives }) => {
        arrives("message", 15);
        for (const ms of [50, 20]) setTimeout(say, ms, `${ms}`);
        generation.pause(100);
      });
      expect([busy, paused]).toEqual(["first 20 50 second", "20 50 message"]);
    });

    test("after what has arrived, if they fell due while a timer kept the process busy", async () => {
      const order = await said(({ generation, say, arrives }) => {
        setTimeout(say, 150, "c");
        setTimeout(say, 30, "b");
        setTimeout(() => {
          say("a");
          generation.spend(100);
        }, 20);
        arrives("message", 110);
        generation.spend(100);
      });
      expect(order).toBe("a b message c");
    });
  });

  test("a process that is away when the faults stop has the whole recovery from its next start", async () => {
    const recovery = (steps: number) =>
      run(
        scenarioOf((simulation) => {
          let isDone = false;
          const process = new SimulatedProcess(simulation, "core", (generation) =>
            generation.task("work", async () => {
              for (let step = 0; step < steps; step += 1) {
                // test-wait-justification: the simulator's own clock, which takes no real time
                await Bun.sleep(100);
              }
              isDone = true;
            }),
          );
          process.startAfter(0);
          return {
            processes: [process],
            afterFaults() {
              isDone = false;
              process.restart(10_000);
            },
            outstanding: () => (isDone ? [] : ["work"]),
          };
        }),
      );
    expect(await recovery(9)).toMatchObject({ outcome: { kind: "passed" }, virtualMs: 11_800 });
    expect(await recovery(20)).toMatchObject({
      outcome: { kind: "violation", violation: { invariant: "recovery" } },
    });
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

  test("a case does not see where the user of the host keeps settings", async () => {
    const { XDG_CONFIG_HOME } = process.env;
    process.env.XDG_CONFIG_HOME = "/home/somebody/settings";
    let seen: string | undefined = "nothing yet";
    const scenario = scenarioOf((simulation) => {
      const process = new SimulatedProcess(simulation, "core", (generation) =>
        generation.task("work", async () => {
          seen = globalThis.process.env.XDG_CONFIG_HOME;
        }),
      );
      process.startAfter(0);
      return { processes: [process], outstanding: () => (seen === undefined ? [] : ["work"]) };
    });
    try {
      await run(scenario);
      expect(seen).toBeUndefined();
      expect(process.env.XDG_CONFIG_HOME).toBe("/home/somebody/settings");
    } finally {
      if (XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = XDG_CONFIG_HOME;
    }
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

describe("the checks after a poll of Redis that finds nothing", () => {
  /** Core polls a stream and does `act` between two polls. Returns after which events the checks ran. */
  async function checkedAfter(
    act: (redis: Redis, directory: string) => unknown,
    change: (simulation: Simulation, directory: string) => Partial<World> = () => ({}),
  ): Promise<readonly string[]> {
    const checked: string[] = [];
    let isDone = false;
    const result = await run(
      scenarioOf((simulation, directory) => {
        const server = new SimulatedRedis(simulation);
        const process = new SimulatedProcess(simulation, "core", (generation) =>
          generation.task("poll", async () => {
            const label = (id: string) => id;
            const options = { generation, server, label, resend: false } as const;
            const redis = createSimulatedRedisClient(options);
            const poll = () => redis.xread("COUNT", 1, "STREAMS", "events", "0");
            await poll();
            await poll();
            await act(redis, directory);
            await poll();
            isDone = true;
          }),
        );
        process.startAfter(0);
        return {
          processes: [process],
          check: () => void checked.push(simulation.event!.replace(/^core#1>redis\S*?\./u, "")),
          outstanding: () => (isDone ? [] : ["polls"]),
          ...change(simulation, directory),
        };
      }),
    );
    expect(result.outcome).toEqual({ kind: "passed" });
    return checked;
  }

  test("do not run again at the same instant", async () => {
    expect(await checkedAfter(() => {})).toEqual(["core starts (1)"]);
  });

  test("run when time has passed", async () => {
    // test-wait-justification: the simulator's own clock, which takes no real time
    const checked = await checkedAfter(() => Bun.sleep(5));
    expect(checked).toEqual(["core starts (1)", "core#1/sleep(5)"]);
  });

  test("run when something has changed", async () => {
    const checked = await checkedAfter((redis) => redis.xadd("events", "*", "text", "new"));
    expect(checked).toEqual([
      "core starts (1)",
      "xread(events)~2 answered",
      "xadd(events) executed",
      "xadd(events) answered",
      "xread(events)~3 executed",
      "xread(events)~3 answered",
    ]);
  });

  test("run when Core has written a row after its poll", async () => {
    const checked = await checkedAfter(
      (_, directory) => {
        using database = new Database(path.join(directory, "rows.db"));
        database.run("INSERT INTO rows VALUES ('new')");
      },
      (simulation, directory) => {
        const file = path.join(directory, "rows.db");
        const database = new Database(file);
        database.run("CREATE TABLE rows (text TEXT)");
        watchDatabase(simulation, database);
        return { close: () => database.close() };
      },
    );
    expect(checked).toEqual(["core starts (1)", "xread(events)~2 answered"]);
  });

  test("run when the case expects more than before", async () => {
    let isProbing = false;
    let hasSeen = false;
    await checkedAfter(
      async (redis) => {
        while (!hasSeen) await redis.xread("COUNT", 1, "STREAMS", "events", "0");
      },
      () => ({
        probe: () => void (isProbing = true),
        check: () => void (hasSeen = isProbing),
        outstanding: () => (isProbing && !hasSeen ? ["the probe"] : []),
      }),
    );
    expect(hasSeen).toBe(true);
  });
});

test("a check reads the rows again once it has let a life act", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "lilac-stored-rows-"));
  const file = path.join(directory, "rows.db");
  try {
    using database = new Database(file, { create: true });
    database.run("CREATE TABLE rows (text TEXT)");
    const write = (text: string) => database.run("INSERT INTO rows VALUES (?)", [text]);
    const limits = { events: 10, eventsPerInstant: 10, virtualMs: DAY_MS };
    const simulation = new Simulation(new RecordedChooser({}), limits);
    const life = new Generation(simulation, "core", 1);
    life.onEnd(() => void write("end"));
    const stored = new StoredRows(simulation, file, "rows");
    const read = () =>
      stored.read<{ text: string }>("SELECT text FROM rows").map(({ text }) => text);

    write("before");
    simulation.observe(() => {
      expect(read()).toEqual(["before"]);
      running.run(life, () => void write("life"));
      expect(read()).toEqual(["before", "life"]);
    });
    write("between");
    expect(read()).toEqual(["before", "life", "between"]);
    simulation.observe(() => {
      expect(read()).toEqual(["before", "life", "between"]);
      life.end();
      expect(read()).toEqual(["before", "life", "between", "end"]);
    });
    stored.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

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
