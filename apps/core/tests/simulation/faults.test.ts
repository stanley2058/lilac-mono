import { Database, SQLiteError } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Decisions } from "./engine/decisions";
import { explore } from "./engine/explore";
import { play, playAll, type Play } from "./engine/play";
import { LifeEnded, type Generation } from "./engine/simulation";
import { splitStatements } from "./engine/sqlite-statements";
import { StoredDamage } from "./models/sqlite-damage";
import { loadProduction } from "./production";
import { publication } from "./scenarios/publication";

const production = await loadProduction();
/** As a module of production keeps it that has loaded before a case begins. */
const keptNow = Date.now;
const PASSED = { kind: "passed" } as const;
const HOUR_MS = 60 * 60_000;

function openRows(directory: string): Database {
  const database = new Database(path.join(directory, "rows.db"), { create: true });
  database.run("PRAGMA busy_timeout = 10000");
  database.run("PRAGMA journal_mode = WAL");
  database.run("CREATE TABLE IF NOT EXISTS rows (text TEXT)");
  return database;
}

function readRows(directory: string): string[] {
  const database = new Database(path.join(directory, "rows.db"));
  const rows = database.query<{ text: string }, []>("SELECT text FROM rows").all();
  database.close();
  return rows.map(({ text }) => text);
}

/** Core writes two rows that belong together, and tidies up in every way that production does. */
function pairWriter(isAtomic: boolean) {
  const seen = { rows: [] as string[], effects: [] as string[], refused: 0 };
  const life = async (generation: Generation, _: unknown, directory: string): Promise<void> => {
    const database = openRows(directory);
    const insert = database.query("INSERT INTO rows VALUES (?)");
    const write = () => {
      insert.run(`${generation.number} first`);
      insert.run(`${generation.number} second`);
    };
    const tidyUp = async (when: string): Promise<void> => {
      if (generation.alive) return;
      expect(Date.now()).toBeGreaterThan(0);
      try {
        insert.run(when);
      } catch (error) {
        expect(error).toBeInstanceOf(LifeEnded);
        seen.refused += 1;
      }
      void writeFile(path.join(directory, "tidy"), when).then(() => seen.effects.push("file"));
      setTimeout(() => seen.effects.push("timer"), 1);
      generation.exchange("peer", when, () => seen.effects.push("command"));
      // test-wait-justification: the simulator's own clock, which takes no real time
      await Bun.sleep(1);
      seen.effects.push("continued");
    };
    try {
      if (isAtomic) database.transaction(write).immediate();
      else write();
    } catch (error) {
      await tidyUp("catch");
      throw error;
    } finally {
      await tidyUp("finally");
    }
  };
  const create = (): Play => ({
    life,
    close(directory) {
      if (existsSync(path.join(directory, "tidy"))) seen.effects.push("file");
      seen.rows = readRows(directory);
    },
  });
  return { seen, input: { production, create } };
}

function isTorn(rows: readonly string[]): boolean {
  return rows.some((row) => {
    const [life, half] = row.split(" ");
    return !rows.includes(`${life} ${half === "first" ? "second" : "first"}`);
  });
}

describe("a life that is cut off inside an event", () => {
  test("keeps what it had committed, and nothing of an open transaction", async () => {
    const { seen, input } = pairWriter(true);
    const outcomes = new Set<string>();
    for await (const result of playAll(input, ["cut"])) {
      expect(result.outcome).toEqual(PASSED);
      expect(isTorn(seen.rows)).toBe(false);
      expect(seen.effects).toEqual([]);
      const [key, value] = Object.entries(result.decisions)[0] ?? ["", ""];
      if (key.includes("COMMIT")) outcomes.add(`${String(value).split("/")[0]}: ${seen.rows}`);
    }
    expect([...outcomes]).toEqual([
      "before: 2 first,2 second",
      "after: 1 first,1 second,2 first,2 second",
    ]);
    expect(seen.refused).toBeGreaterThan(0);
  });

  test("shows a transaction that is missing", async () => {
    const { seen, input } = pairWriter(false);
    let torn = 0;
    for await (const result of playAll(input, ["cut"])) {
      expect(result.outcome).toEqual(PASSED);
      if (isTorn(seen.rows)) torn += 1;
    }
    expect(torn).toBeGreaterThan(0);
  });

  test("leaves a file as the last finished operation did", async () => {
    const found: string[] = [];
    const life = async (generation: Generation, _: unknown, directory: string): Promise<void> => {
      const file = path.join(directory, "state");
      found.push(await readFile(file, "utf8").catch(() => "none"));
      await writeFile(`${file}.new`, String(generation.number));
      await rename(`${file}.new`, file);
      generation.note("renamed");
    };
    const input = { production, create: (): Play => ({ life }) };
    const cutAt = async (side: string): Promise<string | undefined> => {
      found.length = 0;
      const result = await play(input, { "cut:core#1!fs.rename": `${side}/100` });
      expect(result.outcome).toEqual(PASSED);
      expect(result.trace.filter((line) => line.endsWith("renamed"))).toHaveLength(1);
      return found[1];
    };
    expect(await cutAt("before")).toBe("none");
    expect(await cutAt("after")).toBe("1");
  });
});

