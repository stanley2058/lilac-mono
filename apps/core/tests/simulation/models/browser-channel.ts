import type { Domain } from "../engine/decisions";
import type { Generation, Simulation } from "../engine/simulation";

/** A page hears what another one said after this time at most. */
export const CHANNEL_MS = 600;
const DELAYS: Domain = [0, 2, 40, CHANNEL_MS];

type Listener = (event: { readonly data: unknown }) => void;
type Member = {
  readonly page: Generation;
  readonly listeners: Set<Listener>;
  /** When the last message arrives. A channel keeps their order. */
  lastAt: number;
};

/** One `BroadcastChannel` between the pages of a browser. A page hears nothing from before its start. */
export class BrowserChannel {
  readonly #members = new Set<Member>();

  constructor(private readonly simulation: Simulation) {}

  open(page: Generation) {
    const member: Member = { page, listeners: new Set(), lastAt: 0 };
    this.#members.add(member);
    page.onEnd(() => this.#members.delete(member));
    return {
      addEventListener: (_: "message", listener: Listener) => void member.listeners.add(listener),
      removeEventListener: (_: "message", listener: Listener) =>
        void member.listeners.delete(listener),
      postMessage: (message: unknown) => this.#post(member, structuredClone(message)),
      close: () => void this.#members.delete(member),
    };
  }

  #post(sender: Member, data: unknown): void {
    const { simulation } = this;
    for (const member of this.#members) {
      if (member === sender) continue;
      const id = simulation.uniqueId(`${member.page.id} hears ${sender.page.process}`);
      const delay = Number(simulation.choose(`notice:${id}`, DELAYS));
      member.lastAt = Math.max(member.lastAt, simulation.now + delay);
      simulation.schedule({
        id,
        at: member.lastAt,
        owner: member.page,
        run: () => {
          for (const listener of member.listeners) listener({ data });
        },
      });
    }
  }
}
