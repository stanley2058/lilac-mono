import { seededRandom, type Domain } from "./decisions";
import { running } from "./globals";
import type { Lateness, Simulation } from "./simulation";

const LOST_CONNECTION = "Connection is closed.";

/** What ioredis fails a command with that has waited for 20 attempts to connect. */
function gaveUp(): Error {
  const error = new Error("Reached the max retries per request limit (which is 20).");
  error.name = "MaxRetriesPerRequestError";
  return error;
}
/** Decides what the lives of a case draw at random. One key, so that a case holds what a replay needs. */
export const RANDOM_VARIANT = "random:variant";
/** What the turn of an event costs its process between two looks at a clock. */
const TURN_COSTS: Domain = [0, 1, 7, 60, 900];
/** After so many looks, a turn takes no more time. */
export const COSTLY_LOOKS = 5;
/** On which side of an effect a life ends, and for how long its process then stays down. */
const CUTS: Domain = [
  "no",
  "before/100",
  "after/100",
  "before/30100",
  "after/30100",
  "before/61000",
  "after/61000",
];

/** One direction of a connection. What it carries arrives in the order it was sent. */
type Channel = { at: number; priority: number };

type Turn = {
  event: number;
  spent: number;
  looks: number;
  cost: number;
  readonly timersUntil: number | undefined;
};

/**
 * Ends the work of a life that was cut off inside an event. Its `catch` and `finally` blocks still run, because
 * nothing can stop them, but nothing they do has an effect.
 */
export class LifeEnded extends Error {
  constructor(id: string) {
    super(`${id} was cut off`);
  }
}

export type Answer<T> = { readonly value: T } | { readonly error: Error };

export type Exchange<T> = {
  readonly answer: Promise<T>;
  /** Stops waiting. The command itself may still arrive and take effect. */
  abandon(error: Error): void;
  /** The client has lost track of the command. It never settles, whoever waits for it. */
  forget(): void;
};

export type ExchangeOptions = {
  /** Writes an answer for the trace, without what differs between two runs of one case. */
  readonly describe?: (value: unknown) => string;
  /**
   * The client can lose its connection and send the command once more over the next one. With "always", the
   * connection comes back before the client gives up on any command.
   */
  readonly resend?: boolean | "always";
  /** Tells the service that the connection is gone on which the command waits. */
  readonly lost?: () => void;
  /** For a poll, whether an answer says that there is nothing. Such a poll changes nothing that a check can see. */
  readonly isEmpty?: (value: unknown) => boolean;
};

/** All connections to one service are gone, from one moment to another. */
type Outage = {
  readonly until: number;
  /** When the client fails what waits, if it does not wait for the end. */
  readonly givesUpAt: number;
};

const FATES: Domain = ["ok", "refused", "reply-lost"];
const RESENDING_FATES: Domain = [...(FATES as ["ok"]), "resent"];
const RESENT_FATES: Domain = ["ok", "resent"];

function fatesOf(resend: boolean | "always"): Domain {
  if (resend === "always") return RESENT_FATES;
  return resend ? RESENDING_FATES : FATES;
}

/** `redis/2` is the second connection to the service `redis`. */
function serviceOf(link: string): string {
  return link.split("/")[0]!;
}

/**
 * One life of a process. Its timers, promises and callbacks end with it. What it has already sent does
 * not, so another service may still act on that.
 */
export class Generation {
  readonly id: string;
  readonly startedAt: number;
  readonly channels = new Map<string, Channel>();
  /** The statements that a fault has failed, for a scenario that has to know what it touched. */
  readonly failedStatements: string[] = [];
  /** Its code has called for the end of the process. A real one hears of no later rejection. */
  isExiting = false;
  /** It ends after an error, and closes its databases without waiting for what still runs. */
  isGivingUp = false;
  readonly #reclaim: Array<() => void> = [];
  readonly #variant: string;
  readonly #random: () => number;
  readonly #tasks = new Set<string>();
  #alive = true;
  #ending = false;
  /** The event inside which the life was cut off. */
  #cutIn: number | undefined;
  #pausedUntil = 0;
  #turnEnd = 0;
  /** The event whose turn has cost time, how much, and what its looks at a clock cost. */
  #turn: Turn = { event: 0, spent: 0, looks: 0, cost: 0, timersUntil: undefined };
  readonly #stalledUntil = { ">": 0, "<": 0 };
  readonly #outages = new Map<string, Outage>();
  /** What waits for an answer, with what to do when its connection is gone. */
  readonly #sent = new Map<() => void, string>();
  #uuids = 0;
  #waits = 0;

