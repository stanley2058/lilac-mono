import type { EventDeliveryContext, RawDeliveryAction } from "@stanley2058/lilac-event-bus";
import type { Domain } from "../engine/decisions";
import { SimulatedProcess } from "../engine/process";
import type { Parameters, Scenario, World } from "../engine/run-case";
import { SimulationStopped, type Generation, type Simulation } from "../engine/simulation";
import { Disturbances } from "../models/disturbances";
import { connectSimulatedBus, SUBSCRIBER_CONNECTIONS } from "../models/raw-bus";
import { SimulatedRedis } from "../models/redis";
import { redisOutages } from "../models/redis-client";
import { RedisFaults } from "../models/redis-faults";
import { leftovers } from "../models/redis-leftovers";
import type { Production } from "../production";
import { UnregisteredConsumers } from "./delivery-consumers";
import { DeliveryLedger, type Ending } from "./delivery-ledger";
import { TailReader } from "./delivery-tail";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const TOPIC = "work.items";
/** Without a group, so nothing trims it. */
const TAIL_TOPIC = "notes";
const SUBSCRIPTION = "a";
/** By then a consumer has trimmed what it has settled. */
const TRIM_MS = 1_000;
/** Longer than a handler works, and than a command takes to fail after it. */
const END_MS = 150_000;
const GAPS: Domain = [0, 10, 500, 20_000, 65_000];
const STOPS: Domain = ["never", 100, 5_000, 40_000];
/** Shorter than a heartbeat, longer than one, longer than a lease, and longer than two. */
const DURATIONS: Domain = [0, 500, 20_000, 70_000, 130_000];
const ACTIONS: Domain = ["commit", "retry", "park-pending", "dead-letter"];
/** Longer than an output stream lives, and longer than a receipt does. */
const IDLE_MS: Readonly<Record<string, number>> = { day: 1.1 * DAY_MS, week: 8 * DAY_MS };
/** Faults that are not fixed. A case excuses exactly them. Remove one here with its fix. */
const KNOWN_FAULTS: ReadonlySet<string> = new Set([
  // When Redis loses the group or the last entry that a consumer has just got, the consumer takes it for a defect
  // of its own and ends with a panic. Core starts again and goes on, so the loss costs a restart.
  "lost-delivery-is-a-panic",
  // A read that arrives after its consumer was removed puts the name of the consumer back, and nothing removes it
  // again. A consumer that has stood still for longer than its registration lives, or whose registration Redis
  // has lost, registers again within 10 s, and leaves its name when it ends before that.
  "unregistered-consumer-stays",
  // When a command that keeps a subscription registered fails in an outage, production disconnects the connection
  // that the subscription reads on. If that connection has not given up yet, ioredis never settles the read, so
  // the subscription neither goes on nor ends. Core keeps running and handles nothing more until someone restarts it.
  "subscription-stops-for-good",
]);
const FAILURE = {
  kind: "handler-error",
  errorTag: "Synthetic",
  errorMessage: "fails",
} as const;

function actionOf(name: Ending): RawDeliveryAction {
  switch (name) {
    case "retry":
      return { disposition: "retry", failure: FAILURE };
    case "dead-letter":
      return { disposition: "dead-letter", reason: FAILURE };
    default:
      return { disposition: name };
  }
}

type ManagedContext = Exclude<EventDeliveryContext, { readonly mode: "tail" }>;
type RawBus = ReturnType<typeof connectSimulatedBus>["bus"];
type Subscribed = Awaited<ReturnType<RawBus["subscribe"]>>;

/**
 * Consumers of one group and a reader without a group, on production's bus. The handlers are synthetic. A
 * subscription that ends takes its process down, as the runner's does in Core.
 */
