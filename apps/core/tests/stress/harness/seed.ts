import path from "node:path";
import { Database, type SQLQueryBindings } from "bun:sqlite";
import type { Lane } from "./audit";
import type { StressCore } from "./core";

export type Row = Record<string, SQLQueryBindings>;
type Table = {
  readonly file: string;
  readonly name: string;
  readonly keys: readonly string[];
  readonly rows: Row[];
};

const LIFECYCLE_STREAM = "lilac:event-bus:evt.request";
/** UUIDs, hashes, call IDs, Discord snowflakes, and times in milliseconds. */
const VARIABLE =
  /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{16,}|\b\d{17,20}\b|\b1[6-9]\d{11}\b/gu;

function isTime(value: string | number): boolean {
  return /^1[6-9]\d{11}$/u.test(String(value));
}

/** The same kind of ID, different for each copy. */
function renamed(id: string, copy: number, ageMs: number): string {
  // A snowflake holds its time above bit 22, and Core orders messages by it.
  if (/^\d+$/u.test(id)) return String(BigInt(id) - (BigInt(ageMs) << 22n));
  const tail = (Number.parseInt(id.slice(-8), 16) ^ copy) >>> 0;
  return id.slice(0, -8) + tail.toString(16).padStart(8, "0");
}

async function readTables(core: StressCore): Promise<Table[]> {
  const tables: Table[] = [];
  for (const file of await core.databases())
    core.read(file, (db) => {
      const listed = db
        .query<{ name: string; sql: string }, []>(
          "SELECT name,sql FROM sqlite_master WHERE type='table'",
        )
        .all();
      const virtual = listed.filter(({ sql }) => sql?.startsWith("CREATE VIRTUAL"));
      for (const { name } of listed) {
        // SQLite fills a full-text table and its parts from the table it indexes.
        if (virtual.some((table) => name.startsWith(table.name))) continue;
        const keys = db
          .query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?) WHERE pk>0")
          .all(name)
          .map((column) => column.name);
        tables.push({ file, name, keys, rows: db.query<Row, []>(`SELECT * FROM "${name}"`).all() });
      }
    });
  return tables;
}

/** A row that an action only updated keeps its key, so it is not part of what the action added. */
function rowKey({ file, name, keys }: Table, row: Row): string {
  return JSON.stringify([file, name, keys.length ? keys.map((key) => row[key]) : row]);
}

async function quiet(core: StressCore): Promise<void> {
  const left = await core.unhandled(30_000);
  if (left) throw new Error(`Core did not become idle: ${left}`);
}

/** Runs one small turn to its end, with a tool call, as template for stored history. */
export async function seedTurn(lane: Lane, thread: string): Promise<void> {
  const tag = lane.core.model.script("seed", (_request, model) =>
    model.step === 0
      ? { text: "Looking.", toolCalls: [{ name: "bash", args: { command: "echo done" } }] }
      : { text: "An old answer.\n\nWith two paragraphs." },
  );
  await lane.ask(thread, `${tag} An old question.`, 120_000);
}

export type CopyOptions = {
  /** Changes a copied row, for values that are counters and not IDs. */
  readonly adjust?: (table: string, row: Row, copy: number) => Row | undefined;
  /** How much older each copy is than the one before it. Turns in one thread need it below 0. */
  readonly ageMs?: number;
};

/**
 * What one real action stored. Copies of it make old state in bulk, in the form that this version of
 * Core writes, without a second description of every table.
 */
export class Template {
  private copies = 0;

  private constructor(
    private readonly core: StressCore,
    private readonly tables: readonly Table[],
    private readonly events: readonly [string, string[]][],
    private readonly ids: ReadonlySet<string>,
  ) {}

