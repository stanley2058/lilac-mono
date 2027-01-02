import type { Domain } from "../../engine/decisions";
import { isUnfinished } from "../../models/discord/view";
import type { CoreState } from "./state";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const SLEEPS: Domain = [0, 120 * MINUTE_MS, DAY_MS + 60 * MINUTE_MS, 8 * DAY_MS];
/** Somebody sets the clock of the host, or it follows a time server after a long drift. */
const JUMPS: Domain = [0, MINUTE_MS, -MINUTE_MS, 60 * MINUTE_MS];
const MOST_JUMPS = 2;
/** Around the seven days for which Core keeps the receipt of a request. */
const IDLE_DAYS: Domain = [0, 1, 8, 40];
/** Maintenance runs once a minute. */
const MAINTAINED_AFTER_MS = 130_000;
/** For work that takes longer, the next message follows without the days before it. */
const PATIENCE_MS = 5 * MINUTE_MS;
/** Longer than the relay needs to begin with an answer, or to go on to its next message. */
const REWRITTEN_WITHIN_MS = 5_000;

/**
 * The clocks of a case. The one of the host, which Core and Redis share, can jump. And between two messages days can
 * pass in which nobody writes. They pass at once, as for a computer that sleeps: its timers wait, and its clock goes on.
 */
export class Calendar {
  #jumps = 0;
  #idle:
    | {
        readonly message: string;
        readonly days: number;
        readonly since: number;
        readonly resume: () => void;
      }
    | undefined;

  constructor(
    private readonly state: CoreState,
    private readonly isSettled: () => boolean,
  ) {}

  #sleep(ms: number): void {
    if (ms === 0) return;
    this.state.keepOutputs();
    this.state.simulation.disturb(0);
    this.state.simulation.suspend(ms);
  }

  /** The scenario asks this after each event, as it asks for crashes. */
  disturbAround(event: string): void {
    const { simulation, parameters } = this.state;
    if (simulation.includes("sleep"))
      this.#sleep(Number(simulation.choose(`sleep:core@${event}`, SLEEPS)));
    if (parameters.clock !== "jumps" || this.#jumps === MOST_JUMPS) return;
    const jump = Number(simulation.choose(`jump:core@${event}`, JUMPS));
    if (jump === 0) return;
    this.#jumps += 1;
    // What waits for a time of the clock waits longer after a jump back.
    simulation.disturb(Math.max(0, -jump));
    for (const host of ["core", "redis"]) simulation.setClock(host, jump);
  }

  /** Calls `resume` before a message is written, possibly many days after all work has ended. */
  before(message: string, resume: () => void): void {
    const { simulation, parameters } = this.state;
    const days =
      parameters.clock === "days" ? Number(simulation.choose(`idle:${message}`, IDLE_DAYS)) : 0;
    if (days === 0) return resume();
    this.#idle = { message, days, since: simulation.now, resume };
  }

  /** Redis delivers such a message or request again. After days, Core would not know that it has answered it. */
  get #isUnacknowledged(): boolean {
    const { redis } = this.state;
    return ["evt.adapter", "cmd.request"]
      .map((topic) => redis.keyspace.stream(redis.streamKey(topic)))
      .flatMap((stream) => [...(stream?.groups.values() ?? [])])
      .some(({ pending }) => pending.length > 0);
  }

  /** Redis keeps the output of a run for a day, so the relay must have read it by then. */
  get #isRelaying(): boolean {
    const { chat, simulation } = this.state;
    const messages = chat.answers.map(({ id }) => chat.server.get(id)!);
    if (
      messages.some((message) => isUnfinished(message) && chat.rest.writers.get(message.id)?.alive)
    )
      return true;
    if (!this.state.hasUnsettledAnswer) return false;
    // A later start of Core writes such an answer again, one message after the other, also over finished ones.
    const writtenAt = messages.map(({ payload }) =>
      Date.parse(payload.edited_timestamp ?? payload.timestamp),
    );
    const isRewritten = writtenAt.some((at) => simulation.wallNow - at < REWRITTEN_WITHIN_MS);
    const startedAt = this.state.live?.generation.startedAt ?? simulation.now;
    return isRewritten || simulation.now - startedAt < REWRITTEN_WITHIN_MS;
  }

  check(): void {
    const { simulation } = this.state;
    const idle = this.#idle;
    if (!idle) return;
    const isOver = simulation.now - idle.since > PATIENCE_MS;
    if (!isOver && (!this.isSettled() || this.#isUnacknowledged || this.#isRelaying)) return;
    this.#idle = undefined;
    if (isOver) return idle.resume();
    this.state.keepOutputs();
    simulation.suspend(idle.days * DAY_MS);
    const at = simulation.now + MAINTAINED_AFTER_MS;
    simulation.schedule({
      id: `users come back for ${idle.message}`,
      at,
      owner: undefined,
      run: idle.resume,
    });
  }
}