  constructor(
    readonly simulation: Simulation,
    readonly process: string,
    readonly number: number,
    /** Ends the process inside an event and starts it again after a time, if it can. */
    private readonly crash?: (how: string, downtime?: number) => void,
  ) {
    this.id = `${process}#${number}`;
    this.startedAt = simulation.now;
    this.#variant = simulation.variant === 0 ? "" : ` in variant ${simulation.variant}`;
    this.#random = seededRandom(Number(Bun.hash.crc32(`${this.id}${this.#variant}`)));
  }

  get alive(): boolean {
    return this.#alive;
  }

  get stalled(): readonly string[] {
    return this.#alive && this.#waits === 0 ? [...this.#tasks] : [];
  }

  /** The life was cut off inside the event that still runs. What it does from then on has no effect. */
  get fading(): boolean {
    return this.#cutIn === this.simulation.executed;
  }

  get pausedUntil(): number {
    return this.#pausedUntil;
  }

  /** Until when no event of this process can run, because it stands still or its last turn goes on. */
  get blockedUntil(): number {
    return Math.max(this.#pausedUntil, this.#turnEnd);
  }

  /**
   * What Bun does first after a time in which it could do nothing: the timers that are due, by their time, and then
   * what has arrived. Only if a timer kept it busy, it first ends the timers that were due before that one ran, and
   * those that fell due meanwhile wait until after the arrivals. Measured with Bun 1.5.0.
   */
  lateness(due: number, isTimer: boolean): Lateness {
    const timersUntil = this.#turnEnd > this.#pausedUntil ? this.#turn.timersUntil : undefined;
    if (!isTimer) return { group: 1, due };
    if (timersUntil === undefined) return { group: 0, due };
    return due <= timersUntil ? { group: 0, due, timersUntil } : { group: 2, due };
  }

  /** The moment that this process has reached. It is behind `simulation.now` for nobody else. */
  get time(): number {
    return (
      this.simulation.now + (this.#turn.event === this.simulation.executed ? this.#turn.spent : 0)
    );
  }

  /** The process stands still, as in a suspended container. Other services and the clock go on. */
  pause(ms: number): void {
    this.simulation.disturb(ms);
    this.#pausedUntil = this.simulation.now + ms;
    this.note(`stands still for ${ms} ms`);
  }

  /** What is sent from now on in this direction, over any connection, arrives after `ms` at the earliest. */
  stall(direction: ">" | "<", ms: number): void {
    this.simulation.disturb(ms);
    this.#stalledUntil[direction] = this.simulation.now + ms;
    this.note(`${direction === ">" ? "sends" : "hears"} nothing for ${ms} ms`);
  }

  /** Whether nothing of what is sent now, in one direction or the other, arrives within `ms`. */
  isStalledFor(ms: number): boolean {
    const until = Math.max(...Object.values(this.#stalledUntil));
    return until > this.simulation.now + ms;
  }

  /** Whether no connection to the service exists at this moment. */
  isCutOff(service: string): boolean {
    return (this.#outages.get(service)?.until ?? 0) > this.simulation.now;
  }

  /**
   * Ends every connection to a service at once. The client connects again after `ms` and then sends what has no
   * answer once more, in the same order. It fails what has waited until `patienceMs` after the start.
   */
  cutOff(service: string, ms: number, patienceMs: number): void {
    const { now } = this.simulation;
    this.simulation.disturb(ms, service);
    this.#outages.set(service, {
      until: now + ms,
      givesUpAt: ms > patienceMs ? now + patienceMs : Number.POSITIVE_INFINITY,
    });
    this.note(`has no connection to ${service} for ${ms} ms`);
    for (const name of this.channels.keys()) {
      if (serviceOf(name.slice(0, -1)) === service) this.channels.delete(name);
    }
    for (const [lose, link] of [...this.#sent]) if (serviceOf(link) === service) lose();
  }

  /** The turn that runs takes this long, during which its process does nothing else. */
  spend(ms: number): void {
    const { now, executed, timersUntil } = this.simulation;
    if (this.#turn.event !== executed)
      this.#turn = { event: executed, spent: 0, looks: 0, cost: 0, timersUntil };
    this.#turn.spent += ms;
    this.#turnEnd = now + this.#turn.spent;
  }

  /** Called when the process has looked at a clock. A second look in the same turn can show another time. */
  lookedAtClock(): void {
    const { simulation } = this;
    if (!this.#alive || !simulation.includes("cpu")) return;
    this.spend(0);
    const turn = this.#turn;
    if (turn.looks === 0) {
      turn.cost = Number(simulation.choose(`cpu:${this.id}@${simulation.event}`, TURN_COSTS));
    }
    turn.looks += 1;
    if (turn.cost === 0 || turn.looks > COSTLY_LOOKS) return;
    this.spend(turn.cost);
    simulation.disturb(turn.spent);
  }

  /** Whether `cutAt` can end this life, for a caller whose effects are many. */
  get canBeCut(): boolean {
    return this.#alive && this.crash !== undefined && this.simulation.includes("cut");
  }

  /**
   * Decides whether the life ends right before or right after something that outlives it. The caller calls
   * `end` on that side and does nothing more.
   */
  cutAt(effect: string): { readonly before: boolean; end(): void } | undefined {
    if (!this.canBeCut) return undefined;
    const { simulation } = this;
    const key = simulation.uniqueId(`cut:${this.id}!${effect}`);
    const chosen = String(simulation.choose(key, CUTS));
    if (chosen === CUTS[0]) return undefined;
    const [side, downtime] = chosen.split("/");
    return {
      before: side === "before",
      end: () => running.exit(() => this.crash!(`is cut off ${side} ${effect}`, Number(downtime))),
    };
  }

  /** Does something that outlives this life, unless the life ends there. */
  perform<T>(effect: string, act: () => T): T {
    this.requireRunning(effect);
    const cut = this.cutAt(effect);
    if (!cut) return act();
    if (!cut.before) act();
    cut.end();
    throw new LifeEnded(this.id);
  }

  /** Whether a fault explains an error that production leaves alone. */
  canEndWith(error: unknown): boolean {
    if (this.failedStatements.length > 0) return true;
    if (!this.isGivingUp || !(error instanceof Error)) return false;
    return error.message === "Cannot use a closed database";
  }

  /** An error that nothing has caught. It ends the process, as in production, if a fault explains it. */
  uncaught(source: string, error: unknown): void {
    const { simulation } = this;
    const isStop = simulation.isStop(error);
    if (this.fading || isStop || !this.crash || !this.canEndWith(error)) {
      if (!this.fading) simulation.rejected(source, error);
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    running.exit(() => this.crash!(`exits: ${message}`));
  }

  /** For what the work of a life that was cut off would do at once. What it would wait for never comes. */
  requireRunning(source: string): void {
    if (this.#alive) return;
    if (!this.#ending) this.requireLive(source);
    throw new LifeEnded(this.id);
  }

  requireLive(source: string): void {
    if (this.#alive || this.fading) return;
    this.simulation.defect(`${this.id} ran after it ended: ${source}`);
  }

  unsupported(what: string): never {
    return this.simulation.defect(`${this.id} needs something that is not simulated: ${what}`);
  }

  wallNow(): number {
    return this.simulation.wallOf(this.process) + this.time - this.simulation.now;
  }

  uptime(): number {
    return this.time - this.startedAt;
  }

  random(): number {
    return this.#random();
  }

  fill(array: ArrayBufferView): void {
    const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(this.#random() * 256);
    }
  }

  uuid(): `${string}-${string}-${string}-${string}-${string}` {
    this.#uuids += 1;
    return simulatedUuid(`${this.id}/${this.#uuids}${this.#variant}`);
  }

  note(line: string): void {
    if (!this.fading) this.simulation.note(`${this.id} ${line}`);
  }

  /** The harness owns resources such as file handles. It takes them back without running application code. */
  onEnd(reclaim: () => void): void {
    this.#reclaim.push(reclaim);
  }

  /** What comes after a time without being a timer, such as the work of something outside this process. */
  after(label: string, delay: number, run: () => void): { cancel(): void } {
    return this.#later(label, delay, run, false);
  }

  /** A timer that the code of this process sets. */
  timer(label: string, delay: number, run: () => void): { cancel(): void } {
    return this.#later(label, delay, run, true);
  }

  #later(label: string, delay: number, run: () => void, isTimer: boolean): { cancel(): void } {
    if (this.fading) return { cancel() {} };
    const id = this.simulation.uniqueId(`${this.id}/${label}(${delay})`);
    const late = Number(this.simulation.choose(`late:${id}`, [0, 1, 250, 5_000]));
    if (late > 0) this.simulation.disturb(late);
    return this.wait(id, delay + late, run, isTimer);
  }

  /** An event of this life that is certain to come after `delay`, so whoever waits for it is not stuck. */
  wait(id: string, delay: number, run: () => void, isTimer = false): { cancel(): void } {
    if (this.fading) return { cancel() {} };
    this.#waits += 1;
    let waiting = true;
    const settle = (): boolean => {
      if (!waiting) return false;
      waiting = false;
      this.#waits -= 1;
      return true;
    };
    const cancel = this.simulation.schedule({
      id,
      at: this.time + delay,
      owner: this,
      isTimer,
      run: () => {
        if (settle()) run();
      },
    });
    return {
      cancel() {
        if (settle()) cancel();
      },
    };
  }

  /** An answer that never comes, although somebody could still send it. */
  never(): Promise<never> {
    this.#waits += 1;
    return new Promise(() => {});
  }

  /** Starts work whose completion the simulation must be able to account for. */
  task(label: string, work: () => Promise<void>): void {
    if (this.fading) return;
    const id = this.simulation.uniqueId(`${this.id}/${label}`);
    this.#tasks.add(id);
    running.run(this, () => {
      void work().then(
        () => this.#tasks.delete(id),
        (error: unknown) => {
          this.#tasks.delete(id);
          this.uncaught(id, error);
        },
      );
    });
  }

  /**
   * Sends a command to another service and waits for its answer. Sending, executing and answering are
   * separate events, so the sender can end between any two of them.
   */
  call<T>(link: string, operation: string, execute: () => T): Promise<T> {
    return this.exchange<T>(link, operation, (answer) => answer({ value: execute() })).answer;
  }

  /** Like `call`, for a service that may fail or that decides later when to answer. */
  exchange<T>(
    link: string,
    operation: string,
    serve: (answer: (result: Answer<T>) => void) => void,
    options: ExchangeOptions = {},
  ): Exchange<T> {
    this.requireLive(operation);
    if (this.fading) return { answer: new Promise(() => {}), abandon() {}, forget() {} };
    const { simulation } = this;
    const { describe = JSON.stringify, resend = false, isEmpty } = options;
    if (!isEmpty) simulation.changed();
    const isIdle = (result: Answer<T>): boolean =>
      "value" in result && isEmpty?.(result.value) === true;
    const id = simulation.uniqueId(`${this.id}>${link}.${operation}`);
    const fate = simulation.choose(`net:${id}`, fatesOf(resend));
    if (fate !== "ok") simulation.disturb(0, link);
    const waiting = Promise.withResolvers<T>();
    let open = true;
    /** Counts the connections that the command has used. What an earlier one carries is gone. */
    let connection = 1;
    this.#waits += 1;
    const settle = (result: Answer<T>): void => {
      if (!open) return;
      open = false;
      this.#waits -= 1;
      this.#sent.delete(lose);
      if ("error" in result) waiting.reject(result.error);
      else waiting.resolve(result.value);
    };
    const exchange = {
      answer: waiting.promise,
      abandon: (error: Error): void => settle({ error }),
      forget: (): void => {
        if (!open) return;
        open = false;
        this.#waits -= 1;
        this.#sent.delete(lose);
      },
    };
    const answer = (result: Answer<T>): void => {
      const over = connection;
      const reply = over === 1 ? id : `${id} (${over})`;
      const delay = Number(simulation.choose(`reply:${reply}`, DELAYS));
      simulation.schedule({
        id: `${reply} answered`,
        ...this.#arrival(`${link}<`, reply, delay),
        owner: this,
        isIdle: isIdle(result),
        run: () => {
          if (over === connection) settle(result);
        },
      });
    };
    const transmit = (sent: string, received: (result: Answer<T>) => void): void => {
      const outage = this.isCutOff(serviceOf(link))
        ? this.#outages.get(serviceOf(link))
        : undefined;
      if (outage && simulation.now < outage.givesUpAt && outage.givesUpAt < outage.until) {
        simulation.schedule({
          id: `${sent} given up`,
          at: outage.givesUpAt,
          // ioredis fails what came during the outage before what lost its connection.
          priority: sent === id ? 0 : 1,
          owner: this,
          run: () => settle({ error: gaveUp() }),
        });
        return;
      }
      const over = connection;
      const delay = Number(simulation.choose(`send:${sent}`, DELAYS));
      simulation.schedule({
        id: `${sent} executed`,
        ...this.#arrival(`${link}>`, sent, delay),
        owner: undefined,
        // Its line with the result is a change if it finds something.
        isIdle: isEmpty !== undefined,
        run: () => {
          if (over !== connection || (outage && !(open && this.#alive))) {
            simulation.note(`${sent} never arrived`);
            return;
          }
          if (
            !this.#alive &&
            simulation.choose(`unsent:${sent}`, ["sent", "unsent"]) === "unsent"
          ) {
            simulation.note(`${sent} was never sent`);
            return;
          }
          serve((result) => {
            simulation.note(
              `${sent} ${"error" in result ? `failed: ${result.error.message}` : `= ${describe(result.value)}`}`,
              isIdle(result),
            );
            if (over === connection) received(result);
          });
        },
      });
    };
    const again = (): void => transmit(simulation.uniqueId(`${id} again`), answer);
    const lose = (): void => {
      connection += 1;
      options.lost?.();
      again();
    };
    this.#sent.set(lose, link);
    if (fate === "refused") {
      simulation.unsentCalls.push(id);
      answer({ error: new Error(LOST_CONNECTION) });
      return exchange;
    }
    transmit(id, (result) => {
      if (fate === "resent" && this.#alive && open) again();
      else if (fate === "ok") answer(result);
      else answer({ error: new Error(LOST_CONNECTION) });
    });
    return exchange;
  }

  /**
   * Carries one message over a connection, in order with the others of its direction. What this process
   * sends arrives even when it has ended, and what it would receive then is dropped.
   */
  deliver(link: string, direction: ">" | "<", message: string, receive: () => void): void {
    if (this.fading) return;
    const { simulation } = this;
    simulation.changed();
    const id = simulation.uniqueId(`${this.id}${direction}${link}.${message}`);
    const key = direction === ">" ? "send" : "reply";
    const delay = Number(simulation.choose(`${key}:${id}`, DELAYS));
    simulation.schedule({
      id: `${id} arrives`,
      ...this.#arrival(`${link}${direction}`, id, delay),
      owner: direction === ">" ? undefined : this,
      run: receive,
    });
  }

  /**
   * Ends a connection. The other side learns of it after all that was sent before, and then this side does.
   * The end of a process ends its connections too.
   */
  hangUp(link: string, notice: () => void, closed: () => void = () => {}): void {
    if (this.fading) return;
    const { simulation } = this;
    simulation.changed();
    const previous = this.isCutOff(serviceOf(link)) ? undefined : this.channels.get(`${link}>`);
    const at = Math.max(previous?.at ?? 0, this.time);
    const id = simulation.uniqueId(`${this.id}>${link} closed`);
    simulation.schedule({
      id,
      at,
      priority: previous?.at === at ? previous.priority : 0,
      owner: undefined,
      run: () => {
        notice();
        if (this.#alive) simulation.schedule({ id: `${id} here`, at, owner: this, run: closed });
      },
    });
  }

  #arrival(
    name: string,
    id: string,
    delay: number,
  ): { at: number; priority: number; channel: string } {
    if (delay > 0) this.simulation.disturb(delay, name.slice(0, -1));
    const previous = this.channels.get(name);
    const open = Math.max(
      this.#stalledUntil[name.endsWith(">") ? ">" : "<"],
      this.#outages.get(serviceOf(name.slice(0, -1)))?.until ?? 0,
    );
    const at = Math.max(previous?.at ?? 0, this.time + delay, open);
    const chosen = Number(this.simulation.choose(`order:${id}${name.at(-1)}`, [0, 1, -1]));
    const priority = previous?.at === at ? Math.max(previous.priority, chosen) : chosen;
    const channel = { at, priority };
    this.channels.set(name, channel);
    return { ...channel, channel: `${this.id} ${name}` };
  }

  end(): void {
    this.simulation.lifeActs();
    this.#alive = false;
    this.#tasks.clear();
    // Production's own code for a tidy end, such as the `close` of a store, must not get to write.
    this.#ending = true;
    for (const reclaim of this.#reclaim.splice(0).reverse()) {
      try {
        reclaim();
      } catch (error) {
        if (!(error instanceof LifeEnded)) throw error;
      }
    }
    this.#ending = false;
    if (!this.simulation.inEvent) return;
    this.#cutIn = this.simulation.executed;
    this.simulation.lifeWasCut();
  }
}

/** Around the publication claim (30 s), the delivery lease (60 s) and the retries that start at once. */
const DELAYS: Domain = [0, 1, 40, 700, 4_800, 29_999, 30_001, 61_000];

export function simulatedUuid(name: string): `${string}-${string}-${string}-${string}-${string}` {
  const hex =
    Bun.hash(name).toString(16).padStart(16, "0") +
    Bun.hash(name, 1).toString(16).padStart(16, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
