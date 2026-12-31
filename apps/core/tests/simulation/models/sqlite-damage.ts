import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { running } from "../engine/globals";
import type { Generation, Simulation } from "../engine/simulation";

/** Text of a table that production reads back, and the column that tells the rows apart. */
export type DamageTarget = {
  readonly table: string;
  readonly id: string;
  readonly columns: readonly string[];
};

const KINDS = { "is cut short": "substr(%, 1, length(%) / 2)", "is empty": "''" } as const;

/**
 * Damages what is stored while no life runs, as a disk or a person does. Only for scenarios whose checks say what
 * production owes a user then, so a scenario has to name the columns.
 */
export class StoredDamage {
  /** The rows that no longer say what production has stored. */
  readonly ids = new Set<string>();

  constructor(
    private readonly simulation: Simulation,
    private readonly file: string,
    private readonly targets: readonly DamageTarget[],
  ) {}

  /** To be called before a life opens the file. It damages the newest row that has the text. */
  strike(generation: Generation): void {
    if (!this.simulation.includes("rows")) return;
    const ways = this.targets.flatMap(({ table, columns }) =>
      columns.flatMap((column) => Object.keys(KINDS).map((kind) => `${table}.${column} ${kind}`)),
    );
    const way = String(this.simulation.choose(`rows:${generation.id}`, ["none", ...ways]));
    if (way === "none" || !existsSync(this.file)) return;
    running.exit(() => this.#damage(way));
  }

  #damage(way: string): void {
    const [place, kind] = way.split(/ (.*)/u) as [string, keyof typeof KINDS];
    const [table, column] = place.split(".") as [string, string];
    const { id } = this.targets.find((target) => target.table === table)!;
    const database = new Database(this.file, { readwrite: true });
    try {
      const isMade = database.query("SELECT 1 FROM sqlite_master WHERE name = ?").get(table);
      if (isMade === null) return;
      const row = database
        .query<{ readonly id: string }, []>(
          `UPDATE ${table} SET ${column} = ${KINDS[kind].replaceAll("%", column)}
           WHERE rowid = (SELECT max(rowid) FROM ${table} WHERE length(${column}) > 0)
           RETURNING ${id} AS id`,
        )
        .get();
      if (!row) return;
      this.simulation.disturb(0);
      this.ids.add(row.id);
      this.simulation.note(`${place} of ${row.id} ${kind}`);
    } finally {
      database.close();
    }
  }
}
