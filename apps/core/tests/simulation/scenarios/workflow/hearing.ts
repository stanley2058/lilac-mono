import type { LilacBus } from "@stanley2058/lilac-event-bus";
import type { Simulation } from "../../engine/simulation";
import type { Production } from "../../production";
import type { SimulatedRedis } from "../../models/redis";

type Event = {
  readonly type: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly data: unknown;
};

/** What a message still needs from a stream to a reader that waits for it. */
const DELIVERY_MS = 2_000;

/**
 * What the engine has heard of each agent, and which ones it gave up as idle. An agent that said something
 * within the idle timeout is not idle.
 */
export class Hearing {
  /** Requests that the engine interrupted because their agents were idle. */
  readonly idle = new Set<string>();
  readonly #heard = new Map<string, number>();

  constructor(
    private readonly input: {
      readonly simulation: Simulation;
      readonly eventBus: Production["eventBus"];
      readonly redis: SimulatedRedis;
      readonly idleTimeoutMs: number;
      /** Since when no fault can keep a message from the engine. */
      readonly undisturbedSince: () => number | undefined;
    },
  ) {}

  /** The bus of the engine, which tells this object what passes. */
  attach(bus: LilacBus): LilacBus {
    const listened: LilacBus = { ...bus };
    listened.subscribeTopic = ((topic: string, mode: object, handle: Handler, policy: object) => {
      const hear: Handler = (event, context) => {
        this.#hears(event);
        return handle(event, context);
      };
      return Reflect.apply(bus.subscribeTopic, bus, [topic, mode, hear, policy]);
    }) as LilacBus["subscribeTopic"];
    listened.publish = ((type: string, data: object, options?: Options) => {
      if (type === this.input.eventBus.lilacEventTypes.CmdRequestMessage)
        this.#sends(data as { readonly queue: string }, options?.headers);
      return Reflect.apply(bus.publish, bus, [type, data, options]);
    }) as LilacBus["publish"];
    return listened;
  }

  /**
   * The engine handles the states of one agent one after the other, and publishes each change of a step before
   * it goes on. A lost reply can hold that up, so a state counts only while nothing disturbs the connection.
   */
  #hears({ type, headers }: Event): void {
    if (!headers?.request_id || !headers.workflow_dispatch_epoch) return;
    if (type === this.input.eventBus.lilacEventTypes.EvtRequestLifecycleChanged && !this.#isCalm())
      return;
    this.#heard.set(headers.request_id, this.input.simulation.now);
  }

  /** Only the interrupt of an idle agent names its dispatch in the headers. */
  #sends({ queue }: { readonly queue: string }, headers: Options["headers"]): void {
    if (queue !== "interrupt" || !headers?.workflow_dispatch_epoch) return;
    const requestId = headers.request_id!;
    if (this.idle.has(requestId)) return;
    this.idle.add(requestId);
    const { simulation, idleTimeoutMs } = this.input;
    simulation.note(`${requestId} is idle for the engine`);
    const heard = this.#heard.get(requestId);
    if (heard !== undefined && simulation.now - heard < idleTimeoutMs)
      this.#notIdle(requestId, `was heard ${simulation.now - heard} ms ago`);
    this.#requireSilence(requestId);
  }

  /** What the engine could have heard counts as well while nothing disturbs the connection. */
  #requireSilence(requestId: string): void {
    if (!this.#isCalm()) return;
    const { simulation, redis, idleTimeoutMs } = this.input;
    const last = redis.streams.get(`out.req.${requestId}`)?.at(-1);
    const age = last
      ? simulation.wallOf("core") - Number(last.fields.ts)
      : Number.POSITIVE_INFINITY;
    if (age < idleTimeoutMs - DELIVERY_MS) this.#notIdle(requestId, `spoke ${age} ms ago`);
  }

  /** Whether nothing has disturbed the connection for a whole idle timeout. */
  #isCalm(): boolean {
    const { simulation, idleTimeoutMs, undisturbedSince } = this.input;
    const since = undisturbedSince();
    return since !== undefined && simulation.now - since >= idleTimeoutMs;
  }

  #notIdle(requestId: string, why: string): never {
    return this.input.simulation.violation({
      invariant: "active-agent-is-not-idle",
      operation: "expireIdle",
      detail: `${requestId} ${why}, and the idle timeout is ${this.input.idleTimeoutMs} ms`,
    });
  }
}

type Handler = (event: Event, context: unknown) => unknown;
type Options = { readonly headers?: Readonly<Record<string, string>> };
