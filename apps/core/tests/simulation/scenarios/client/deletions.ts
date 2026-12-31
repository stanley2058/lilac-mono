import type { ClientSession } from "../../models/native-client";
import { OWNER } from "../../native-production";
import { KNOWN_FAULTS } from "./known-faults";
import type { Scene } from "./scene";

/** Which clients had a way to learn that a conversation is gone. */
export class Deletions {
  /** By conversation: the clients that Core has to tell, with the number of their connection at that moment. */
  readonly #expected = new Map<string, ReadonlyMap<ClientSession, number>>();

  readonly #deletedAt = new Map<string, number>();

  constructor(private readonly scene: Scene) {}

  /** After each change of the database. */
  observe(): void {
    const { history, live, simulation } = this.scene;
    for (const { id, deleted, archived } of history.threads.values()) {
      if (!deleted || this.#expected.has(id)) continue;
      const isListed = !archived && !history.settled(OWNER).has(id);
      const told = live.filter(
        ({ client, threadId }) =>
          client?.connectionState === "online" && (isListed || threadId === id),
      );
      this.#deletedAt.set(id, simulation.wallNow);
      this.#expected.set(id, new Map(told.map((session) => [session, session.connections])));
    }
  }

  /** Whether this client still shows a deleted conversation because Core did not tell it. */
  isExcused(session: ClientSession, threadId: string): boolean {
    if (!KNOWN_FAULTS.has("deletion-is-not-announced")) return false;
    const connection = this.#expected.get(threadId)?.get(session);
    if (connection !== undefined && session.list?.removed.has(threadId)) return false;
    return connection !== session.connections;
  }

  /**
   * Whether the browser still has a deleted conversation because Core told no tab. A tab that hears of it removes
   * it, but one that deletes a conversation itself leaves the copies to what Core tells it.
   */
  areCopiesExcused(threadId: string): boolean {
    if (!KNOWN_FAULTS.has("deletion-is-not-announced")) return false;
    return !this.scene.opened.some(({ page, list }) => page && list?.removed.has(threadId));
  }

  /** Whether the browser got this draft after the end of its conversation. */
  isDraftExcused(threadId: string, storedAt: number): boolean {
    if (!KNOWN_FAULTS.has("draft-outlives-its-conversation")) return false;
    return storedAt >= this.#deletedAt.get(threadId)!;
  }
}