export const delivery: Scenario = {
  name: "delivery",
  limits: { events: 30_000, eventsPerInstant: 2_000, virtualMs: 20 * DAY_MS },
  // Every remaining attempt may run into a lease that has to end first.
  recoveryMs: 10 * MINUTE_MS,
  rates: {
    crash: [0, 0.002, 0.01],
    pause: [0, 0, 0.002, 0.01],
    stall: [0, 0, 0.002, 0.01],
    outage: [0, 0, 0.002, 0.01],
    "redis-restart": [0.002, 0.01],
    "redis-down": [0.5],
    "redis-full": [0.002, 0.01],
    net: [0, 0, 0.01, 0.05],
    send: [0, 0.02, 0.1],
    reply: [0, 0.02, 0.1],
    late: [0, 0, 0.02],
    order: [0, 0.1],
    unsent: [0, 0.5],
    gap: [0.5],
    stop: [0, 0.4],
    action: [0, 0.3, 0.8],
    work: [0, 0.4, 0.8],
    clock: [0, 0, 0.003],
    suspend: [0, 0, 0.001],
    skew: [0, 0.5],
    cpu: [0, 0, 0.03],
  },
  parameters(random) {
    const pick = <T>(...values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
    return {
      group: pick("single", "pair", "ordered"),
      tail: pick("none", "none", "begin", "begin", "begin", "begin", "begin", "now"),
      messages: pick(1, 2, 3, 5),
      redis: pick("blips", "outages"),
      trouble: pick("none", "none", "none", "refuses", "loses"),
      connections: pick(SUBSCRIBER_CONNECTIONS, SUBSCRIBER_CONNECTIONS, 2, 1),
      idle: pick("none", "none", "none", "none", "day", "week"),
    };
  },
  exhaustive: ["single", "pair", "ordered"].map((group) => ({
    group,
    tail: "none",
    messages: 1,
    redis: "blips",
  })),
  simpler: (parameters) => [
    ...Object.entries({
      group: "single",
      tail: "none",
      redis: "blips",
      trouble: "none",
      connections: SUBSCRIBER_CONNECTIONS,
      idle: "none",
    })
      .filter(([name, value]) => (parameters[name] ?? value) !== value)
      .map(([name, value]) => ({ ...parameters, [name]: value })),
    ...(Number(parameters.messages) > 1
      ? [{ ...parameters, messages: Number(parameters.messages) - 1 }]
      : []),
  ],
  create: (input) => Promise.resolve(new DeliveryWorld(input)),
};

class DeliveryWorld implements World {
  readonly processes: SimulatedProcess[];
  readonly services: World["services"];
  readonly #simulation: Simulation;
  readonly #eventBus: Production["eventBus"];
  readonly #redis: SimulatedRedis;
  readonly #ledger: DeliveryLedger;
  readonly #disturbances: Disturbances;
  readonly #publisher: SimulatedProcess;
  readonly #tails = new Map<string, TailReader>();
  readonly #stopping = new Set<Generation>();
  readonly #total: number;
  readonly #tail: string;
  readonly #ordered: boolean;
  readonly #outages: boolean;
  readonly #trouble: string;
  readonly #connections: number;
  /** How long everything stands still after the work, unless that has been. */
  #idleMs: number;
  #publish: (name: string) => void = () => {};
  #published = 0;
  #probes = 0;
  #probedAt = 0;
  /** When Redis last lost writes. */
  #lostAt = Number.NEGATIVE_INFINITY;
  readonly #unregistered: UnregisteredConsumers;

  constructor(input: {
    readonly simulation: Simulation;
    readonly production: Production;
    readonly parameters: Parameters;
  }) {
    const { simulation, production, parameters } = input;
    this.#simulation = simulation;
    this.#eventBus = production.eventBus;
    this.#total = Number(parameters.messages);
    this.#tail = String(parameters.tail);
    this.#ordered = parameters.group === "ordered";
    this.#outages = parameters.redis === "outages";
    // The parameters from here on are absent in older cases.
    this.#trouble = String(parameters.trouble ?? "none");
    this.#connections = Number(parameters.connections ?? SUBSCRIBER_CONNECTIONS);
    this.#idleMs = IDLE_MS[String(parameters.idle)] ?? 0;
    this.#redis = new SimulatedRedis(simulation);
    this.#disturbances = new Disturbances(simulation, () => ["core", "peer", "publisher"]);
    const group = this.#eventBus.managedRedisPhysicalGroup("work", SUBSCRIPTION);
    this.#unregistered = new UnregisteredConsumers(this.#redis, TOPIC, group);
    this.#ledger = new DeliveryLedger({
      simulation,
      redis: this.#redis,
      disturbances: this.#disturbances,
      topic: TOPIC,
      group,
      ordered: this.#ordered,
      isStopping: (generation) => this.#stopping.has(generation),
    });
    this.#redis.onRestart(({ lost, before }) => {
      if (lost === 0) return;
      this.#lostAt = simulation.now;
      this.#ledger.forget();
      this.#unregistered.forgotten(before);
    });
    const faults = new RedisFaults(simulation, this.#redis, {
      restarts: this.#trouble === "loses" ? "recent" : undefined,
      full: this.#trouble === "refuses",
      outlastsRetries: this.#outages,
    });
    this.services = [faults, { disturbAround: () => this.#disturbances.observe() }];
    this.processes = [this.#consumer("core")];
    if (parameters.group === "pair") this.processes.push(this.#consumer("peer"));
    this.#publisher = this.#createPublisher();
    this.#submit(1);
  }

  #consumer(name: string): SimulatedProcess {
    const boot = (generation: Generation): void =>
      generation.task("startup", async () => {
        try {
          await this.#start(generation, process);
        } catch (error) {
          if (error instanceof SimulationStopped) throw error;
          this.#exit(process, generation, error instanceof Error ? error.message : String(error));
        }
      });
    const process: SimulatedProcess = new SimulatedProcess(
      this.#simulation,
      name,
      boot,
      this.#outages ? redisOutages(true) : undefined,
    );
    process.startAfter(0);
    return process;
  }

  /** Core ends when a subscription does, so one must not end for nothing. */
  #exit(process: SimulatedProcess, generation: Generation, reason: string): void {
    this.#disturbances.observe();
    if (!this.#disturbances.couldFail(generation)) {
      this.#simulation.violation({
        invariant: "subscription-lives",
        operation: reason,
        detail: `${generation.id} ended although none of its commands can have failed: ${reason}`,
      });
    }
    process.exit(reason);
  }

  async #start(generation: Generation, process: SimulatedProcess): Promise<void> {
    const { bus, redis } = connectSimulatedBus({
      generation,
      redis: this.#redis,
      eventBus: this.#eventBus,
      resend: this.#outages || "always",
      connections: this.#connections,
      onLog: (event) => {
        if (event === "event_bus.subscription_maintenance_failed")
          generation.after("end-of-subscription", END_MS, () =>
            this.#requireEnd(generation, process),
          );
      },
    });
    const deadLetter = new this.#eventBus.RedisEventDeadLetter({
      redis,
      encryptionKey: new Uint8Array(32),
    });
    const group = await bus.subscribe(
      TOPIC,
      {
        mode: "work",
        subscriptionId: SUBSCRIPTION,
        startFrom: "beginning",
        ordered: this.#ordered,
      },
      (message, context) =>
        this.#handle(generation, bus, nameOf(message), context as ManagedContext),
      { deadLetter },
    );
    this.#watch("group", group, generation, process);
    if (this.#tail !== "none") await this.#startTail(bus, generation, process);
    generation.note("ready");
    const at = this.#simulation.choose(`stop:${generation.id}`, STOPS);
    if (at !== "never")
      generation.after("stop", Number(at), () => this.#stop(bus, generation, process));
  }

  async #startTail(bus: RawBus, generation: Generation, process: SimulatedProcess): Promise<void> {
    const reader = new TailReader({
      simulation: this.#simulation,
      redis: this.#redis,
      topic: TAIL_TOPIC,
      generation,
      offset: this.#tail,
    });
    const subscribed = await bus.subscribe(
      TAIL_TOPIC,
      { mode: "tail", offset: { type: this.#tail === "now" ? "now" : "begin" } },
      (_, { cursor }) => {
        reader.read(cursor);
        return Promise.resolve({ disposition: "commit" });
      },
      {},
    );
    if (this.#connections === 1 && subscribed.isErr()) {
      generation.note(`has no connection for the tail: ${subscribed.error.message}`);
      return;
    }
    this.#watch("tail", subscribed, generation, process);
    reader.expect();
    this.#tails.set(process.name, reader);
  }

  #watch(
    label: string,
    started: Subscribed,
    generation: Generation,
    process: SimulatedProcess,
  ): void {
    if (started.isErr()) throw started.error;
    const { done } = started.value;
    generation.task(label, async () => {
      const reason = await done.then(
        (ended) => (ended.isErr() ? ended.error.message : "ended"),
        (error: unknown) => this.#requireNoPanic(label, generation, error),
      );
      if (this.#stopping.has(generation)) return;
      this.#exit(process, generation, `${label}: ${reason}`);
    });
  }

  /** A subscription that has given up must end, because only its end makes Core start again. */
  #requireEnd(generation: Generation, process: SimulatedProcess): void {
    if (this.#stopping.has(generation)) return;
    if (KNOWN_FAULTS.has("subscription-stops-for-good")) {
      process.exit("someone has noticed that it handles nothing");
      return;
    }
    this.#simulation.violation({
      invariant: "subscription-ends-when-it-gives-up",
      operation: "subscription_maintenance_failed",
      detail: `${generation.id} has given up its subscription ${END_MS} ms ago, but the subscription has not ended`,
    });
  }

  #requireNoPanic(label: string, generation: Generation, error: unknown): string {
    if (error instanceof SimulationStopped) throw error;
    const message = error instanceof Error ? error.message : String(error);
    const isAboutLoss =
      this.#lostAt >= generation.startedAt &&
      message.startsWith("Managed Redis delivery state is invalid: ");
    if (isAboutLoss && KNOWN_FAULTS.has("lost-delivery-is-a-panic")) return message;
    return this.#simulation.violation({
      invariant: "delivery-does-not-panic",
      operation: `${label}: ${message}`,
      detail: `The subscription ended with a defect: ${message}`,
    });
  }

  #stop(bus: RawBus, generation: Generation, process: SimulatedProcess): void {
    this.#stopping.add(generation);
    generation.task("shutdown", async () => {
      // Core ends anyway when a step of its shutdown fails.
      await bus.close().catch((error: unknown) => {
        if (error instanceof SimulationStopped) throw error;
        generation.note(`could not close its bus: ${error instanceof Error ? error.message : ""}`);
      });
      process.restart();
    });
  }

  async #handle(
    generation: Generation,
    bus: RawBus,
    name: string,
    { attempt, cursor: id, leaseDeadline, signal }: ManagedContext,
  ): Promise<RawDeliveryAction> {
    const { MANAGED_REDIS_LEASE_MS } = this.#eventBus;
    const leasedAt =
      leaseDeadline - MANAGED_REDIS_LEASE_MS - this.#redis.wallNow() + this.#simulation.now;
    const run = this.#ledger.begin({ id, attempt, generation, signal, leasedAt });
    const key = `(${name}/${attempt} ${generation.id})`;
    generation.note(`handles ${name}, attempt ${attempt}`);
    if (this.#connections < SUBSCRIBER_CONNECTIONS || this.#idleMs > 0)
      await this.#reply(generation, bus, name);
    const work = Number(
      this.#simulation.choose(this.#simulation.uniqueId(`work:${key}`), DURATIONS),
    );
    if (work > 0) await new Promise<void>((done) => generation.after("work", work, done));
    const action = this.#simulation.choose(
      this.#simulation.uniqueId(`action:${key}`),
      ACTIONS,
    ) as Ending;
    generation.note(`ends ${name}: ${action}`);
    if (run) run.ending = action;
    return actionOf(action);
  }

  /** A handler publishes what it has done. It must not wait for a connection that only subscriptions give back. */
  async #reply(generation: Generation, bus: RawBus, name: string): Promise<void> {
    const message = { topic: `out.req.${name}`, type: "synthetic", data: { name } };
    try {
      await bus.publish(message, message);
    } catch (error) {
      if (error instanceof SimulationStopped) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      generation.note(`could not publish what it did: ${reason}`);
      this.#disturbances.observe();
      if (this.#disturbances.couldFail(generation)) return;
      this.#simulation.violation({
        invariant: "publishing-makes-progress",
        operation: reason,
        detail: `${generation.id} could not publish although none of its commands can have failed: ${reason}`,
      });
    }
  }

  #createPublisher(): SimulatedProcess {
    const publisher = new SimulatedProcess(this.#simulation, "publisher", (generation) =>
      generation.task("startup", () => {
        const { bus } = connectSimulatedBus({
          generation,
          redis: this.#redis,
          eventBus: this.#eventBus,
          resend: "always",
        });
        this.#publish = (name) =>
          generation.task(`publish(${name})`, async () => {
            for (const topic of [TOPIC, TAIL_TOPIC]) await this.#publishTo(bus, topic, name);
            this.#published += 1;
          });
        return Promise.resolve();
      }),
    );
    publisher.startAfter(0);
    return publisher;
  }

  /** Who publishes hears of a failure, so what is not in Redis then is not lost silently. */
  async #publishTo(bus: RawBus, topic: string, name: string): Promise<void> {
    const message = { topic, type: "synthetic", data: { name } };
    try {
      await bus.publish(message, message);
    } catch (error) {
      if (error instanceof SimulationStopped || this.#trouble === "none") throw error;
      this.#simulation.note(
        `${name} is refused for ${topic}: ${error instanceof Error ? error.message : ""}`,
      );
    }
  }

  #submit(index: number): void {
    this.#simulation.schedule({
      id: `message-${index} is due`,
      at: this.#simulation.now + Number(this.#simulation.choose(`gap:message-${index}`, GAPS)),
      owner: undefined,
      run: () => {
        this.#publish(`message-${index}`);
        if (index < this.#total) this.#submit(index + 1);
      },
    });
  }

  get submitted(): boolean {
    return this.#published >= this.#total && this.#idleMs === 0;
  }

  check(): void {
    this.#ledger.observe();
    this.#unregistered.observe();
    this.#disturbances.observe();
    if (this.#idleMs > 0 && this.#published >= this.#total && this.outstanding().length === 0)
      this.#standStill();
  }

  /** Nobody uses the system for days. The time costs nothing, because no process polls Redis in it. */
  #standStill(): void {
    const ms = this.#idleMs;
    this.#idleMs = 0;
    this.#simulation.note(`everything stands still for ${ms} ms`);
    for (const process of this.processes) process.restart(ms);
    this.#simulation.schedule({
      id: "the days are over",
      at: this.#simulation.now + ms,
      owner: undefined,
      run: () => {
        const output = this.#redis.keyspace.keys().find((key) => key.includes(":out.req."));
        if (output === undefined) return;
        this.#simulation.violation({
          invariant: "output-streams-expire",
          operation: "publish-output",
          detail: `${output} is still there after ${ms} ms`,
        });
      },
    });
  }

  afterFaults(): void {
    this.#idleMs = 0;
  }

  outstanding(): readonly string[] {
    const waiting = this.#ledger.open.map(({ name }) => `${name} is not settled`);
    if (this.#published < this.#total + this.#probes) waiting.push("a message is not published");
    for (const process of this.processes) {
      if (!process.generation?.alive) waiting.push(`${process.name} is down`);
      const tail = this.#tails.get(process.name);
      if (tail?.generation === process.generation && tail?.misses)
        waiting.push("a reader of the tail misses an entry");
    }
    // Until then a consumer cannot start, and nothing trims.
    if (this.#redis.isFull) waiting.push("Redis is still full");
    if (waiting.length > 0 || this.#probes === 0) return waiting;
    const left = leftovers(this.#redis, {
      keptTopics: [TAIL_TOPIC],
      keptConsumers: KNOWN_FAULTS.has("unregistered-consumer-stays")
        ? this.#unregistered.names
        : undefined,
    });
    // A consumer that ends within 100 ms of a commit does not trim. The next commit does it.
    const waitsForTrim = left.some((text) => text.includes("settled entries"));
    if (waitsForTrim && this.#simulation.now > this.#probedAt + TRIM_MS && this.#probes < 3)
      this.probe();
    return left;
  }

  probe(): void {
    this.#probes += 1;
    this.#probedAt = this.#simulation.now;
    this.#submit(this.#total + this.#probes);
  }

  close(): void {
    this.#publisher.reclaim();
  }
}

function nameOf(message: unknown): string {
  return /"name":"([^"]+)"/u.exec(JSON.stringify(message))?.[1] ?? "unknown";
}
