import type { ClientSession } from "../../models/native-client";
import { kindOf, type Scene } from "./scene";

/** The longest pause between two tries of a client, with room for tries that a fault ends. */
const PATIENCE_MS = 5 * 60_000;
/** A client gives a try up when it takes longer. */
const TRY_MS = 10_000;

const LINKS = ["http>", "http<"];

/** A client that has a network and a server finds its way back without its user. */
export class Returning {
  /** Since when each client could be online, but is not. */
  readonly #waiting = new Map<ClientSession, number>();

  constructor(
    private readonly scene: Scene,
    /** Whether Core serves requests now. */
    private readonly isServing: () => boolean,
  ) {}

  check(): void {
    const isServing = this.isServing();
    for (const session of this.scene.live) this.#check(session, isServing);
  }

  /** Whether the network still brings something so late that no try can work until then. */
  #isTooSlow({ generation }: ClientSession): boolean {
    if (generation.isStalledFor(TRY_MS)) return true;
    const latest = this.scene.simulation.now + TRY_MS;
    return LINKS.some((link) => (generation.channels.get(link)?.at ?? 0) > latest);
  }

  #check(session: ClientSession, isServing: boolean): void {
    const { simulation } = this.scene;
    const { client, browser } = session;
    const couldBeOnline =
      isServing &&
      client !== undefined &&
      client.connectionState !== "online" &&
      browser.onLine &&
      !browser.isHidden &&
      !this.scene.isFrozen(session) &&
      !this.#isTooSlow(session) &&
      this.scene.signOuts?.hasSession(session.name) !== false;
    if (!couldBeOnline) return void this.#waiting.delete(session);
    const since = this.#waiting.get(session) ?? simulation.now;
    this.#waiting.set(session, since);
    if (simulation.now - since < PATIENCE_MS) return;
    simulation.violation({
      invariant: "a-client-comes-back-online",
      operation: kindOf(session),
      detail: `${session.generation.id} is ${client.connectionState} since ${since} ms, with a network and a server`,
    });
  }
}
