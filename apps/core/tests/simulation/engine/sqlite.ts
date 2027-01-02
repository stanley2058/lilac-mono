import { Database, type Statement } from "bun:sqlite";
import path from "node:path";
import type { Domain } from "./decisions";
import { running } from "./globals";
import type { Generation, Simulation } from "./simulation";
import { describeStatement, splitStatements, type StatementInfo } from "./sqlite-statements";

type Method = (this: unknown, ...args: unknown[]) => unknown;

/** What a fault does, and for how long the file has it. Zero is one statement. */
const LOCKED = ["busy/2000", "busy/15000", "busy/60000"] as const;
const FULL = ["full/0", "full/60000"] as const;
const BROKEN = ["ioerr/0", "ioerr/5000"] as const;
const OF_BEGIN: Domain = ["ok", ...LOCKED, ...BROKEN];
const OF_CHANGE: Domain = ["ok", ...FULL, ...BROKEN];
const OF_LONE_CHANGE: Domain = ["ok", ...LOCKED, ...FULL, ...BROKEN];
/** How a statement runs. Bun gives each statement its own copies. */
const RUNS = ["get", "all", "iterate", "values", "raw", "run"] as const;
/** Bun prepares queries and the statements of a transaction with it, and does not export it. */
const PREPARE_OWNED = Object.getOwnPropertySymbols(Database.prototype).find(
  ({ description }) => description === "prepareOwned",
);

type FileFault = { readonly kind: string; readonly until: number };

/** Per case and file, because a full disk is still full for the next life. */
const fileFaults = new WeakMap<Simulation, Map<string, FileFault>>();
const followed = new WeakMap<Database, FollowedDatabase>();
const wrapped = new WeakSet<object>();

const host = {
  prepare: Database.prototype.prepare,
  prepareOwned: PREPARE_OWNED && (Reflect.get(Database.prototype, PREPARE_OWNED) as Method),
  run: Database.prototype.run,
  close: Database.prototype.close,
};

/** Only the driver itself can construct its error class, which knows its instances by their name. */
function sqliteError(code: string, errno: number, message: string): Error {
  return Object.assign(new Error(message), { name: "SQLiteError", code, errno, byteOffset: -1 });
}

/**
 * One connection of a life. The life can end around every commit, and a statement can fail. A connection whose
 * life has ended rolls back, closes, and refuses everything.
 */
class FollowedDatabase {
  readonly #name: string;
  readonly #faults: Map<string, FileFault>;
  #closed = false;
  #busyTimeoutMs = 0;
  #hasWrites = false;

  constructor(
    private readonly database: Database,
    private readonly generation: Generation,
  ) {
    const { simulation } = generation;
    this.#name = path.basename(database.filename);
    this.#faults = fileFaults.get(simulation) ?? new Map();
    fileFaults.set(simulation, this.#faults);
    generation.onEnd(() => this.close(false));
  }

  execute<T>(statement: StatementInfo, act: () => T): T {
    const { generation, database } = this;
    const label = `${this.#name} ${statement.label}`;
    generation.requireRunning(label);
    if (statement.busyTimeoutMs !== undefined) this.#busyTimeoutMs = statement.busyTimeoutMs;
    if (statement.creates && this.#has(statement.creates)) return act();
    const inTransaction = database.inTransaction;
    if (!inTransaction) this.#hasWrites = false;
    this.#requireWorking(statement, inTransaction, label);
    if (inTransaction && statement.kind === "change") this.#hasWrites = true;
    const lasts = statement.kind === (inTransaction ? "commit" : "change");
    return lasts && generation.canBeCut ? generation.perform(label, act) : act();
  }

  #has(name: string): boolean {
    const found = host.prepare.call(this.database, "SELECT 1 FROM sqlite_master WHERE name = ?");
    try {
      return found.get(name) !== null;
    } finally {
      found.finalize();
    }
  }

  close(throwOnError: boolean): void {
    if (this.#closed) return;
    this.#closed = true;
    // Otherwise a statement that production still has would keep the lock of the transaction.
    if (!this.generation.alive && this.database.inTransaction) {
      host.run.call(this.database, "ROLLBACK");
    }
    host.close.call(this.database, throwOnError);
  }

  /** Decides on a new fault where one can begin, and applies the one that the file has. */
  #requireWorking(statement: StatementInfo, inTransaction: boolean, label: string): void {
    const { generation, database } = this;
    const { simulation } = generation;
    const file = database.filename;
    const domain = faultsOf(statement, inTransaction);
    const present = this.#faults.get(file);
    const isPresent = present && !simulation.faultsStopped && present.until > generation.time;
    let fault = isPresent ? present : undefined;
    // SQLite syncs no journal for a SELECT-only transaction. Keep later commits numbered as in saved cases.
    if (statement.kind === "commit" && inTransaction && !this.#hasWrites) {
      if (!fault && simulation.includes("sqlite"))
        simulation.uniqueId(`sqlite:${generation.id}!${label}`);
      return;
    }
    if (!fault && domain && simulation.includes("sqlite")) {
      const key = simulation.uniqueId(`sqlite:${generation.id}!${label}`);
      const chosen = String(simulation.choose(key, domain));
      if (chosen !== domain[0]) {
        const [kind, ms] = chosen.split("/");
        fault = { kind: kind!, until: generation.time + Number(ms) };
        this.#faults.set(file, fault);
        simulation.disturb(Number(ms));
      }
    }
    if (!fault) return;
    switch (fault.kind) {
      case "busy":
        if (domain?.includes(LOCKED[0])) this.#waitForLock(fault, label);
        return;
      case "full":
        if (domain?.includes(FULL[0]))
          this.#fail(label, "SQLITE_FULL", 13, "database or disk is full");
        return;
      case "ioerr":
        if (statement.kind === "rollback") return;
        this.#fail(label, ...(IO_ERRORS[statement.kind] ?? IO_ERRORS.other!), "disk I/O error");
    }
  }

  /** SQLite waits inside the statement, so nothing else in the process runs. */
  #waitForLock({ until }: FileFault, label: string): void {
    const { generation } = this;
    const wait = Math.min(until - generation.time, this.#busyTimeoutMs);
    generation.spend(wait);
    generation.note(`waits ${wait} ms for the lock of ${this.#name}`);
    if (generation.time < until) this.#fail(label, "SQLITE_BUSY", 5, "database is locked");
  }

  /** SQLite rolls the whole transaction back for these, except when the lock is taken. */
  #fail(label: string, code: string, errno: number, message: string): never {
    this.generation.note(`${label} fails with ${code}`);
    this.generation.failedStatements.push(label);
    this.generation.simulation.databaseErrors.add(message);
    if (code !== "SQLITE_BUSY" && this.database.inTransaction) {
      host.run.call(this.database, "ROLLBACK");
    }
    throw sqliteError(code, errno, message);
  }
}

