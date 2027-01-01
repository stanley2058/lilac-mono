import type { Domain } from "../../engine/decisions";
import type { Generation } from "../../engine/simulation";
import type { GateInput } from "../../models/core";
import { namesIn } from "../../models/language-model";
import type { Check, CoreState } from "./state";

const VERDICTS: Domain = ["forward", "refuse", "error"];
/** How long the small model thinks. Production gives up after its own time limit, which this one never reaches. */
const DELAYS: Domain = [0, 500, 4_000];

/** As in production, how long the router asks a gate again that fails, and how long it waits before that. */
const FAILURE_LIMIT_MS = 30_000;
const waitAfter = (failures: number): number => Math.min(1_000 * 2 ** (failures - 1), 15_000);
/** The turns of a busy process can cost the last attempt its time. */
const TURNS_MS = 2_000;

type Failures = { readonly generation: Generation; readonly since: number; readonly count: number };

/**
 * Stands for the small model that decides which messages in an active channel are for the bot. When it fails, the
 * router forwards a reply to the bot. It asks again for a batch of plain messages, and drops it when that does not
 * help. Until then a message that mentions the bot can still take the batch into its request.
 */
export class SimulatedGate implements Check {
  readonly #checked = new Set<string>();
  /** The life of Core for which the gate has refused a message. */
  readonly #refusedIn = new Map<string, Generation>();
  /** What the gate has refused while the router stops, by session, until the router says that it obeys. */
  readonly #refusedAtStop = new Map<string, readonly string[]>();
  /** The batch that the gate has judged last, by session. */
  readonly #judged = new Map<string, readonly string[]>();
  /** The batch of each message that the router had given to another one before the gate refused it. */
  readonly #supersededWith = new Map<string, readonly string[]>();
  /** How often the gate has failed for a message in the newest life of Core. */
  readonly #failures = new Map<string, Failures>();

  constructor(private readonly state: CoreState) {}

  readonly decide = async (
    generation: Generation,
    { sessionId, messages, context }: GateInput,
    isStopping: () => boolean,
  ): Promise<{ forward: boolean; reason: string }> => {
    const { simulation, refused } = this.state;
    const names = messages.flatMap(({ text }) => namesIn(text));
    const id = simulation.uniqueId(`${generation.id}>gate/${names.at(-1) ?? "nobody"}`);
    const verdict = String(simulation.choose(`gate:${id}`, VERDICTS));
    const ms = Number(simulation.choose(`thinks:${id}`, DELAYS));
    if (ms > 0) {
      const { promise, resolve } = Promise.withResolvers<void>();
      generation.after(`gate/${names.at(-1) ?? "nobody"} thinks`, ms, resolve);
      await promise;
    }
    const isReply = context?.mode === "direct-reply-mention-disambiguation";
    const isForwarded = verdict === "forward" || (verdict === "error" && isReply);
    simulation.note(`gate ${verdict}s ${names.join(" ")}`);
    if (verdict === "refuse" && isStopping()) this.#refusedAtStop.set(sessionId, names);
    if (!isReply) this.#judged.set(sessionId, names);
    for (const name of names) {
      this.#supersededWith.delete(name);
      if (isForwarded) refused.delete(name);
      // A stopping router can have forwarded what the gate still thought about, unless the gate fails.
      const isPassed = isForwarded || (isStopping() && verdict !== "error");
      if (isPassed || this.#hasRequest(name)) continue;
      const left = verdict === "error" ? this.#timeLeft(generation, name) : -Infinity;
      if (left > TURNS_MS) continue;
      refused.add(name);
      // A router that stops while the gate thinks may have forwarded the message already.
      if (isStopping() || left >= 0) this.#refusedIn.delete(name);
      else this.#refusedIn.set(name, generation);
    }
    if (verdict === "error") throw new Error("The gate has no answer");
    return { forward: isForwarded, reason: verdict };
  };

  /** A router that stops obeys a gate that is quick enough. */
  readonly obeyed = (sessionId: string): void => {
    for (const name of this.#refusedAtStop.get(sessionId) ?? []) this.state.refused.add(name);
    this.#refusedAtStop.delete(sessionId);
  };

  /** A message that mentions the bot took the batch along first, so the router does not follow this verdict. */
  readonly superseded = (sessionId: string): void => {
    const batch = this.#judged.get(sessionId) ?? [];
    for (const name of batch) {
      if (this.state.refused.delete(name)) this.#supersededWith.set(name, batch);
    }
  };

  /** Counts another failure. The router asks again unless its next attempt comes later than its limit allows. */
  #timeLeft(generation: Generation, name: string): number {
    const { now } = this.state.simulation;
    const previous = this.#failures.get(name);
    const { since, count } =
      previous?.generation === generation ? previous : { since: now, count: 0 };
    this.#failures.set(name, { generation, since, count: count + 1 });
    return since + FAILURE_LIMIT_MS - now - waitAfter(count + 1);
  }

  /** What an earlier life of Core has made a request of is answered, even when this one asks the gate again. */
  #hasRequest(name: string): boolean {
    return [...this.state.requests.values()].some(({ inputs }) => inputs.includes(name));
  }

  /** The next life of Core can handle the event again, and has no gate for what is written while a request runs. */
  #isHandledAgain(name: string): boolean {
    return !this.#refusedIn.get(name)?.alive;
  }

  /** Whether the gate has refused a message, and no other message has taken it into this request. */
  #isUnwanted(name: string, inputs: readonly string[]): boolean {
    if (this.#isHandledAgain(name)) return false;
    const batch = this.#supersededWith.get(name);
    if (batch) return inputs.every((input) => batch.includes(input));
    return this.state.refused.has(name);
  }

  /** Nobody answers what the gate has refused. A later prompt can still have it for context. */
  check(): void {
    const { simulation, requests } = this.state;
    for (const { id, inputs, queue } of requests.values()) {
      if (this.#checked.has(id)) continue;
      this.#checked.add(id);
      const unwanted = inputs.find((name) => this.#isUnwanted(name, inputs));
      if (unwanted === undefined) continue;
      simulation.violation({
        invariant: "refused-message-gets-no-request",
        operation: queue,
        detail: `The gate has refused ${unwanted}, but a request is for ${inputs.join(" ")}`,
      });
    }
  }
}
