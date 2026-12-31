import type { NativeInput } from "@stanley2058/lilac-client-protocol";
import type {
  ClientScope,
  Creation,
  NativeProduction,
  PendingEntry,
  PendingPatch,
  RestoredSend,
  SimulatedClient,
  SubmitOutcome,
  WebCache,
} from "../native-production";
import type { Attachment, FieldDraft, UploadReference } from "../web-production";
import { PageFiles } from "./native-files";
import type { ThreadList } from "./native-thread-list";

const EMPTY = { text: "", skillIds: [] };
const MISSING_FILES = "Reattach or remove the missing files before sending.";

/** A message that the page shows as not confirmed. A creation still needs its conversation. */
export type Unconfirmed = {
  readonly threadId: string;
  readonly entry: PendingEntry;
  readonly creation?: Creation;
  /** The page works on it now, and offers no button for it. */
  readonly isBusy: boolean;
  /** Core said no, for a reason that another try does not change. */
  readonly isRefused: boolean;
};

export type PageEvents = {
  sends(entry: PendingEntry, mode: NativeInput["mode"]): void;
  tries(input: NativeInput): void;
  hears(commandId: string, outcome: SubmitOutcome["kind"]): void;
  uploads(threadId: string, reference: UploadReference): void;
};

/**
 * What the page does between its text field and the client. The steps are production's own functions. Their
 * order repeats `App.tsx` and `Chat.tsx`, whose components do not run without a browser.
 */
export class NativePage {
  #pending: ReadonlyMap<string, PendingEntry[]> = new Map();
  readonly #creations = new Map<
    string,
    { creation: Creation; sending: boolean; isRefused?: boolean }
  >();
  readonly files: PageFiles;

  constructor(
    private readonly input: {
      readonly native: NativeProduction;
      readonly client: SimulatedClient;
      readonly cache: WebCache;
      readonly scope: ClientScope;
      readonly list: ThreadList;
      readonly uuid: () => string;
      readonly isBusy: (threadId: string) => boolean;
      readonly open: (threadId: string) => void;
      readonly warn: (message: string) => void;
      readonly events: PageEvents;
    },
  ) {
    const { native, client, cache, scope, warn, events } = input;
    this.files = new PageFiles({
      native,
      client,
      cache,
      scope,
      warn,
      generationOf: (threadId) => checkpointOf(client, threadId)?.historyGeneration,
      onReady: (threadId, reference) => events.uploads(threadId, reference),
    });
    this.files.onReady = (threadId, { key }) => this.#storeWaiting(threadId, key);
  }