  static async record(core: StressCore, action: () => Promise<void>): Promise<Template> {
    await quiet(core);
    const before = {
      tables: await readTables(core),
      events: await core.redis.xrange(LIFECYCLE_STREAM, "-", "+"),
    };
    await action();
    await quiet(core);
    const known = JSON.stringify(before);
    const old = new Set(
      before.tables.flatMap((table) => table.rows.map((row) => rowKey(table, row))),
    );
    const tables = (await readTables(core)).flatMap((table) => {
      const rows = table.rows.filter((row) => !old.has(rowKey(table, row)));
      return rows.length ? [{ ...table, rows }] : [];
    });
    const last = before.events.at(-1)?.[0];
    const events = await core.redis.xrange(LIFECYCLE_STREAM, last ? `(${last}` : "-", "+");
    const ids = new Set(
      [...JSON.stringify([tables, events]).matchAll(VARIABLE)]
        .map(([id]) => id)
        .filter((id) => !isTime(id) && !known.includes(id)),
    );
    return new Template(core, tables, events, ids);
  }

  /** Adds copies of a turn to the end of the thread that holds it, while Core is stopped. */
  async extend(thread: string, count: number): Promise<void> {
    const turns = this.tables.find(({ name }) => name === "native_records")!.rows;
    const last = Math.max(...turns.map((row) => Number(row.position)));
    await this.copy(count, {
      ageMs: -1,
      adjust: (table, row, copy) => {
        // The replay log numbers its rows per thread. Core deletes it after a week.
        if (table === "native_changes") return undefined;
        if (table !== "native_records") return row;
        const data = JSON.parse(String(row.data_json)) as { value: { position?: number } };
        if (data.value.position !== undefined) data.value.position = last + copy;
        return { ...row, position: last + copy, data_json: JSON.stringify(data) };
      },
    });
    const db = new Database(path.join(this.core.dataDir, "native-surface.db"));
    try {
      db.query(
        "UPDATE native_records SET data_json=json_set(data_json,'$.value.nextPosition',?) WHERE kind='thread' AND id=?",
      ).run(last + this.copies + 1, thread);
    } finally {
      db.close();
    }
  }

  /** Adds copies while Core is stopped. */
  async copy(count: number, { adjust, ageMs = 1_000 }: CopyOptions = {}): Promise<void> {
    const from = this.copies + 1;
    this.copies += count;
    const change = (copy: number) => {
      const age = copy * ageMs;
      return (text: string) =>
        text.replace(VARIABLE, (value) => {
          if (isTime(value)) return String(Number(value) - age);
          return this.ids.has(value) ? renamed(value, copy, age) : value;
        });
    };
    for (const file of new Set(this.tables.map((table) => table.file))) {
      const db = new Database(path.join(this.core.dataDir, file));
      try {
        db.transaction(() => {
          for (const table of this.tables) {
            if (table.file !== file) continue;
            const columns = Object.keys(table.rows[0]!);
            const insert = db.query<unknown, SQLQueryBindings[]>(
              `INSERT INTO "${table.name}" (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
            );
            for (let copy = from; copy <= this.copies; copy++) {
              const changed = change(copy);
              for (const original of table.rows) {
                const row = Object.fromEntries(
                  Object.entries(original).map(([column, value]) => {
                    // It covers the IDs that change. Core accepts rows from before it existed.
                    if (column === "transcript_digest") return [column, null];
                    if (typeof value === "string") return [column, changed(value)];
                    if (typeof value === "number" && isTime(value))
                      return [column, value - copy * ageMs];
                    return [column, value];
                  }),
                );
                const adjusted = adjust ? adjust(table.name, row, copy) : row;
                if (adjusted) insert.run(...columns.map((column) => adjusted[column]!));
              }
            }
          }
        })();
      } finally {
        db.close();
      }
    }
    for (let copy = from; copy <= this.copies; copy += 500) {
      const pipeline = this.core.redis.pipeline();
      for (let next = copy; next < Math.min(copy + 500, this.copies + 1); next++)
        for (const [, fields] of this.events)
          pipeline.xadd(LIFECYCLE_STREAM, "*", ...fields.map(change(next)));
      await pipeline.exec();
    }
    // Core has handled old events long ago.
    for (const { name } of await this.core.groups(LIFECYCLE_STREAM))
      await this.core.redis.xgroup("SETID", LIFECYCLE_STREAM, name, "$");
  }
}
