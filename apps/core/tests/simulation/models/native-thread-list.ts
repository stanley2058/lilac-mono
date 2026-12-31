import type { NativeThread } from "@stanley2058/lilac-client-protocol";
import type { NativeProduction, SimulatedClient, ThreadMetadataStore } from "../native-production";

/** The list of conversations of one page. What the page does in `App.tsx` with an event is repeated here. */
export class ThreadList {
  readonly #store: ThreadMetadataStore;
  /** The conversations of whose end Core told this page. */
  readonly removed = new Set<string>();

  constructor(
    private readonly native: NativeProduction,
    client: SimulatedClient,
    listed: readonly NativeThread[],
    private readonly page: {
      selected(): string | undefined;
      leave(): void;
      /** The page drops what it has not sent to this conversation. */
      forget(threadId: string): void;
    },
  ) {
    const { createThreadMetadataStore, followClientThreads } = native.threadMetadata;
    this.#store = createThreadMetadataStore(listed);
    followClientThreads(this.#store, client);
    client.subscribe((event) => {
      if (event.kind === "bootstrap")
        this.#store.getState().setListed(() => event.bootstrap.threads.items);
      if (event.kind === "thread") this.upsert(event.thread);
      if (event.kind !== "removed") return;
      this.removed.add(event.threadId);
      this.remove(event.threadId);
    });
  }

  /** Each conversation as the page shows it. */
  get threads(): readonly NativeThread[] {
    const { listed, threads } = this.#store.getState();
    return listed.map((thread) => threads.get(thread.id) ?? thread);
  }

  upsert(thread: NativeThread): void {
    this.#store.getState().setListed((current) => {
      const found = current.find(({ id }) => id === thread.id);
      const next = this.native.threadMetadata.mergeThread(found, thread);
      if (next === found) return current;
      if (!found && thread.archived && thread.id !== this.page.selected()) return current;
      return [...current.filter(({ id }) => id !== thread.id), next].sort(
        (a, b) => b.updatedAt - a.updatedAt,
      );
    });
  }

  remove(threadId: string): void {
    this.page.forget(threadId);
    this.#store.getState().setListed((items) => items.filter(({ id }) => id !== threadId));
    if (this.page.selected() === threadId) this.page.leave();
  }
}
