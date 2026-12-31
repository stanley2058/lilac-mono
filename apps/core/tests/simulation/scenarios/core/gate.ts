import type { Domain } from "../../engine/decisions";
import type { Generation } from "../../engine/simulation";
import type { GateInput } from "../../models/core";
import { namesIn } from "../../models/language-model";
import type { Check, CoreState } from "./state";

const VERDICTS: Domain = ["forward", "refuse", "error"];
/** How long the small model thinks. Production gives up after its own time limit, which this one never reaches. */
const DELAYS: Domain = [0, 500, 4_000];

/**
 * Stands for the small model that decides which messages in an active channel are for the bot. When it fails, the
 * router drops a batch of plain messages, and forwards a reply to the bot.
 */
export class SimulatedGate implements Check {
  readonly #checked = new Set<string>();
  /** The life of Core for which the gate has refused a message. */
  readonly #refusedIn = new Map<string, Generation>();

  constructor(private readonly state: CoreState) {}

  readonly decide = async (
    generation: Generation,
    { messages, context }: GateInput,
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
    for (const name of names) {
      if (isForwarded) refused.delete(name);
      // A stopping router forwards what the gate still thinks about, unless the gate fails.
      const isPassed = isForwarded || (isStopping() && verdict !== "error");
      if (isPassed || this.#hasRequest(name)) continue;
      refused.add(name);
      // A router that stops while the gate thinks may have forwarded the message already.
      if (isStopping()) this.#refusedIn.delete(name);
      else this.#refusedIn.set(name, generation);
    }
    if (verdict === "error") throw new Error("The gate has no answer");
    return { forward: isForwarded, reason: verdict };
  };

  /** What an earlier life of Core has made a request of is answered, even when this one asks the gate again. */
  #hasRequest(name: string): boolean {
    return [...this.state.requests.values()].some(({ inputs }) => inputs.includes(name));
  }

  /** The next life of Core can handle the event again, and has no gate for what is written while a request runs. */
  #isHandledAgain(name: string): boolean {
    return !this.#refusedIn.get(name)?.alive;
  }

  /** Nobody answers what the gate has refused. A later prompt can still have it for context. */
  check(): void {
    const { simulation, requests, refused } = this.state;
    for (const { id, inputs, queue } of requests.values()) {
      if (this.#checked.has(id)) continue;
      this.#checked.add(id);
      const unwanted = inputs.find((name) => refused.has(name) && !this.#isHandledAgain(name));
      if (unwanted === undefined) continue;
      simulation.violation({
        invariant: "refused-message-gets-no-request",
        operation: queue,
        detail: `The gate has refused ${unwanted}, but a request is for ${inputs.join(" ")}`,
      });
    }
  }
}