describe("a database", () => {
  /** Writes a row once a second until five are there. The faults can stop before one of them. */
  async function write(decisions: Decisions, stopsBefore?: number) {
    const events: string[] = [];
    let rows: string[] = [];
    const life: Play["life"] = async (generation, simulation, directory) => {
      const database = openRows(directory);
      for (let index = 1; index <= 5; index += 1) {
        if (index === stopsBefore) simulation.stopFaults();
        const insert = database.transaction(() =>
          database.run("INSERT INTO rows VALUES (?)", [`${index}`]),
        );
        try {
          insert.immediate();
          events.push(`${generation.uptime()} wrote ${index}`);
        } catch (error) {
          if (!(error instanceof SQLiteError)) throw error;
          events.push(`${generation.uptime()} ${error.code} ${database.inTransaction}`);
        }
        // test-wait-justification: the simulator's own clock, which takes no real time
        await sleep(1_000);
      }
    };
    const close = (directory: string): void => void (rows = readRows(directory));
    const { outcome } = await play({ production, create: () => ({ life, close }) }, decisions);
    expect(outcome).toEqual(PASSED);
    return { events, rows };
  }
  const BEGIN = "sqlite:core#1!rows.db BEGIN~2";
  const COMMIT = "sqlite:core#1!rows.db COMMIT~2";

  test("a read-only handoff has no bytes to sync at commit", async () => {
    const events: string[] = [];
    const life: Play["life"] = async (_, __, directory) => {
      const db = openRows(directory);
      const read = db.transaction(() => db.query("SELECT * FROM rows").all());
      read.immediate();
      events.push("read");
      const insert = db.transaction(() => db.run("INSERT INTO rows VALUES ('next')"));
      try {
        insert.immediate();
      } catch (error) {
        if (!(error instanceof SQLiteError)) throw error;
        events.push(error.code ?? error.message);
      }
    };
    const result = await play(
      { production, create: () => ({ life }) },
      { "sqlite:core#1!rows.db COMMIT": "ioerr/0", [COMMIT]: "ioerr/0" },
    );
    expect(result.outcome).toEqual(PASSED);
    expect(events).toEqual(["read", "SQLITE_IOERR_FSYNC"]);
  });

  test("whose lock ends in time only takes longer", async () => {
    const { events, rows } = await write({ [BEGIN]: "busy/2000" });
    expect(events.slice(0, 3)).toEqual(["0 wrote 1", "3000 wrote 2", "4000 wrote 3"]);
    expect(rows).toHaveLength(5);
  });

  test("that stays locked fails after its timeout", async () => {
    const { events, rows } = await write({ [BEGIN]: "busy/15000" });
    expect(events.slice(0, 3)).toEqual(["0 wrote 1", "11000 SQLITE_BUSY false", "16000 wrote 3"]);
    expect(rows).toEqual(["1", "3", "4", "5"]);
  });

  test("on a full disk rolls back, for one commit or for a while", async () => {
    const once = await write({ [COMMIT]: "full/0" });
    expect(once.events[1]).toBe("1000 SQLITE_FULL false");
    expect(once.rows).toEqual(["1", "3", "4", "5"]);
    const long = await write({ [COMMIT]: "full/60000" });
    expect(long.rows).toEqual(["1"]);
  });

  test("whose disk fails cannot even begin", async () => {
    const { events, rows } = await write({ [BEGIN]: "ioerr/0" });
    expect(events[1]).toBe("1000 SQLITE_IOERR_READ false");
    expect(rows).toEqual(["1", "3", "4", "5"]);
  });

  test("works again when the faults stop", async () => {
    const faults: Decisions[] = [{ [BEGIN]: "ioerr/5000" }, { [COMMIT]: "full/60000" }];
    for (const fault of faults) {
      const { rows } = await write(fault, 4);
      expect(rows).toEqual(["1", "4", "5"]);
    }
  });

  test("runs a script one statement at a time", () => {
    const trigger =
      "CREATE TRIGGER t AFTER INSERT ON a BEGIN UPDATE a SET b = CASE WHEN 1 THEN ';' END; DELETE FROM c; END";
    const script = `CREATE TABLE a (b); -- a; comment\n${trigger};\nINSERT INTO a VALUES ('it''s; -- "x"');\n`;
    expect(splitStatements(script).map((part) => part.trim())).toEqual([
      "CREATE TABLE a (b)",
      `-- a; comment\n${trigger}`,
      `INSERT INTO a VALUES ('it''s; -- "x"')`,
    ]);
    expect(splitStatements("BEGIN;")).toEqual(["BEGIN;"]);
  });
});

/** Runs one life and returns what it has recorded. */
async function record(
  life: (generation: Generation, notes: unknown[], directory: string) => Promise<void>,
  decisions: Decisions,
) {
  const notes: unknown[] = [];
  const result = await play(
    {
      production,
      create: () => ({ life: (generation, _, directory) => life(generation, notes, directory) }),
    },
    decisions,
  );
  return { notes, result };
}

