import path from "node:path";
import type { Domain } from "../../engine/decisions";
import type { SimulatedCore } from "../../models/core-base";
import { extendWithCards, loadCards } from "../../models/workflow-cards";
import { DATABASES, OWNER } from "../../native-production";
import type { Production } from "../../production";
import type { RunPeople } from "../core/run-users";
import { startRuns } from "../core/run-work";
import { NONE, type Extra, type Users } from "./extras";
import { RunViews } from "./run-views";
import type { NativeState } from "./state";

/** Which of the first conversations has the workflows. */
const PLACES: Domain = [0, 1];

/** Users of the native surface who start workflows. No run there can wait for a reply. */
class ConversationPeople implements RunPeople {
  readonly asker: RunPeople["asker"];
  readonly #waiting: Array<() => void> = [];

  constructor(
    private readonly state: NativeState,
    threadId: string,
  ) {
    this.asker = {
      platform: "native",
      sessionId: `native:${threadId}`,
      userId: OWNER,
      isGone: () => this.state.history.thread(threadId).deleted,
    };
  }

  act(what: string, delay: number, act: (core: SimulatedCore) => void): void {
    const { simulation } = this.state;
    simulation.schedule({
      id: simulation.uniqueId(`user ${what}`),
      at: simulation.now + delay,
      owner: undefined,
      run: () => {
        const { live } = this.state;
        if (live?.generation.alive) return act(live);
        this.#waiting.push(() => this.act(what, 0, act));
      },
    });
  }

  /** Lets them go on once Core is there, each in an event of its own, so that Core can end only after that. */
  look(): void {
    if (!this.state.live?.generation.alive) return;
    for (const goOn of this.#waiting.splice(0)) goOn();
  }

  hear(index: number): void {
    this.state.simulation.violation({
      invariant: "only-discord-has-replies",
      operation: "waitForReply",
      detail: `A run of the native surface has begun wait-${index}, which nobody can end`,
    });
  }
}

/** Workflows that users and triggers of the native surface start, with their cards in a conversation. */
export async function runExtra(
  state: NativeState,
  production: Production,
  users: Users,
): Promise<Extra> {
  const place = Number(state.simulation.choose("place:runs", PLACES));
  const people = new ConversationPeople(state, state.history.order[place]!);
  const database = path.join(state.directory, DATABASES.workflows);
  const runs = await startRuns(state, production, people, database);
  const withCards = extendWithCards(await loadCards(production));
  const views = new RunViews(state, runs.tables, users.scene);
  return {
    ...NONE,
    async extendCore(core) {
      const cards = await withCards(core);
      const extension = await runs.extendCore(core);
      return { ...extension, parts: { ...cards.parts, ...extension.parts } };
    },
    check() {
      people.look();
      runs.check.check();
      views.check();
    },
    unfinished: () => [...runs.unfinished(), ...views.unfinished()],
    checkRest: () => views.requireMarks(),
    afterFaults: runs.afterFaults,
    close: () => runs.tables.close(),
  };
}
