import { Database, type SQLQueryBindings } from "bun:sqlite";
import { existsSync } from "node:fs";
import { running } from "../engine/globals";
import type { Simulation } from "../engine/simulation";

function dataVersion(database: Database): unknown {
  return database.query("PRAGMA data_version").values()[0]![0];
}

/** For a database that the checks read over a connection of their own. */
export function watchDatabase(simulation: Simulation, database: Database): void {
  let version: unknown;
  simulation.watch(() => version !== (version = dataVersion(database)));
}

/**
 * What a database of production holds, for the checks of a scenario. A life can end before it has made its tables,
 * and until then there are no rows.
 */
export class StoredRows {
  #database: Database | undefined;
  /** The answers since the last time that somebody else has written. The checks ask the same after every event. */
  readonly #known = new Map<string, readonly unknown[]>();
  #version: unknown;
  /** The version when the simulation last asked. Somebody can read in between. */
  #watched: unknown;
  /** A check has asked before the tables were there. */
  #isAwaited = false;
  /** The view in which the version was last looked up. */
  #view: object | undefined;

  constructor(
    private readonly simulation: Simulation,
    private readonly file: string,
    /** The one that production makes last among those that the checks read. */
    private readonly table: string,
  ) {
    simulation.watch(() => this.#hasChanged());
  }

  /** Also for a scenario that acts for a user inside a life, whose connections a fault can fail and close. */
  read<Row>(sql: string, ...bindings: SQLQueryBindings[]): readonly Row[] {
    return running.exit(() => this.#read<Row>(sql, bindings));
  }

  #read<Row>(sql: string, bindings: SQLQueryBindings[]): readonly Row[] {
    if (!this.#database) {
      this.#isAwaited = true;
      if (!existsSync(this.file)) return [];
      // A connection that only reads cannot open a file whose last writer has closed it.
      const opened = new Database(this.file, { readwrite: true });
      const made = opened.query("SELECT 1 FROM sqlite_master WHERE name = ?").get(this.table);
      if (made === null) {
        opened.close();
        return [];
      }
      this.#database = opened;
    }
    try {
      const { view } = this.simulation;
      if (view === undefined || view !== this.#view) this.#forgetOld(this.#database);
      this.#view = view;
      const key = JSON.stringify([sql, ...bindings]);
      const known = this.#known.get(key) as readonly Row[] | undefined;
      if (known) return known;
      const rows = this.#database.query<Row, SQLQueryBindings[]>(sql).all(...bindings);
      this.#known.set(key, rows);
      return rows;
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith("no such table")) throw error;
      // Core makes its tables again when it could not finish its schema.
      if (this.simulation.databaseErrors.size > 0) return [];
      return this.simulation.violation({
        invariant: "tables-are-made-together",
        operation: error.message,
        detail: `${this.table} is there, but ${error.message}`,
      });
    }
  }

  /** Before the tables are there, no answer is kept either. */
  #hasChanged(): boolean {
    if (!this.#database) return this.#isAwaited;
    this.#forgetOld(this.#database);
    this.#view = this.simulation.view;
    return this.#watched !== (this.#watched = this.#version);
  }

  #forgetOld(database: Database): void {
    const version = dataVersion(database);
    if (version !== this.#version) this.#known.clear();
    this.#version = version;
  }

  /** Whether the database has the table. A full disk can stop Core between the tables that it makes again. */
  has(table: string): boolean {
    if (this.simulation.databaseErrors.size === 0) return true;
    return this.read(`SELECT 1 FROM sqlite_master WHERE name = ?`, table).length > 0;
  }

  close(): void {
    this.#database?.close();
  }
}
