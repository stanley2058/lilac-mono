import type { Domain } from "../../engine/decisions";
import type { ClientSession } from "../../models/native-client";
import { readyTurns } from "../client/checks";
import { viewOf } from "../client/scene";
import type { Check } from "../core/state";
import type { Users } from "./extras";
import type { NativeState } from "./state";

const DECISIONS: Domain = ["keeps", "stops", "rewinds", "archives", "deletes"];
/** After the agent has begun something. */
const DELAYS: Domain = [3_000, 0, 10, 30_000];

type Thought = { readonly about: string; readonly message: string; readonly act: string };

/**
 * Users who stop a run, take its message back, or put its conversation away while something that it has begun still
 * works. They seldom meet that by accident.
 */
export class SecondThoughts implements Check {
  readonly #thoughts = new Set<Thought>();

  constructor(
    private readonly state: NativeState,
    private readonly users: Users,
  ) {}

  /** The agent has begun something for this message. */
  offer(about: string, message: string): void {
    const { simulation } = this.state;
    const act = String(simulation.choose(`regret:${about}`, DECISIONS));
    if (act === "keeps") return;
    const delay = Number(simulation.choose(`quit:${about}`, DELAYS));
    simulation.schedule({
      id: `a user has a second thought about ${about}`,
      at: simulation.now + delay,
      owner: undefined,
      run: () => this.#thoughts.add({ about, message, act }),
    });
  }

  check(): void {
    for (const thought of this.#thoughts) if (this.#follow(thought)) this.#thoughts.delete(thought);
  }

  /** Returns whether nothing is left to do. */
  #follow({ about, message, act }: Thought): boolean {
    const { history } = this.state;
    const threadId = this.state.threadOf(message);
    if (!threadId || history.thread(threadId).deleted) return true;
    const session = this.#sessionWith(threadId);
    if (!session) return false;
    switch (act) {
      case "stops":
        return this.#stop(session, threadId, about);
      case "rewinds":
        return this.#rewind(session, message);
      default:
        return this.#putAway(session, threadId, act);
    }
  }

  #sessionWith(threadId: string): ClientSession | undefined {
    const scene = this.users.scene();
    return scene.live.find(
      (session) =>
        session.threadId === threadId &&
        session.client?.connectionState === "online" &&
        !scene.isFrozen(session),
    );
  }

  #stop(session: ClientSession, threadId: string, about: string): boolean {
    if (!session.isBusy(threadId)) return true;
    this.users
      .scene()
      .act(session, `stops the run because of ${about}`, () => this.users.actions().stop(session));
    return true;
  }

  /** The page offers it only while no turn runs. At the end it would take the last message of the case back. */
  #rewind(session: ClientSession, message: string): boolean {
    if (this.state.simulation.faultsStopped) return true;
    if (session.isBusy(session.threadId!)) return false;
    const input = this.state.history.inputs.find(({ text }) => text.split(/[ ,]/u)[0] === message);
    const turns = readyTurns(viewOf(session));
    const index = turns.findIndex(({ turnId }) => turnId === input?.turnId);
    if (index >= 0) this.users.rewind(session, turns.length - index);
    return true;
  }

  /** One conversation is never deleted, because the case ends in it. */
  #putAway(session: ClientSession, threadId: string, act: string): boolean {
    const scene = this.users.scene();
    const isLast = [...scene.history.threads.values()].every(
      ({ id, kind, deleted }) => id === threadId || deleted || kind === "dm",
    );
    const where = scene.nameOf(threadId);
    const actions = this.users.actions();
    if (act === "archives" || isLast)
      scene.act(session, `archives ${where}`, () =>
        actions.change(session, threadId, { archived: true }),
      );
    else scene.act(session, `deletes ${where}`, () => actions.delete(session, threadId));
    return true;
  }
}