  /** The first part of the listener for finished uploads in `App` */
  #storeWaiting(threadId: string, key: string): void {
    const { native, cache, scope } = this.input;
    const waiting = this.#pending
      .get(threadId)
      ?.find(({ submission }) => submission.attachments.some((item) => item.key === key));
    if (!waiting || waiting.state === "accepted") return;
    const send = native.storedSend.storedSend(waiting, this.files.pool.get(threadId));
    void cache.updateSend(scope, threadId, send);
  }

  get unconfirmed(): readonly Unconfirmed[] {
    const pending = [...this.#pending].flatMap(([threadId, entries]) =>
      entries
        .filter(({ state }) => state !== "accepted")
        .map((entry) => ({
          threadId,
          entry,
          isBusy: entry.state === "preparing",
          // Without a payload the page has nothing to repeat, and says what is missing.
          isRefused: entry.state === "rejected" || !entry.input,
        })),
    );
    const creations = [...this.#creations].map(
      ([threadId, { creation, sending, isRefused = false }]) => ({
        threadId,
        entry: creation.entry,
        creation,
        isBusy: sending,
        isRefused: isRefused || creation.entry.filesLost === true,
      }),
    );
    return [...pending, ...creations];
  }

  /** Production stops its copies in the browser after the first failure of the storage. */
  get keepsCopies(): boolean {
    return this.input.cache.persistent;
  }

  /** The effect of `App` that runs first. */
  async restore(): Promise<void> {
    const { cache, scope } = this.input;
    await cache.listLocalDrafts(scope);
    await cache.restoreSends(scope, (sends) => this.#showRestored(sends));
  }

  #showRestored(sends: readonly RestoredSend[]): void {
    const { restoredCreation, restoredInput } = this.input.native.storedSend;
    for (const { threadId, send } of sends) {
      const creation = restoredCreation(send);
      if (creation) {
        if (!this.#creations.has(threadId))
          this.#creations.set(threadId, { creation, sending: false });
        continue;
      }
      this.#show(threadId, (entries) =>
        entries.some(({ commandId }) => commandId === send.commandId)
          ? entries
          : [...entries, restoredInput(send)].sort((a, b) => a.createdAt - b.createdAt),
      );
    }
  }

  #show(threadId: string, update: (entries: PendingEntry[]) => PendingEntry[]): void {
    this.#pending = this.input.native.pendingInput.patchPendingInputs(
      this.#pending,
      threadId,
      update,
    );
  }

  /** `patchPending` in `App` */
  #commit(threadId: string, update: (entries: PendingEntry[]) => PendingEntry[]): Promise<void> {
    const { native, cache, scope } = this.input;
    const before = this.#pending.get(threadId) ?? [];
    this.#show(threadId, update);
    const after = this.#pending.get(threadId) ?? [];
    return native.storedSend.storePendingChange(
      cache,
      scope,
      threadId,
      before,
      after,
      this.files.pool.get(threadId),
    );
  }

  #patch(threadId: string, commandId: string, patch: PendingPatch): Promise<void> {
    return this.#commit(threadId, (entries) =>
      patch
        ? entries.map((entry) => (entry.commandId === commandId ? { ...entry, ...patch } : entry))
        : entries.filter((entry) => entry.commandId !== commandId),
    );
  }

  forget(threadId: string): void {
    this.files.forget(threadId);
    this.#pending = this.input.native.pendingInput.patchPendingInputs(
      this.#pending,
      threadId,
      null,
    );
  }

  draft(threadId: string): Promise<FieldDraft> {
    return this.files.read(threadId);
  }

  type(threadId: string, text: string): void {
    this.files.write(threadId, { text });
  }

  /** `submit` in `Chat`. Without the files that the page can no longer send, it says so and does nothing. */
  async submit(
    threadId: string,
    text: string,
    mode: "steer" | "followup",
  ): Promise<string | undefined> {
    const { uuid, client, isBusy } = this.input;
    const attachments = this.files.of(threadId);
    if (attachments.some((item) => !this.files.isAvailable(threadId, item))) return MISSING_FILES;
    const entry: PendingEntry = {
      commandId: uuid(),
      text,
      createdAt: Date.now(),
      submission: { text, mode, skillIds: [], attachments },
      optimisticSlotIds: isBusy(threadId) ? undefined : [...slotsOf(client, threadId)],
      state: "preparing",
    };
    this.input.events.sends(entry, isBusy(threadId) ? mode : "prompt");
    this.files.empty(threadId);
    void this.#commit(threadId, (entries) => [...entries, entry]);
    await this.#deliver(threadId, entry);
    return undefined;
  }

  async retry({ threadId, entry, creation }: Unconfirmed): Promise<void> {
    if (creation) {
      if (!creation.entry.filesLost) await this.#create(threadId, creation);
      return;
    }
    if (this.input.native.pendingInput.canRetryInput(entry)) await this.#deliver(threadId, entry);
  }

  discard({ threadId, entry, creation }: Unconfirmed): void {
    if (!creation) {
      const { attachments } = entry.submission;
      if (entry.state === "uncertain") this.files.release(threadId, attachments);
      else for (const { key } of attachments) this.files.pool.remove(threadId, key);
      return void this.#patch(threadId, entry.commandId, null);
    }
    this.#creations.delete(threadId);
    void this.input.cache.deleteSend(this.input.scope, threadId, entry.commandId);
  }

  async #deliver(threadId: string, entry: PendingEntry): Promise<void> {
    const outcome = await this.input.native.pendingInput.deliverPendingInput(
      entry,
      () => this.#prepare(threadId, entry),
      (input) => this.#submit(input),
      (patch) => this.#patch(threadId, entry.commandId, patch),
      true,
    );
    if (outcome?.kind === "accepted") this.files.release(threadId, entry.submission.attachments);
  }

  async #submit(input: NativeInput): Promise<SubmitOutcome> {
    this.input.events.tries(input);
    const outcome = await this.input.client.submit(input);
    this.input.events.hears(input.commandId, outcome.kind);
    if (outcome.kind === "accepted") this.files.pool.markPublished(input.attachmentIds);
    return outcome;
  }

  /** `prepareInput` in `Chat`, for a message with text and files */
  async #prepare(threadId: string, entry: PendingEntry): Promise<NativeInput | undefined> {
    const { client, native, isBusy } = this.input;
    const refuse = (error: string): undefined =>
      void this.#patch(threadId, entry.commandId, native.pendingInput.notSent(entry, error));
    const { attachments } = entry.submission;
    const ids = await this.files.resolve(threadId, attachments);
    if ("error" in ids) return refuse(ids.error);
    const checkpoint = checkpointOf(client, threadId);
    if (!checkpoint) return refuse("Connect to this thread before sending");
    if (attachments.some((item) => !this.files.isAvailable(threadId, item)))
      return refuse(MISSING_FILES);
    return {
      threadId,
      commandId: entry.commandId,
      historyGeneration: checkpoint.historyGeneration,
      text: entry.text,
      ...native.inputMode.inputDeliveryOptions(
        isBusy(threadId),
        entry.submission.mode,
        undefined,
        false,
      ),
      attachmentIds: [...ids],
      skillIds: [],
    };
  }

  /** `submitDraft` in `App`, for the first message of a conversation */
  async create(text: string, files: readonly File[] = []): Promise<void> {
    const attachments = files.map(localFile);
    const { native, uuid, events, cache, scope } = this.input;
    const draftId = `draft:${uuid()}`;
    this.type(draftId, text);
    const creation = native.draftThread.prepareDraftSend(
      { draft: { ...EMPTY, text }, attachments, title: `About ${text}` },
      { text, mode: "followup", skillIds: [], attachments },
    );
    events.sends(creation.entry, "prompt");
    this.type(draftId, "");
    void cache.createSend(
      scope,
      draftId,
      native.storedSend.storedSend(creation.entry, [], creation),
    );
    await this.#create(draftId, creation);
  }

  async #create(draftId: string, creation: Creation): Promise<void> {
    const { native, client, cache, scope, list, open, warn } = this.input;
    this.#creations.set(draftId, { creation, sending: true });
    const failed = (error: unknown): undefined => {
      warn(`no conversation: ${String(error)}`);
      const isRefused = error instanceof Error && typeof Reflect.get(error, "code") === "string";
      this.#creations.set(draftId, { creation, sending: false, isRefused });
    };
    if (!client.rpc) return failed("Connect before sending");
    const { commandId, title, autoTitle } = creation;
    const created = await client.rpc.threads.create({ commandId, title, autoTitle }).catch(failed);
    if (!created) return;
    list.upsert(created);
    const { pool } = this.files;
    const attachments = creation.entry.submission.attachments.map((item) => {
      if (!item.file) return item;
      const key = pool.add(created.id, item.file, 0);
      return pool.get(created.id).find((added) => added.key === key)!;
    });
    const entry: PendingEntry = {
      ...creation.entry,
      state: "preparing",
      error: undefined,
      optimisticSlotIds: [],
      submission: { ...creation.entry.submission, attachments },
    };
    const send = native.storedSend.storedSend(entry, pool.get(created.id));
    void cache.updateSend(scope, created.id, send, draftId);
    this.#show(created.id, (entries) => [...entries, entry]);
    this.#creations.delete(draftId);
    void cache.deleteDraft(scope, draftId).catch((error: unknown) => warn(String(error)));
    open(created.id);
    await this.#deliverFirst(created.id, entry);
  }

  async #deliverFirst(threadId: string, entry: PendingEntry): Promise<void> {
    const { client } = this.input;
    const patch = (change: PendingPatch) => this.#patch(threadId, entry.commandId, change);
    const { attachments } = entry.submission;
    const [ids, synced] = await Promise.all([
      this.files.resolve(threadId, attachments, false),
      (client.rpc?.threads.sync({ threadId }) ?? Promise.reject(new Error("Not connected"))).catch(
        (error: unknown) => patch({ state: "rejected", error: String(error) }),
      ),
    ]);
    if (!synced) return;
    if ("error" in ids) return patch({ state: "rejected", error: ids.error });
    const input: NativeInput = {
      threadId,
      commandId: entry.commandId,
      historyGeneration: synced.checkpoint.historyGeneration,
      text: entry.text,
      mode: "prompt",
      attachmentIds: [...ids],
      skillIds: [],
    };
    await this.input.native.pendingInput.storedOrLate(patch({ input }));
    const outcome = await this.#submit(input);
    if (outcome.kind === "accepted") {
      this.files.release(threadId, attachments);
      return patch(null);
    }
    if (outcome.kind === "uncertain")
      return patch({ state: "uncertain", error: "Send not confirmed." });
    void patch({ state: "rejected", error: outcome.error?.message ?? "" });
  }
}

/** `draftAttachment` in `draft-thread.ts`, for a file that is no image */
function localFile(file: File): Attachment {
  return {
    key: crypto.randomUUID(),
    file,
    reservation: Promise.resolve(undefined),
    state: "ready",
  };
}

type Stores = ReadonlyMap<
  string,
  {
    readonly checkpoint?: { readonly historyGeneration: number };
    readonly slotIds: readonly string[];
  }
>;

/** Asking the client for a conversation would count as opening it. */
function storeOf(client: SimulatedClient, threadId: string) {
  return (Reflect.get(client, "stores") as Stores).get(threadId);
}

function slotsOf(client: SimulatedClient, threadId: string): readonly string[] {
  return storeOf(client, threadId)?.slotIds ?? [];
}

function checkpointOf(client: SimulatedClient, threadId: string) {
  return storeOf(client, threadId)?.checkpoint;
}