test("other work goes on while a file is slow", async () => {
  const { notes } = await record(
    async (_, seen, directory) => {
      setTimeout(() => seen.push("timer"), 500);
      await writeFile(path.join(directory, "slow"), "text");
      seen.push(performance.now());
    },
    { "file:core#1!fs.writeFile": 700 },
  );
  expect(notes).toEqual(["timer", 700]);
});

describe("clocks", () => {
  const watch = async (_: Generation, seen: unknown[]): Promise<void> => {
    for (let round = 0; round < 3; round += 1) {
      seen.push([Date.now(), performance.now()]);
      // test-wait-justification: the simulator's own clock, which takes no real time
      await sleep(1_000);
    }
  };
  const FIRST_WAIT = "core#1/timeout(1000)";

  test("a module that has kept Date.now sees the simulated time", async () => {
    const { notes } = await record(async (_, seen) => {
      seen.push(keptNow() - Date.now());
    }, {});
    expect(notes).toEqual([0]);
  });

  test.each([
    { name: "clock", by: -HOUR_MS },
    { name: "suspend", by: 25 * HOUR_MS },
  ])("a $name of $by ms changes only the wall clock", async ({ name, by }) => {
    const { notes, result } = await record(watch, { [`${name}:core@${FIRST_WAIT}`]: by });
    expect(result.outcome).toEqual(PASSED);
    const [first, second, third] = notes as [[number, number], [number, number], [number, number]];
    expect(second[0] - first[0]).toBe(1_000);
    expect(third[0] - second[0]).toBe(1_000 + by);
    expect(third[1]).toBe(2_000);
  });

  test("a turn that takes time shows it, and puts off what comes after", async () => {
    const { notes } = await record(
      async (generation, seen) => {
        seen.push(performance.now(), performance.now());
        await generation.call("peer", "work", () => seen.push(generation.simulation.now));
        seen.push(performance.now());
      },
      { "cpu:core#1@core starts (1)": 60 },
    );
    expect(notes).toEqual([0, 60, 120, 120]);
  });
});

test("timers of a module are virtual, and end with their signal", async () => {
  const { notes, result } = await record(async (_, seen) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort("enough"), 300);
    // test-wait-justification: the simulator's own clock, which takes no real time
    seen.push(await sleep(HOUR_MS, "value"), performance.now());
    // test-wait-justification: the simulator's own clock, which takes no real time
    const failed = await sleep(1_000, undefined, controller).catch((error: unknown) => error);
    seen.push(failed);
  }, {});
  expect(result.outcome).toEqual(PASSED);
  expect(notes.slice(0, 2)).toEqual(["value", HOUR_MS]);
  expect(notes[2]).toMatchObject({ name: "AbortError", code: "ABORT_ERR", cause: "enough" });
});

test("a wait that blocks the thread is a defect", async () => {
  const { result } = await record(async () => Bun.sleepSync(1), {});
  expect(result.outcome).toMatchObject({ kind: "defect" });
});

test("random numbers and IDs follow the variant of the case", async () => {
  const draw = async (decisions: Decisions) =>
    (
      await record(async (_, seen) => {
        seen.push(Math.random(), crypto.randomUUID());
      }, decisions)
    ).notes;
  const plain = await draw({});
  const other = await draw({ "random:variant": 7 });
  expect(await draw({})).toEqual(plain);
  expect(await draw({ "random:variant": 7 })).toEqual(other);
  expect(other[0]).not.toBe(plain[0]);
  expect(other[1]).not.toBe(plain[1]);
});

test("only damages the newest row that a scenario offers", async () => {
  const damaged: string[] = [];
  const rows: string[][] = [];
  const create = (): Play => {
    let damage: StoredDamage | undefined;
    let lives = 0;
    return {
      settled: () => lives === 2,
      async life(generation, simulation, directory) {
        const file = path.join(directory, "rows.db");
        damage ??= new StoredDamage(simulation, file, [
          { table: "rows", id: "rowid", columns: ["text"] },
        ]);
        damage.strike(generation);
        const database = openRows(directory);
        database.run("INSERT INTO rows VALUES ('0123456789')");
        lives += 1;
      },
      close(directory) {
        damaged.push(...[...damage!.ids].map(String));
        rows.push(readRows(directory));
      },
    };
  };
  const decisions = {
    "crash:core@core starts (1)": 100,
    "rows:core#2": "rows.text is cut short",
  };
  expect((await play({ production, create }, decisions)).outcome).toEqual(PASSED);
  expect(damaged).toEqual(["1"]);
  expect(rows).toEqual([["01234", "0123456789"]]);
});

test("no crash inside an event loses a request", async () => {
  const failed = [];
  let cuts = 0;
  for await (const result of explore({
    scenario: publication,
    production,
    parameters: { requests: 1, claimWait: "short", recovery: "restart" },
    deviations: 1,
    kinds: ["cut"],
    sharedHost: true,
  })) {
    if (Object.keys(result.decisions).some((key) => key.startsWith("cut:"))) cuts += 1;
    if (result.outcome.kind !== "passed") failed.push([result.decisions, result.outcome]);
  }
  expect(cuts).toBeGreaterThan(50);
  expect(failed).toEqual([]);
}, 30_000);
