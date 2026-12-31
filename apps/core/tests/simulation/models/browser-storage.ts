import { IDBFactory } from "fake-indexeddb";
import type { Domain } from "../engine/decisions";
import { hostTurn, running, simulateImmediate } from "../engine/globals";
import { followHostWork } from "../engine/host-files";
import { Generation, type Simulation } from "../engine/simulation";

const hostSetImmediate = globalThis.setImmediate;
const DELAYS: Domain = [0, 1, 40, 700, 4_800];
/** A transaction goes well, its connection has closed by itself, or the disk is full for so long from now on. */
const FATES: Domain = ["ok", "closed", 0, 5_000, 120_000];
const CLOSINGS: Domain = ["ok", "closed"];
/** So many transactions go well after a closing, for the operations that have to open the database again. */
const CALM = 30;
const DELETIONS: Domain = ["ok", "fails"];
/** A page deletes from this store only together with everything else of its user. */
const WITH_ALL_ELSE = "snapshots";
/** Whether the space of the copies that a page gives back is enough for what it stores next. */
const ROOM: Domain = ["enough", "too little"];

/** With `closing`, nothing is lost: the browser closes an idle connection now and then. */
export type StorageFaults = "none" | "closing" | "all";

type Transaction = {
  _state: string;
  readonly _started: boolean;
  _execRequestAsync(operation: object): object;
  _abort(reason: string | null): void;
};

type RawDatabase = {
  readonly rawObjectStores: ReadonlyMap<
    string,
    { readonly records: { values(): Iterable<{ readonly value: unknown }> } }
  >;
};

type Handlers = Record<string, null>;
const TRANSACTION_HANDLERS: Handlers = { oncomplete: null, onabort: null, onerror: null };
const REQUEST_HANDLERS: Handlers = { onsuccess: null, onerror: null };

/**
 * The IndexedDB of one browser profile. The browser runs it outside the tabs, so it goes on when one of them
 * ends. A transaction is one event of the simulation: another tab, or the end of this one, comes before or
 * after it.
 */
export class BrowserProfile {
  readonly factory = new IDBFactory();
  readonly #browser: Generation;
  readonly #ready: Array<() => void> = [];
  readonly #open = new Set<Transaction>();
  readonly #cutOff = new Set<Generation>();
  #working = false;
  #due = false;
  #fullUntil = 0;
  #calm = 0;
  /** Grows with every transaction that ends. */
  version = 0;
  /** The rows that did not fit on the disk, with the name of their store. */
  readonly refused: Array<{ readonly store: string; readonly row: unknown }> = [];

  constructor(
    private readonly simulation: Simulation,
    private readonly faults: StorageFaults = "none",
  ) {
    this.#browser = new Generation(simulation, "browser", 1);
    this.#adopt(this.#browser);
  }

  /** Whether the browser closed the connection of this tab, and the tab has no other yet. */
  isCutOff(tab: Generation): boolean {
    return this.#cutOff.has(tab);
  }

  /** Only fake-indexeddb uses `setImmediate` in a tab, because browsers do not have it. */
  #adopt(generation: Generation): void {
    simulateImmediate(generation, (step) => this.#enqueue(step));
  }

  #enqueue(step: () => void): void {
    this.#ready.push(step);
    if (!this.#working) this.#scheduleWork();
  }