const IO_ERRORS: Readonly<Record<string, readonly [code: string, errno: number]>> = {
  commit: ["SQLITE_IOERR_FSYNC", 1_034],
  change: ["SQLITE_IOERR_WRITE", 778],
  other: ["SQLITE_IOERR_READ", 266],
};

function faultsOf({ kind }: StatementInfo, inTransaction: boolean): Domain | undefined {
  switch (kind) {
    case "begin":
      return OF_BEGIN;
    case "commit":
      return inTransaction ? OF_CHANGE : undefined;
    case "change":
      return inTransaction ? OF_CHANGE : OF_LONE_CHANGE;
    default:
      return undefined;
  }
}

/** A connection belongs to the life that first uses it. A case without faults of SQLite follows none. */
function follow(database: Database): FollowedDatabase | undefined {
  const known = followed.get(database);
  if (known) return known;
  const generation = running.getStore();
  if (!generation) return undefined;
  const { simulation } = generation;
  if (!simulation.varies("cut") && !simulation.varies("sqlite")) return undefined;
  if (!database.filename || database.filename === ":memory:") return undefined;
  const created = new FollowedDatabase(database, generation);
  followed.set(database, created);
  return created;
}

function followStatement(database: Database, sql: string, statement: Statement): Statement {
  const connection = follow(database);
  if (!connection || wrapped.has(statement)) return statement;
  wrapped.add(statement);
  const info = describeStatement(sql);
  for (const name of RUNS) {
    const execute = Reflect.get(statement, name) as Method;
    Reflect.set(statement, name, (...args: unknown[]) =>
      connection.execute(info, () => execute.apply(statement, args)),
    );
  }
  return statement;
}

/**
 * Lets a case fail the statements of production's databases, and end a life around their commits. The databases
 * are real files, so the next life finds in them what this one had committed.
 */
export function installFollowedDatabases(): Disposable {
  if (!PREPARE_OWNED || !host.prepareOwned) {
    throw new Error("This version of Bun prepares the statements of a transaction in another way");
  }
  const { prepareOwned } = host;
  const run: Method = function (this: unknown, ...args) {
    const database = this as Database;
    const execute = (values: readonly unknown[]) => host.run.apply(database, values as [string]);
    const connection = follow(database);
    if (!connection) return execute(args);
    const parts = args.length === 1 ? splitStatements(String(args[0])) : [String(args[0])];
    let changes: unknown;
    for (const sql of parts) {
      changes = connection.execute(describeStatement(sql), () => execute([sql, ...args.slice(1)]));
    }
    return changes;
  };
  Object.assign(Database.prototype, {
    run,
    exec: run,
    prepare(this: Database, ...args: Parameters<typeof host.prepare>) {
      return followStatement(this, args[0], host.prepare.apply(this, args));
    },
    [PREPARE_OWNED](this: Database, sql: string, flags: number) {
      return followStatement(this, sql, prepareOwned.call(this, sql, flags) as Statement);
    },
    close(this: Database, throwOnError = false) {
      const connection = followed.get(this);
      if (connection) connection.close(throwOnError);
      else host.close.call(this, throwOnError);
    },
  });
  return {
    [Symbol.dispose]() {
      Object.assign(Database.prototype, {
        run: host.run,
        exec: host.run,
        prepare: host.prepare,
        [PREPARE_OWNED]: prepareOwned,
        close: host.close,
      });
    },
  };
}