  #scheduleWork(): void {
    if (this.#due) return;
    this.#due = true;
    const { simulation } = this;
    const id = simulation.uniqueId("browser database");
    simulation.schedule({
      id,
      at: simulation.now + Number(simulation.choose(`disk:${id}`, DELAYS)),
      owner: this.#browser,
      run: () => {
        this.#due = false;
        void followHostWork(() => this.#work());
      },
    });
  }

  /** IndexedDB hands results out in tasks, so that the code of the tab runs between two of them. */
  async #work(): Promise<void> {
    this.#working = true;
    for (let step = this.#ready.shift(); step; step = this.#ready.shift()) {
      step();
      await hostTurn();
      if (this.#forgetFinished()) break;
    }
    this.#working = false;
    if (this.#ready.length > 0) this.#scheduleWork();
  }

  #forgetFinished(): boolean {
    const before = this.#open.size;
    for (const transaction of this.#open)
      if (transaction._state === "finished") this.#open.delete(transaction);
    if (this.#open.size === before) return false;
    this.version += 1;
    return true;
  }

  /** What is stored now, or nothing while a transaction is in the middle of its changes. */
  rows(name: string, store: string): readonly unknown[] | undefined {
    for (const { _started, _state } of this.#open)
      if (_started && _state !== "finished") return undefined;
    const databases = Reflect.get(this.factory, "_databases") as ReadonlyMap<string, RawDatabase>;
    const records = databases.get(name)?.rawObjectStores.get(store)?.records;
    return records ? [...records.values()].map(({ value }) => value) : [];
  }

  #fateOf(tab: Generation, faults: StorageFaults): unknown {
    const { simulation } = this;
    if (faults === "none") return "ok";
    const key = `storage:${simulation.uniqueId(`${tab.id} transaction`)}`;
    if (faults === "closing") {
      if (this.#calm > 0) {
        this.#calm -= 1;
        return "ok";
      }
      const fate = simulation.choose(key, CLOSINGS);
      if (fate === "closed") this.#calm = CALM;
      return fate;
    }
    const fate = simulation.choose(key, FATES);
    if (typeof fate === "number") {
      tab.note(`finds a full disk for ${fate} ms`);
      this.#fullUntil = simulation.now + Math.max(1, fate);
    }
    return fate;
  }

  /** On a full disk, the browser takes a write and then undoes its transaction. */
  #limit(tab: Generation, transaction: IDBTransaction): void {
    const { simulation } = this;
    const open = transaction.objectStore.bind(transaction);
    const limited = new WeakSet<IDBObjectStore>();
    transaction.objectStore = (name) => {
      const store = open(name);
      if (limited.has(store)) return store;
      limited.add(store);
      const put = store.put.bind(store);
      const clear = store.clear.bind(store);
      const remove = store.delete.bind(store);
      store.put = (...row: Parameters<typeof put>) => {
        const request = put(...row);
        request.addEventListener("success", () => {
          if (simulation.now >= this.#fullUntil) return;
          this.refused.push({ store: name, row: row[0] });
          (transaction as unknown as Transaction)._abort("QuotaExceededError");
        });
        return request;
      };
      store.delete = (key) => {
        const request = remove(key);
        if (name !== WITH_ALL_ELSE) return request;
        const id = simulation.uniqueId(`${tab.id} removes everything`);
        if (simulation.choose(`deletion:${id}`, DELETIONS) === "ok") return request;
        request.addEventListener("success", () =>
          (transaction as unknown as Transaction)._abort("UnknownError"),
        );
        return request;
      };
      store.clear = () => {
        const id = simulation.uniqueId(`${tab.id} clears ${name}`);
        if (simulation.now < this.#fullUntil)
          if (simulation.choose(`room:${id}`, ROOM) === "enough") this.#fullUntil = simulation.now;
        return clear();
      };
      return store;
    };
  }

  /** What one life of a tab sees as `indexedDB`. */
  forTab(tab: Generation, faults = this.faults): Pick<IDBFactory, "open" | "deleteDatabase"> {
    this.#adopt(tab);
    const own = new Set<Transaction>();
    const databases = new Set<IDBDatabase>();
    const requests = new Set<object>();
    tab.onEnd(() => {
      // The case is over, and nothing would run the steps of an abort.
      if (globalThis.setImmediate === hostSetImmediate) return;
      for (const request of requests) Object.assign(request, REQUEST_HANDLERS);
      running.run(this.#browser, () => {
        for (const transaction of own) abandon(transaction);
        for (const database of databases) database.close();
      });
    });
    const follow = (database: IDBDatabase): void => {
      if (!tab.alive) return void database.close();
      if (databases.has(database)) return;
      databases.add(database);
      this.#cutOff.delete(tab);
      const begin = database.transaction.bind(database);
      database.transaction = (...args) => {
        const fate = this.#fateOf(tab, faults);
        if (fate === "closed") {
          tab.note("loses its connection to the browser database");
          this.#cutOff.add(tab);
          database.close();
          throw new DOMException("The database connection is closing.", "InvalidStateError");
        }
        const transaction = begin(...args);
        if (faults === "all" && transaction.mode === "readwrite") this.#limit(tab, transaction);
        const raw = transaction as unknown as Transaction;
        const execute = raw._execRequestAsync.bind(raw);
        raw._execRequestAsync = (operation) => {
          const request = execute(operation);
          requests.add(request);
          return request;
        };
        own.add(raw);
        this.#open.add(raw);
        return transaction;
      };
    };
    return {
      open: (name: string, version?: number) => {
        // What the page began in its last moment gets no answer.
        if (!tab.alive) return new EventTarget() as IDBOpenDBRequest;
        const request = this.factory.open(name, version);
        requests.add(request);
        request.addEventListener("success", () => follow(request.result));
        return request;
      },
      deleteDatabase: (name: string) => {
        if (faults !== "all" || !tab.alive) return this.factory.deleteDatabase(name);
        const id = this.simulation.uniqueId(`${tab.id} deletion`);
        if (this.simulation.choose(`deletion:${id}`, DELETIONS) === "ok")
          return this.factory.deleteDatabase(name);
        const request = new EventTarget() as IDBOpenDBRequest;
        tab.after("cannot delete its database", 0, () => request.onerror?.(new Event("error")));
        return request;
      },
    };
  }

  close(): void {
    this.#browser.end();
  }
}

/** Without its handlers, the tab hears nothing more. The browser finishes only what is committing. */
function abandon(transaction: Transaction): void {
  Object.assign(transaction, TRANSACTION_HANDLERS);
  if (transaction._state !== "committing" && transaction._state !== "finished")
    transaction._abort(null);
}
