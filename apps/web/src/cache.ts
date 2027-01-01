import { draftThreadId, questionDraftPrefix } from "./question-reply";
import { Result } from "better-result";
import { z } from "zod";
import { uploadReferenceSchema } from "./attachment-reference";
import { storedSendSchema, type StoredSend, type ThreadSend } from "./stored-send";
import type { UploadReference } from "./types";
import {
  cacheProjectionKey,
  cacheScopeKey,
  MemoryNativeCache,
  mergeCachePatches,
  older,
  type CacheCommitOutcome,
  type CachePatch,
  type CacheScope,
  type CachedSlot,
  type NativeCache,
  type ThreadCheckpoint,
} from "@stanley2058/lilac-client";

export { mergeCachePatches };
import {
  bootstrapReplySchema,
  catalogIdentifierSchema,
  replayCheckpointSchema,
  deferredTurnSlotSchema,
  displayMessageSchema,
  displayPartSchema,
  failedTurnSlotSchema,
  readyTurnSlotSchema,
  revisionSchema,
  identitySchema,
  type BootstrapReply,
} from "@stanley2058/lilac-client-protocol";

export type WebDraft = {
  text: string;
  skillIds: string[];
  commandId?: string;
  savedText?: string;
  title?: string;
  modelId?: string;
  attachmentReferences?: readonly UploadReference[];
};

export type CachedBootstrap = { scope: CacheScope; bootstrap: BootstrapReply; savedAt: number };
export type WebCacheOptions = {
  indexedDB?: IDBFactory | null;
  name?: string;
  maxThreads?: number;
  maxDrafts?: number;
  maxBytes?: number;
  draftWriteDelayMs?: number;
  locks?: Pick<LockManager, "request"> | null;
};
type PendingDraft = {
  scope: CacheScope;
  threadId: string;
  value: WebDraft;
  settled: PromiseWithResolvers<void>;
};
type CacheOutcome<T> = { value: T } | { failed: true };
type ThreadRow = {
  key: string;
  scopeKey: string;
  threadId: string;
  checkpoint: ThreadCheckpoint["checkpoint"];
  /** Changes with every write of the thread, so a tab knows whether the rows are still its own. */
  version: string;
  updatedAt: number;
  bytes: number;
};
type SlotRow = {
  key: string;
  threadKey: string;
  scopeKey: string;
  data: CachedSlot;
  bytes: number;
};
const encode = new TextEncoder();

const cacheScopeSchema = z.strictObject({
  installationId: z.string(),
  principalId: z.string(),
  protocolVersion: z.literal(1),
  projectionVersion: z.literal(1),
});
const threadRowSchema = z.strictObject({
  key: z.string(),
  scopeKey: z.string(),
  threadId: z.string(),
  checkpoint: replayCheckpointSchema,
  version: z.string(),
  updatedAt: revisionSchema,
  bytes: revisionSchema,
});
// Patches append parts and messages to a stored slot, so it can outgrow the wire caps on both.
const cachedTurnSlotSchema = z.discriminatedUnion("kind", [
  readyTurnSlotSchema.extend({
    messages: z.array(displayMessageSchema.extend({ parts: z.array(displayPartSchema) })),
  }),
  deferredTurnSlotSchema,
  failedTurnSlotSchema,
]);
const slotRowSchema = z.strictObject({
  key: z.string(),
  threadKey: z.string(),
  scopeKey: z.string(),
  bytes: revisionSchema,
  data: z.strictObject({ revision: revisionSchema, slot: cachedTurnSlotSchema }),
});
const bootstrapRowSchema = z.strictObject({
  key: z.string(),
  scope: cacheScopeSchema,
  bootstrap: bootstrapReplySchema,
  savedAt: revisionSchema,
});
// A stored choice that no longer decodes falls away, so that it does not take the text with it.
const draftChoiceSchema = z.union([
  catalogIdentifierSchema,
  z.unknown().transform(() => undefined),
]);
const draftRowSchema = z.strictObject({
  key: z.string(),
  scopeKey: z.string(),
  text: z.string().max(65_536),
  skillIds: z.array(identitySchema).max(32).default([]),
  commandId: draftChoiceSchema.optional(),
  savedText: z.string().max(65_536).optional(),
  title: z.string().max(512).optional(),
  modelId: draftChoiceSchema.optional(),
  attachmentReferences: z.array(uploadReferenceSchema).optional(),
  updatedAt: revisionSchema,
});
/**
 * These rows share the store of the drafts, so that one transaction turns a draft into a send, and an
 * older bundle deletes them at a sign-out. It ignores them otherwise.
 */
const sendRowSchema = z.strictObject({
  key: z.string(),
  scopeKey: z.string(),
  kind: z.literal("send"),
  threadId: z.string(),
  /** The page that shows this send. It holds a lock with this name until it ends. */
  owner: z.string(),
  send: storedSendSchema,
});
type SendRow = z.infer<typeof sendRowSchema>;
function decodeSendRow(value: unknown): SendRow | undefined {
  const parsed = sendRowSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
function decodeThread(value: unknown): ThreadRow | undefined {
  const parsed = threadRowSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
function decodeSlot(value: unknown): SlotRow | undefined {
  const parsed = slotRowSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
function decodeBootstrap(value: unknown): CachedBootstrap | undefined {
  const parsed = bootstrapRowSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const { scope, bootstrap, savedAt } = parsed.data;
  if (
    bootstrap.installationId !== scope.installationId ||
    bootstrap.viewer.id !== scope.principalId ||
    parsed.data.key !== cacheScopeKey(scope)
  )
    return undefined;
  return { scope, bootstrap, savedAt };
}
function decodeDraftRow(value: unknown): z.infer<typeof draftRowSchema> | undefined {
  const parsed = draftRowSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
function decodeDraft(value: unknown): WebDraft {
  const parsed = draftRowSchema.safeParse(value);
  if (!parsed.success) return { text: "", skillIds: [] };
  return {
    text: parsed.data.text,
    skillIds: parsed.data.skillIds,
    commandId: parsed.data.commandId,
    savedText: parsed.data.savedText,
    ...(parsed.data.title === undefined ? {} : { title: parsed.data.title }),
    ...(parsed.data.modelId === undefined ? {} : { modelId: parsed.data.modelId }),
    ...(parsed.data.attachmentReferences?.length
      ? { attachmentReferences: parsed.data.attachmentReferences }
      : {}),
  };
}
function rejectWebCacheRequest(reject: (cause: Error) => void, error: Error): void {
  reject(error);
}
function idbRequest<T>(request: IDBRequest<T>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      rejectWebCacheRequest(reject, request.error ?? new Error("IndexedDB request failed"));
  });
}
function completed(transaction: IDBTransaction): Promise<boolean> {
  return new Promise((resolve) => {
    transaction.oncomplete = () => resolve(true);
    transaction.onabort = () => resolve(false);
    transaction.onerror = () => resolve(false);
  });
}
function signalWebCacheFailure(error: Error): never {
  throw error;
}
async function assertCommitted(completion: Promise<boolean>): Promise<void> {
  if (!(await completion)) signalWebCacheFailure(new Error("Cache transaction failed"));
}
function connectionClosed(cause: unknown): boolean {
  return cause instanceof DOMException && cause.name === "InvalidStateError";
}
function threadKey(scope: CacheScope, threadId: string): string {
  return JSON.stringify([cacheScopeKey(scope), threadId]);
}
function projectionThreadKey(scope: CacheScope, threadId: string): string {
  return JSON.stringify([cacheProjectionKey(scope), threadId]);
}
/** The start of the stored keys of a conversation's question drafts: a thread key without its end. */
function questionDraftKeyPrefix(scope: CacheScope, threadId: string): string {
  return threadKey(scope, questionDraftPrefix(threadId)).slice(0, -2);
}
function slotKey(key: string, slotId: string): string {
  return JSON.stringify([key, slotId]);
}
function sendKeyPrefix(scope: CacheScope, threadId?: string): string {
  const path = [cacheScopeKey(scope), "send", ...(threadId === undefined ? [] : [threadId])];
  return `${JSON.stringify(path).slice(0, -1)},`;
}
function sendKey(scope: CacheScope, threadId: string, commandId: string): string {
  return `${sendKeyPrefix(scope, threadId)}${JSON.stringify(commandId)}]`;
}
/** How long a page that has just closed or reloaded can take to give up its lock. */
const OWNER_EXIT_MS = 2000;
const draftKeySchema = z.tuple([z.string(), z.string()]);
function localDraftId(key: string, scopeKey: string): string | undefined {
  const decoded = Result.try({ try: () => JSON.parse(key), catch: () => undefined });
  const value = decoded.unwrapOr(undefined);
  const parsed = draftKeySchema.safeParse(value);
  if (!parsed.success || parsed.data[0] !== scopeKey) return undefined;
  return parsed.data[1];
}
/** An earlier build can have left rows under its own projection version, which nothing reads. */
function anyProjection(scope: CacheScope): IDBKeyRange {
  const prefix = `${JSON.stringify([
    scope.installationId,
    scope.principalId,
    scope.protocolVersion,
  ]).slice(0, -1)},`;
  return IDBKeyRange.bound(prefix, `${prefix}\uffff`);
}
async function deleteIndex(
  store: IDBObjectStore,
  index: string,
  key: string | IDBKeyRange,
  keep?: ReadonlySet<string>,
): Promise<void> {
  const keys = await idbRequest(store.index(index).getAllKeys(key));
  if (!Array.isArray(keys)) return;
  for (const entry of keys) {
    if (typeof entry === "string" && !keep?.has(entry)) store.delete(entry);
  }
}

function trimMap<T>(map: Map<string, T>, limit: number): void {
  for (const key of map.keys()) {
    if (map.size <= limit) return;
    map.delete(key);
  }
}
function trimScope<T>(map: Map<string, T>, scopeKey: string, limit: number): void {
  const prefix = JSON.stringify([scopeKey]).slice(0, -1);
  const keys = [...map.keys()].filter((key) => key.startsWith(prefix));
  for (const key of keys.slice(0, Math.max(0, keys.length - limit))) map.delete(key);
}
// Writes need only these fields; the non-strict schemas skip the slot and checkpoint they sit beside.
const storedBytesSchema = z.object({ bytes: revisionSchema });
const threadUsageSchema = z.object({
  key: z.string(),
  threadId: z.string(),
  updatedAt: revisionSchema,
  bytes: revisionSchema,
});
function decodeStoredBytes(value: unknown): number | undefined {
  const parsed = storedBytesSchema.safeParse(value);
  return parsed.success ? parsed.data.bytes : undefined;
}
async function replacedBytes(
  slots: IDBObjectStore,
  keys: ReadonlySet<string>,
  recent: Pick<SlotRow, "key" | "bytes"> | undefined,
): Promise<number> {
  const sizes = await Promise.all(
    Array.from(keys, async (key) => {
      if (recent?.key === key) return recent.bytes;
      return decodeStoredBytes(await idbRequest(slots.get(key))) ?? 0;
    }),
  );
  return sizes.reduce((total, bytes) => total + bytes, 0);
}
function decodeThreadUsage(value: unknown): z.infer<typeof threadUsageSchema> | undefined {
  const parsed = threadUsageSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
type QueuedWrite = {
  scope: CacheScope;
  threadId: string;
  patch: CachePatch;
  settled: PromiseWithResolvers<CacheCommitOutcome>;
};
function draftIsEmpty(draft: WebDraft): boolean {
  return (
    !draft.text.trim() &&
    !draft.skillIds.length &&
    !draft.commandId &&
    !draft.savedText &&
    !draft.attachmentReferences?.length
  );
}

export class WebNativeCache implements NativeCache {
  private readonly memory = new MemoryNativeCache();
  private readonly snapshots = new Map<string, CachedBootstrap>();
  private readonly drafts = new Map<string, WebDraft>();
  private readonly pendingDrafts = new Map<string, PendingDraft>();
  /** Drafts whose write has begun and not ended. */
  private readonly draftWrites = new Set<PendingDraft>();
  /** The stored sends that this page shows. */
  private readonly sends = new Map<string, SendRow>();
  private sendWrites = 0;
  private readonly owner = `lilac-sends:${crypto.randomUUID()}`;
  private readonly locks: Pick<LockManager, "request"> | null | undefined;
  private ownerLocked = false;
  /** Open transactions that change only rows that Core has too. */
  private readonly copyWrites = new Set<IDBTransaction>();
  /** One IndexedDB write runs per thread; patches that arrive meanwhile merge into the next one. */
  private readonly threadWrites = new Map<
    string,
    { running: Promise<CacheCommitOutcome>; queued?: QueuedWrite }
  >();
  private draftTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly draftWriteDelayMs: number;
  private readonly factory: IDBFactory | null | undefined;
  private readonly name: string;
  private readonly maxThreads: number;
  private readonly maxDrafts: number;
  private readonly maxBytes: number;
  private connection: Promise<IDBDatabase | undefined> | undefined;
  private database: IDBDatabase | undefined;
  private hasOpened = false;
  /** Set after a failure on the stored copies of Core's data. This page then has them in memory only. */
  private disabled = false;
  private saveFailureReported = false;
  private epoch = 0;
  /** Orders draft deletions, so a read in progress drops only the drafts deleted since it began. */
  private draftDeletions = 0;
  private draftsPurgedAt = 0;
  private readonly draftDeletedAt = new Map<string, number>();
  private readonly residentThreads = new Map<
    string,
    { scope: CacheScope; threadId: string; bytes: number }
  >();
  /** The version of the stored rows that this page's patches of a thread build on. */
  private readonly storedVersions = new Map<string, string>();
  /** Streaming replaces the same turn repeatedly. Reading its size back clones the whole turn. */
  private lastSlot: { version: string; key: string; bytes: number } | undefined;
  private threadVersion = 0;

  constructor(options: WebCacheOptions = {}) {
    this.factory = options.indexedDB === undefined ? globalThis.indexedDB : options.indexedDB;
    this.name = options.name ?? "lilac-native-v1";
    this.maxThreads = Math.max(1, options.maxThreads ?? 24);
    this.maxDrafts = Math.max(1, options.maxDrafts ?? 512);
    this.maxBytes = Math.max(1024, options.maxBytes ?? 64 * 1024 * 1024);
    this.draftWriteDelayMs = Math.max(0, options.draftWriteDelayMs ?? 400);
    this.locks = options.locks === undefined ? globalThis.navigator?.locks : options.locks;
    if (typeof document === "undefined") return;
    // A hidden tab may be discarded or closed without another chance to write.
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") this.flushDraftsBeforeHide();
    });
    window.addEventListener("pagehide", () => {
      // The browser runs one write at a time, and drops those that wait when the page goes.
      if (this.pendingDrafts.size || this.draftWrites.size || this.sendWrites)
        this.abortCopyWrites();
      this.flushDraftsBeforeHide();
    });
  }
  get persistent(): boolean {
    return Boolean(this.factory) && !this.disabled;
  }
  private async open(): Promise<IDBDatabase | undefined> {
    if (!this.factory) return undefined;
    if (this.connection) return this.connection;
    this.connection = this.openDatabase();
    return this.connection;
  }
  private async openDatabase(): Promise<IDBDatabase | undefined> {
    const result = await Result.tryPromise({
      try: () =>
        new Promise<IDBDatabase>((resolve, reject) => {
          const request = this.factory!.open(this.name, 1);
          request.onupgradeneeded = () => {
            const db = request.result;
            const threads = db.createObjectStore("threads", { keyPath: "key" });
            threads.createIndex("scope", "scopeKey");
            const slots = db.createObjectStore("slots", { keyPath: "key" });
            slots.createIndex("thread", "threadKey");
            slots.createIndex("scope", "scopeKey");
            db.createObjectStore("snapshots", { keyPath: "key" });
            const drafts = db.createObjectStore("drafts", { keyPath: "key" });
            drafts.createIndex("scope", "scopeKey");
          };
          request.onsuccess = () => resolve(request.result);
          request.onerror = () =>
            rejectWebCacheRequest(reject, request.error ?? new Error("IndexedDB request failed"));
          request.onblocked = () =>
            rejectWebCacheRequest(reject, new Error("Cache upgrade blocked"));
        }),
      catch: () => undefined,
    });
    const db = result.unwrapOr(undefined);
    if (!db) return undefined;
    this.database = db;
    this.hasOpened = true;
    db.onclose = () => {
      if (this.database !== db) return;
      this.database = undefined;
      this.connection = undefined;
      // A page that leaves has no time to open one, and would lose the last text.
      void this.open();
    };
    db.onversionchange = () => {
      db.close();
      this.database = undefined;
      this.connection = undefined;
    };
    return db;
  }
  private async run<T>(
    operation: (database: IDBDatabase) => Promise<T>,
    reopened = false,
  ): Promise<CacheOutcome<T>> {
    const db = await this.open();
    if (!db) return { failed: true };
    const result = await Result.tryPromise({
      try: () => operation(db),
      catch: (cause) => ({ closed: connectionClosed(cause) }),
    });
    if (result.isErr()) {
      if (!result.error.closed || reopened) return { failed: true };
      // Browsers close idle connections on their own, for example to free storage.
      if (this.database === db) this.close();
      return this.run(operation, true);
    }
    return { value: result.value };
  }
  private async attempt<T>(
    operation: (database: IDBDatabase) => Promise<T>,
  ): Promise<T | undefined> {
    if (this.disabled) return undefined;
    const outcome = await this.run(operation);
    if ("value" in outcome) return outcome.value;
    await this.dropCopies();
    return undefined;
  }
  private writeCopies(db: IDBDatabase, stores: string | string[]): IDBTransaction {
    const tx = db.transaction(stores, "readwrite");
    this.copyWrites.add(tx);
    for (const end of ["complete", "abort"])
      tx.addEventListener(end, () => this.copyWrites.delete(tx));
    return tx;
  }
  private abortCopyWrites(): void {
    for (const tx of this.copyWrites)
      // One that is about to complete cannot be aborted.
      void Result.try({ try: () => tx.abort(), catch: () => undefined });
  }
  /** Core has these rows too, so they make room for the drafts and sends, which exist only here. */
  private async dropCopies(): Promise<void> {
    this.disabled = true;
    await this.run(async (db) => {
      const tx = this.writeCopies(db, ["threads", "slots"]);
      const done = completed(tx);
      tx.objectStore("threads").clear();
      tx.objectStore("slots").clear();
      await assertCommitted(done);
    });
  }
  /** A blocked deletion counts as done, because the browser finishes it when other tabs let go. */
  private async deleteDatabase(): Promise<boolean> {
    const factory = this.factory;
    if (!factory) return true;
    this.close();
    const deleted = await Result.tryPromise({
      try: () =>
        new Promise<boolean>((resolve) => {
          const request = factory.deleteDatabase(this.name);
          request.onsuccess = () => resolve(true);
          request.onerror = () => resolve(false);
          request.onblocked = () => resolve(true);
        }),
      catch: () => undefined,
    });
    return deleted.unwrapOr(false);
  }
  async read(scope: CacheScope, threadId: string): Promise<ThreadCheckpoint | undefined> {
    const epoch = this.epoch;
    const cached = await this.memory.read(scope, threadId);
    if (cached) {
      const resident = this.residentThreads.get(projectionThreadKey(scope, threadId));
      if (resident) this.touch(scope, threadId, resident.bytes);
      return cached;
    }
    const key = projectionThreadKey(scope, threadId);
    for (let writes = this.threadWrites.get(key); writes; writes = this.threadWrites.get(key))
      await writes.running;
    const loaded = await this.attempt(async (db) => {
      const tx = this.writeCopies(db, ["threads", "slots"]);
      const done = completed(tx);
      const row = decodeThread(await idbRequest(tx.objectStore("threads").get(key)));
      if (!row || row.scopeKey !== cacheProjectionKey(scope) || row.threadId !== threadId) {
        await assertCommitted(done);
        return undefined;
      }
      const values = await idbRequest(tx.objectStore("slots").index("thread").getAll(key));
      if (!Array.isArray(values)) {
        await assertCommitted(done);
        return undefined;
      }
      const slots: CachedSlot[] = [];
      for (const value of values) {
        const slot = decodeSlot(value);
        if (!slot || slot.threadKey !== key || slot.scopeKey !== cacheProjectionKey(scope)) {
          await assertCommitted(done);
          return undefined;
        }
        slots.push(slot.data);
      }
      tx.objectStore("threads").put({ ...row, updatedAt: Date.now() });
      await assertCommitted(done);
      return {
        version: row.version,
        copy: {
          checkpoint: row.checkpoint,
          slots: slots.sort((a, b) => a.slot.position - b.slot.position),
        },
      };
    });
    if (epoch !== this.epoch) return undefined;
    // A copy committed while this one loaded is newer than the stored rows. An await between this
    // check and the commit below would let another one in.
    if (this.memory.has(scope, threadId)) return this.memory.read(scope, threadId);
    if (!loaded) return undefined;
    const { version, copy } = loaded;
    this.storedVersions.set(key, version);
    await this.memory.commit(scope, threadId, {
      checkpoint: copy.checkpoint,
      replace: true,
      put: copy.slots,
      remove: [],
    });
    this.touch(scope, threadId, encode.encode(JSON.stringify(copy)).byteLength);
    await this.evictMemory();
    return copy;
  }
  private touch(scope: CacheScope, threadId: string, bytes: number): void {
    const key = projectionThreadKey(scope, threadId);
    this.residentThreads.delete(key);
    this.residentThreads.set(key, { scope, threadId, bytes });
  }
  private async evictMemory(): Promise<void> {
    let bytes = 0;
    for (const value of this.residentThreads.values()) bytes += value.bytes;
    for (const [key, value] of this.residentThreads) {
      if (this.residentThreads.size <= this.maxThreads && bytes <= this.maxBytes) return;
      this.residentThreads.delete(key);
      bytes -= value.bytes;
      await this.memory.remove(value.scope, value.threadId);
    }
  }
  async commit(
    scope: CacheScope,
    threadId: string,
    patch: CachePatch,
  ): Promise<CacheCommitOutcome> {
    await this.memory.commit(scope, threadId, patch);
    const key = projectionThreadKey(scope, threadId);
    const writes = this.threadWrites.get(key);
    if (!writes) return this.startWrite(key, scope, threadId, patch);
    if (writes.queued) {
      writes.queued.patch = mergeCachePatches(writes.queued.patch, patch);
      return writes.queued.settled.promise;
    }
    writes.queued = {
      scope,
      threadId,
      patch,
      settled: Promise.withResolvers<CacheCommitOutcome>(),
    };
    return writes.queued.settled.promise;
  }
  private startWrite(
    key: string,
    scope: CacheScope,
    threadId: string,
    patch: CachePatch,
  ): Promise<CacheCommitOutcome> {
    // Failed writes stop the stored copies inside writeThread, so this chain only resolves.
    const running = this.writeThread(scope, threadId, patch).then((outcome) => {
      const next = this.threadWrites.get(key)?.queued;
      this.threadWrites.delete(key);
      if (next)
        void this.startWrite(key, next.scope, next.threadId, next.patch).then(next.settled.resolve);
      return outcome;
    });
    this.threadWrites.set(key, { running });
    return running;
  }
  private cancelQueuedWrites(matches: (scope: CacheScope, threadId: string) => boolean): void {
    for (const writes of this.threadWrites.values()) {
      const queued = writes.queued;
      if (!queued || !matches(queued.scope, queued.threadId)) continue;
      writes.queued = undefined;
      queued.settled.resolve();
    }
  }
  /**
   * Tabs share the stored rows, and each holds its own copy of a thread. A patch fits only the rows
   * that this page wrote or read last. Over any others it would mix the turns of two copies, so the
   * whole copy goes there instead, unless the rows are as new.
   */
  private async patchForStored(
    scope: CacheScope,
    threadId: string,
    patch: CachePatch,
    stored: ThreadRow | undefined,
  ): Promise<CachePatch | "missing" | "outdated"> {
    if (stored && older(patch.checkpoint, stored.checkpoint)) return "outdated";
    if (patch.replace) return patch;
    if (!stored) return "missing";
    if (stored.version === this.storedVersions.get(stored.key)) return patch;
    if (!older(stored.checkpoint, patch.checkpoint)) return "outdated";
    const copy = await this.memory.read(scope, threadId);
    if (!copy) return "missing";
    return { checkpoint: copy.checkpoint, replace: true, put: copy.slots, remove: [] };
  }
  /** The size of the copy in memory after a patch that was not stored. */
  private estimateBytes(key: string, patch: CachePatch, skipped: "outdated" | undefined): number {
    const previous = patch.replace ? undefined : this.residentThreads.get(key)?.bytes;
    // Another tab stores each update of this thread, so adding them all up would evict it soon.
    if (previous !== undefined && skipped) return previous;
    const added = patch.put.reduce(
      (sum, slot) => sum + encode.encode(JSON.stringify(slot)).byteLength,
      0,
    );
    return (previous ?? 0) + added;
  }
  private async writeThread(
    scope: CacheScope,
    threadId: string,
    patch: CachePatch,
  ): Promise<CacheCommitOutcome> {
    const key = projectionThreadKey(scope, threadId);
    const scopeKey = cacheProjectionKey(scope);
    const slotRow = (data: CachedSlot): SlotRow => ({
      key: slotKey(key, data.slot.slotId),
      threadKey: key,
      scopeKey,
      data,
      bytes: encode.encode(JSON.stringify(data)).byteLength,
    });
    const version = `${this.owner}:${++this.threadVersion}`;
    const written = await this.attempt(async (db) => {
      const tx = this.writeCopies(db, ["threads", "slots"]);
      const done = completed(tx);
      const threads = tx.objectStore("threads");
      const slots = tx.objectStore("slots");
      const previous = decodeThread(await idbRequest(threads.get(key)));
      const change = await this.patchForStored(scope, threadId, patch, previous);
      if (typeof change === "string") {
        await assertCommitted(done);
        return change;
      }
      const rows = change.put.map(slotRow);
      const keep = new Set(rows.map((row) => row.key));
      const remove = change.remove.map((id) => slotKey(key, id));
      let total = 0;
      if (change.replace) await deleteIndex(slots, "thread", key, keep);
      else {
        const recent = this.lastSlot?.version === previous?.version ? this.lastSlot : undefined;
        total =
          (previous?.bytes ?? 0) -
          (await replacedBytes(slots, new Set([...remove, ...keep]), recent));
      }
      for (const id of remove) if (!keep.has(id)) slots.delete(id);
      for (const row of rows) {
        slots.put(row);
        total += row.bytes;
      }
      threads.put({
        key,
        scopeKey,
        threadId,
        checkpoint: change.checkpoint,
        version,
        updatedAt: Date.now(),
        bytes: total,
      });
      const all = await idbRequest(threads.getAll());
      const metadata = Array.isArray(all)
        ? all
            .map(decodeThreadUsage)
            .filter((row) => row !== undefined)
            .sort(
              (a, b) => a.updatedAt - b.updatedAt || Number(a.key === key) - Number(b.key === key),
            )
        : [];
      let retainedBytes = metadata.reduce((sum, row) => sum + row.bytes, 0);
      let retainedCount = metadata.length;
      for (const row of metadata) {
        if (retainedCount <= this.maxThreads && retainedBytes <= this.maxBytes) break;
        threads.delete(row.key);
        await deleteIndex(slots, "thread", row.key);
        retainedCount--;
        retainedBytes -= row.bytes;
      }
      await assertCommitted(done);
      const last = rows.at(-1);
      if (last) this.lastSlot = { version, key: last.key, bytes: last.bytes };
      return total;
    });
    if (typeof written === "number") this.storedVersions.set(key, version);
    else this.storedVersions.delete(key);
    // Without stored rows the memory copy is the only one, and it drops patches it has no base for.
    const unknown = typeof written !== "number" && !patch.replace && !this.residentThreads.has(key);
    if (written === "missing" || unknown) return "missing";
    this.touch(
      scope,
      threadId,
      typeof written === "number" ? written : this.estimateBytes(key, patch, written),
    );
    await this.evictMemory();
  }
  async remove(scope: CacheScope, threadId: string): Promise<void> {
    this.epoch++;
    const key = threadKey(scope, threadId);
    const questionPrefix = questionDraftKeyPrefix(scope, threadId);
    this.forgetDraft(key);
    for (const id of [...this.drafts.keys(), ...this.pendingDrafts.keys()])
      if (id.startsWith(questionPrefix)) this.forgetDraft(id);
    const sendPrefix = sendKeyPrefix(scope, threadId);
    this.forgetSends(sendPrefix);
    await this.memory.remove(scope, threadId);
    const scopeKey = cacheProjectionKey(scope);
    this.cancelQueuedWrites(
      (queuedScope, queuedThread) =>
        cacheProjectionKey(queuedScope) === scopeKey &&
        (queuedThread === threadId || queuedThread.startsWith(`subagent:${threadId}:`)),
    );
    for (const [id, row] of this.residentThreads) {
      if (
        cacheProjectionKey(row.scope) === scopeKey &&
        (row.threadId === threadId || row.threadId.startsWith(`subagent:${threadId}:`))
      )
        this.residentThreads.delete(id);
    }
    const removeRows = () =>
      this.run(async (db) => {
        const tx = db.transaction(["threads", "slots", "drafts"], "readwrite");
        const done = completed(tx);
        const threads = tx.objectStore("threads");
        const values = await idbRequest(threads.index("scope").getAll(anyProjection(scope)));
        const rows = Array.isArray(values)
          ? values.map(decodeThreadUsage).filter((row) => row !== undefined)
          : [];
        for (const row of rows) {
          if (row.threadId !== threadId && !row.threadId.startsWith(`subagent:${threadId}:`))
            continue;
          threads.delete(row.key);
          await deleteIndex(tx.objectStore("slots"), "thread", row.key);
        }
        const drafts = tx.objectStore("drafts");
        drafts.delete(key);
        drafts.delete(IDBKeyRange.bound(questionPrefix, `${questionPrefix}\uffff`));
        const stored = await idbRequest(drafts.index("scope").getAllKeys(cacheScopeKey(scope)));
        for (const id of Array.isArray(stored) ? stored : [])
          if (typeof id === "string" && id.startsWith(sendPrefix)) drafts.delete(id);
        await assertCommitted(done);
      });
    let removed = await removeRows();
    if ("failed" in removed && this.factory) {
      await this.dropCopies();
      removed = await removeRows();
    }
    // A read that began before the deletion can have put a draft back.
    this.drafts.delete(key);
    for (const id of this.drafts.keys()) if (id.startsWith(questionPrefix)) this.drafts.delete(id);
    if ("failed" in removed && this.factory)
      signalWebCacheFailure(
        new Error(
          "This browser could not delete its copy of a conversation. Clear this site's data to remove it.",
        ),
      );
  }

  /**
   * A conversation can have a draft or a send here without a copy: the user wrote it offline, or the
   * copy made room for others.
   */
  async threads(scope: CacheScope): Promise<readonly string[]> {
    const scopeKey = cacheScopeKey(scope);
    const drafted = (keys: readonly string[]) =>
      keys.flatMap((key) => localDraftId(key, scopeKey) ?? []).map(draftThreadId);
    const stored = await this.run(async (db) => {
      const tx = db.transaction(["threads", "drafts"], "readonly");
      const drafts = tx.objectStore("drafts");
      const rows = await idbRequest(
        tx.objectStore("threads").index("scope").getAll(anyProjection(scope)),
      );
      const keys = await idbRequest(drafts.index("scope").getAllKeys(scopeKey));
      const sends = await this.scopeSends(drafts, scope);
      return [
        ...(Array.isArray(rows)
          ? rows.flatMap((row) => decodeThreadUsage(row)?.threadId ?? [])
          : []),
        ...drafted(Array.isArray(keys) ? keys.filter((key) => typeof key === "string") : []),
        ...sends.map((row) => row.threadId),
      ];
    });
    return [
      ...new Set([
        ...(await this.memory.threads(scope)),
        ...("value" in stored ? stored.value : []),
        ...drafted([...this.drafts.keys()]),
        ...[...this.sends.values()]
          .filter((row) => row.scopeKey === scopeKey)
          .map((row) => row.threadId),
      ]),
    ];
  }

  async purge(scope: CacheScope): Promise<void> {
    this.epoch++;
    this.draftsPurgedAt = ++this.draftDeletions;
    this.draftDeletedAt.clear();
    await this.memory.purge(scope);
    const key = cacheScopeKey(scope);
    const projectionKey = cacheProjectionKey(scope);
    this.cancelQueuedWrites((queuedScope) => cacheProjectionKey(queuedScope) === projectionKey);
    this.snapshots.delete(key);
    for (const [id, value] of this.residentThreads) {
      if (cacheProjectionKey(value.scope) === projectionKey) this.residentThreads.delete(id);
    }
    this.forgetSends(sendKeyPrefix(scope));
    for (const id of this.drafts.keys()) {
      if (id.startsWith(JSON.stringify([key]).slice(0, -1))) this.drafts.delete(id);
    }
    for (const [id, pending] of this.pendingDrafts) {
      if (cacheScopeKey(pending.scope) !== key) continue;
      this.pendingDrafts.delete(id);
      pending.settled.resolve();
    }
    const purged = await this.run(async (db) => {
      const tx = db.transaction(["threads", "slots", "snapshots", "drafts"], "readwrite");
      const done = completed(tx);
      tx.objectStore("snapshots").delete(key);
      await deleteIndex(tx.objectStore("threads"), "scope", anyProjection(scope));
      await deleteIndex(tx.objectStore("slots"), "scope", anyProjection(scope));
      await deleteIndex(tx.objectStore("drafts"), "scope", key);
      await assertCommitted(done);
    });
    // Private data must not stay after a sign-out.
    if ("failed" in purged && !(await this.deleteDatabase()))
      signalWebCacheFailure(
        new Error("This browser could not delete its copies of your conversations."),
      );
  }
  /** Removes what any user has here. */
  async purgeAll(): Promise<void> {
    const scopes = [
      ...[...this.snapshots.values()].map((value) => value.scope),
      ...[...this.residentThreads.values()].map((value) => value.scope),
      ...[...this.pendingDrafts.values()].map((draft) => draft.scope),
    ];
    const known = new Map(scopes.map((scope) => [cacheScopeKey(scope), scope]));
    await Promise.all([...known.values()].map((scope) => this.purge(scope)));
    this.epoch++;
    this.draftsPurgedAt = ++this.draftDeletions;
    this.drafts.clear();
    this.sends.clear();
    if (!this.factory) return;
    const purged = await this.run(async (db) => {
      const stores = ["threads", "slots", "snapshots", "drafts"];
      const tx = db.transaction(stores, "readwrite");
      const done = completed(tx);
      for (const store of stores) tx.objectStore(store).clear();
      await assertCommitted(done);
    });
    if ("failed" in purged && !(await this.deleteDatabase()))
      signalWebCacheFailure(
        new Error("This browser could not delete its copies of your conversations."),
      );
  }
  async saveBootstrap(scope: CacheScope, bootstrap: BootstrapReply): Promise<void> {
    if (
      bootstrap.installationId !== scope.installationId ||
      bootstrap.viewer.id !== scope.principalId
    )
      return;
    const key = cacheScopeKey(scope);
    const previous = this.snapshots.get(key);
    const catalog =
      bootstrap.catalog.kind === "unchanged" &&
      previous?.bootstrap.catalog.kind === "catalog" &&
      previous.bootstrap.catalog.catalog.revision === bootstrap.catalog.revision
        ? previous.bootstrap.catalog
        : bootstrap.catalog;
    const value: CachedBootstrap = {
      scope,
      bootstrap: {
        ...bootstrap,
        selectedThread: undefined,
        selectedThreadUnavailable: undefined,
        catalog,
      },
      savedAt: Date.now(),
    };
    this.snapshots.set(key, value);
    trimMap(this.snapshots, this.maxThreads);
    await this.attempt(async (db) => {
      const tx = this.writeCopies(db, "snapshots");
      const done = completed(tx);
      const store = tx.objectStore("snapshots");
      store.put({ key, ...value });
      const all = await idbRequest(store.getAll());
      const rows = Array.isArray(all)
        ? all
            .map(decodeBootstrap)
            .filter((item) => item !== undefined)
            .sort((a, b) => b.savedAt - a.savedAt)
        : [];
      for (const row of rows.slice(this.maxThreads)) store.delete(cacheScopeKey(row.scope));
      await assertCommitted(done);
    });
  }
  async readLatestBootstrap(): Promise<CachedBootstrap | undefined> {
    const epoch = this.epoch;
    const values = await this.attempt(async (db) => {
      const tx = db.transaction("snapshots", "readonly");
      const done = completed(tx);
      const result = await idbRequest(tx.objectStore("snapshots").getAll());
      await assertCommitted(done);
      return Array.isArray(result)
        ? result.map(decodeBootstrap).filter((value) => value !== undefined)
        : [];
    });
    if (epoch !== this.epoch) return undefined;
    for (const value of values ?? []) this.snapshots.set(cacheScopeKey(value.scope), value);
    return [...this.snapshots.values()].sort((a, b) => b.savedAt - a.savedAt)[0];
  }
  /**
   * Updates the draft in memory now and writes it to IndexedDB once typing pauses, the tab hides,
   * or `flushDrafts` runs. The promise settles when that write finishes. It rejects for the first of
   * several failed saves, and for each failed deletion.
   */
  saveDraft(scope: CacheScope, threadId: string, draft: WebDraft): Promise<void> {
    const value: WebDraft = {
      text: draft.text.slice(0, 65_536),
      skillIds: [...new Set(draft.skillIds)].slice(0, 32),
      commandId: draft.commandId,
      savedText: draft.savedText?.slice(0, 65_536),
      ...(draft.title === undefined ? {} : { title: draft.title.slice(0, 512) }),
      ...(draft.modelId === undefined ? {} : { modelId: draft.modelId }),
      ...(draft.attachmentReferences?.length
        ? { attachmentReferences: [...draft.attachmentReferences] }
        : {}),
    };
    const key = threadKey(scope, threadId);
    this.drafts.delete(key);
    if (!draftIsEmpty(value)) {
      this.drafts.set(key, value);
      trimScope(this.drafts, cacheScopeKey(scope), this.maxDrafts);
    }
    const settled = this.pendingDrafts.get(key)?.settled ?? Promise.withResolvers<void>();
    this.pendingDrafts.set(key, { scope, threadId, value, settled });
    clearTimeout(this.draftTimer);
    if (this.draftWriteDelayMs === 0) void this.flushDrafts();
    else this.draftTimer = setTimeout(() => void this.flushDrafts(), this.draftWriteDelayMs);
    return settled.promise;
  }
  async flushDrafts(): Promise<void> {
    await this.storeDrafts(this.takePendingDrafts());
  }
  private async storeDrafts(drafts: PendingDraft[]): Promise<void> {
    await Promise.all(
      drafts.map(async (draft) => {
        await this.storeDraft(draft);
        this.draftWrites.delete(draft);
      }),
    );
  }
  private takePendingDrafts(): PendingDraft[] {
    clearTimeout(this.draftTimer);
    this.draftTimer = undefined;
    const pending = [...this.pendingDrafts.values()];
    this.pendingDrafts.clear();
    for (const draft of pending) this.draftWrites.add(draft);
    return pending;
  }
  /**
   * The browser may run no more script after this handler, so the writes are queued and committed
   * before it returns. The next ordinary draft write trims the scope back under its cap.
   */
  private flushDraftsBeforeHide(): void {
    const db = this.database;
    if (!db) {
      void this.flushDrafts();
      return;
    }
    const pending = this.takePendingDrafts();
    if (!pending.length) return;
    const started = Result.try({
      try: () => {
        const tx = db.transaction("drafts", "readwrite");
        this.putDrafts(tx.objectStore("drafts"), pending);
        tx.commit();
        return tx;
      },
      catch: () => undefined,
    });
    const committed = started.match({ ok: completed, err: () => Promise.resolve(false) });
    void committed.then((stored) => {
      if (!stored) return this.storeDrafts(pending);
      for (const draft of pending) {
        this.draftWrites.delete(draft);
        draft.settled.resolve();
      }
    });
  }
  /** After a failed write the draft can have changed or gone, and the old text must not come back. */
  private isCurrentDraft({ scope, threadId, value }: PendingDraft): boolean {
    return (
      this.drafts.get(threadKey(scope, threadId)) === (draftIsEmpty(value) ? undefined : value)
    );
  }
  /**
   * The user can type on before a transaction starts. Without the newer text in it, the stored row
   * would keep the text that became a send.
   */
  private latestDraft(draft: PendingDraft): PendingDraft | undefined {
    if (this.isCurrentDraft(draft)) return draft;
    const value = this.drafts.get(threadKey(draft.scope, draft.threadId));
    return value && { ...draft, value };
  }
  private putDrafts(store: IDBObjectStore, drafts: readonly PendingDraft[]): void {
    for (const { scope, threadId, value } of drafts) {
      const key = threadKey(scope, threadId);
      if (draftIsEmpty(value)) store.delete(key);
      else store.put({ key, scopeKey: cacheScopeKey(scope), ...value, updatedAt: Date.now() });
    }
  }
  private async storeDraft(draft: PendingDraft): Promise<void> {
    const { scope, threadId, value, settled } = draft;
    if (!this.factory) return settled.resolve();
    const key = threadKey(scope, threadId);
    const cleared = draftIsEmpty(value);
    const store = async () => {
      if (!this.isCurrentDraft(draft)) return true;
      return cleared ? this.deleteDraftRow(key) : this.writeDraft(draft);
    };
    if (!(await store())) {
      await this.dropCopies();
      if (!(await store()))
        return cleared ? this.reportFailedDeletion(settled, key) : this.reportFailedSave(settled);
    }
    if (!cleared) this.saveFailureReported = false;
    settled.resolve();
  }
  /** Typing saves again and again, so only the first of several failures is reported. */
  private reportFailedSave(settled: PromiseWithResolvers<void>): void {
    if (this.saveFailureReported) return settled.resolve();
    this.saveFailureReported = true;
    settled.reject(
      new Error("This browser could not save your draft. Keep the page open until you send it."),
    );
  }
  private async reportFailedDeletion(
    settled: PromiseWithResolvers<void>,
    key: string,
  ): Promise<void> {
    if (!(await this.draftMayBeStored(key))) return settled.resolve();
    settled.reject(
      new Error(
        "This browser could not delete your draft. It can come back when you reload the page.",
      ),
    );
  }
  private async draftMayBeStored(key: string): Promise<boolean> {
    // A page that never had a database has neither stored nor shown a draft from one.
    if (!(await this.open())) return this.hasOpened;
    const stored = await this.run(async (db) => {
      const tx = db.transaction("drafts", "readonly");
      return (await idbRequest(tx.objectStore("drafts").getKey(key))) !== undefined;
    });
    return "failed" in stored || stored.value;
  }
  /** An empty draft reads back the same as a missing row, so it frees its slot under the cap. */
  private async deleteDraftRow(key: string): Promise<boolean> {
    const deleted = await this.run(async (db) => {
      const tx = db.transaction("drafts", "readwrite");
      const done = completed(tx);
      tx.objectStore("drafts").delete(key);
      tx.commit();
      await assertCommitted(done);
    });
    return "value" in deleted;
  }
  private async writeDraft({ scope, threadId, value }: PendingDraft): Promise<boolean> {
    const key = threadKey(scope, threadId);
    const scopeKey = cacheScopeKey(scope);
    const written = await this.run(async (db) => {
      const tx = db.transaction("drafts", "readwrite");
      const done = completed(tx);
      const store = tx.objectStore("drafts");
      store.put({ key, scopeKey, ...value, updatedAt: Date.now() });
      const counted = idbRequest(store.index("scope").count(scopeKey));
      // The browser finishes a committed write after the page goes, and drops any other.
      tx.commit();
      const count = await counted;
      await assertCommitted(done);
      return typeof count === "number" && count <= this.maxDrafts;
    });
    if ("failed" in written) return false;
    if (!written.value) await this.trimDrafts(scopeKey);
    return true;
  }
  private async trimDrafts(scopeKey: string): Promise<void> {
    await this.run(async (db) => {
      const tx = db.transaction("drafts", "readwrite");
      const done = completed(tx);
      const store = tx.objectStore("drafts");
      const all = await idbRequest(store.index("scope").getAll(scopeKey));
      const rows = Array.isArray(all)
        ? all
            .map(decodeDraftRow)
            .filter((row) => row !== undefined)
            .sort((a, b) => b.updatedAt - a.updatedAt)
        : [];
      for (const row of rows.slice(this.maxDrafts)) store.delete(row.key);
      await assertCommitted(done);
    });
  }
  private forgetDraft(key: string): void {
    this.draftDeletedAt.set(key, ++this.draftDeletions);
    this.drafts.delete(key);
    this.pendingDrafts.get(key)?.settled.resolve();
    this.pendingDrafts.delete(key);
  }
  private draftDeletedSince(key: string, started: number): boolean {
    return this.draftsPurgedAt > started || (this.draftDeletedAt.get(key) ?? 0) > started;
  }
  async readDraft(scope: CacheScope, threadId: string): Promise<WebDraft> {
    const started = this.draftDeletions;
    const key = threadKey(scope, threadId);
    const known = this.pendingDrafts.get(key)?.value ?? this.drafts.get(key);
    if (known !== undefined) return structuredClone(known);
    const loaded = await this.run(async (db) => {
      const tx = db.transaction("drafts", "readonly");
      const done = completed(tx);
      const row = await idbRequest(tx.objectStore("drafts").get(key));
      await assertCommitted(done);
      return decodeDraft(row);
    });
    const value = "value" in loaded ? loaded.value : undefined;
    if (this.draftDeletedSince(key, started)) return { text: "", skillIds: [] };
    if (value !== undefined && !draftIsEmpty(value)) this.drafts.set(key, value);
    return value ? structuredClone(value) : { text: "", skillIds: [] };
  }
  private async scopeDrafts(scope: CacheScope): Promise<Map<string, WebDraft>> {
    const started = this.draftDeletions;
    const scopeKey = cacheScopeKey(scope);
    const loaded = await this.run(async (db) => {
      const tx = db.transaction("drafts", "readonly");
      const done = completed(tx);
      const values = await idbRequest(tx.objectStore("drafts").index("scope").getAll(scopeKey));
      await assertCommitted(done);
      if (!Array.isArray(values)) return [];
      return values
        .map(decodeDraftRow)
        .filter((row) => row !== undefined)
        .filter((row) => row.scopeKey === scopeKey)
        .sort((a, b) => b.updatedAt - a.updatedAt);
    });
    const drafts = new Map<string, WebDraft>();
    for (const row of "value" in loaded ? loaded.value : []) {
      if (this.draftDeletedSince(row.key, started)) continue;
      const threadId = localDraftId(row.key, scopeKey);
      if (threadId) drafts.set(threadId, decodeDraft(row));
    }
    for (const [key, draft] of this.drafts) {
      const threadId = localDraftId(key, scopeKey);
      if (threadId) drafts.set(threadId, draft);
    }
    for (const [key, pending] of this.pendingDrafts) {
      const threadId = localDraftId(key, scopeKey);
      if (threadId) drafts.set(threadId, pending.value);
    }
    for (const [threadId, draft] of drafts)
      if (!draft.text.trim() && !draft.skillIds.length && !draft.commandId) drafts.delete(threadId);
    return drafts;
  }
  async listLocalDrafts(scope: CacheScope): Promise<{ threadId: string; draft: WebDraft }[]> {
    return [...(await this.scopeDrafts(scope))]
      .filter(([threadId]) => threadId.startsWith("draft:"))
      .map(([threadId, draft]) => ({ threadId, draft: structuredClone(draft) }));
  }
  async listDraftedThreads(scope: CacheScope): Promise<Set<string>> {
    return new Set(
      [...(await this.scopeDrafts(scope)).keys()].filter(
        (threadId) => !threadId.startsWith("draft:"),
      ),
    );
  }
  deleteDraft(scope: CacheScope, threadId: string): Promise<void> {
    this.forgetDraft(threadKey(scope, threadId));
    const settled = Promise.withResolvers<void>();
    void this.storeDraft({ scope, threadId, value: { text: "", skillIds: [] }, settled });
    return settled.promise;
  }
  /**
   * Stores a send together with the draft changes that wait, so that the browser never has the text
   * twice, or not at all. If it cannot, the send lives in memory only.
   */
  async createSend(scope: CacheScope, threadId: string, send: StoredSend): Promise<void> {
    if (!this.factory || !this.locks) return;
    this.holdOwnerLock(this.locks);
    const row = this.sendRow(scope, threadId, send);
    this.sends.set(row.key, row);
    const drafts = this.takePendingDrafts();
    const stored = await this.writeSend(
      (store) => {
        const latest = this.latestSend(send.commandId);
        if (latest) store.put(latest);
        this.putDrafts(
          store,
          drafts.flatMap((draft) => this.latestDraft(draft) ?? []),
        );
      },
      () => this.latestSend(send.commandId) !== undefined,
    );
    if (!stored) return this.storeDrafts(drafts);
    for (const draft of drafts) {
      this.draftWrites.delete(draft);
      draft.settled.resolve();
    }
  }
  /** Changes a send that this page has stored, and can move it to another thread. */
  async updateSend(
    scope: CacheScope,
    threadId: string,
    send: StoredSend,
    from: string = threadId,
  ): Promise<void> {
    const oldKey = sendKey(scope, from, send.commandId);
    const old = this.sends.get(oldKey);
    // A sign-out or a removed thread must not get its text back.
    if (!old) return;
    const row = this.sendRow(scope, threadId, send);
    if (JSON.stringify(old) === JSON.stringify(row)) return;
    this.sends.delete(oldKey);
    this.sends.set(row.key, row);
    const stored = await this.writeSend(
      async (store) => {
        // Without a row, the send lives in memory only, or another tab deleted it at a sign-out or
        // with its thread.
        if (await this.deleteSendRows(store, scope, send.commandId)) store.put(row);
      },
      () => this.sends.get(row.key) === row,
    );
    if (stored) return;
    // The removal of the new thread would not find a row that stays under the old one.
    await this.writeSend(
      (store) => this.deleteSendRows(store, scope, send.commandId, row.key),
      () => true,
    );
  }
  async deleteSend(scope: CacheScope, threadId: string, commandId: string): Promise<void> {
    const key = sendKey(scope, threadId, commandId);
    if (!this.sends.delete(key)) return;
    await this.writeSend(
      (store) => this.deleteSendRows(store, scope, commandId),
      () => !this.sends.has(key),
    );
  }
  private latestSend(commandId: string): SendRow | undefined {
    return [...this.sends.values()].find((row) => row.send.commandId === commandId);
  }
  /** Finds the row by its command, because a move that failed leaves it under the earlier thread. */
  private async deleteSendRows(
    store: IDBObjectStore,
    scope: CacheScope,
    commandId: string,
    keep?: string,
  ): Promise<boolean> {
    const suffix = `,${JSON.stringify(commandId)}]`;
    const keys = (await this.sendKeys(store, scope)).filter(
      (key) => key.endsWith(suffix) && key !== keep,
    );
    for (const key of keys) store.delete(key);
    return keys.length > 0;
  }
  /**
   * Hands over the sends of pages that ended. Each send belongs to one page, so a send in progress
   * never shows in another tab. The promise settles when the sends that are free now are handed over.
   */
  async restoreSends(scope: CacheScope, receive: (sends: ThreadSend[]) => void): Promise<void> {
    if (!this.factory || !this.locks) return;
    const locks = this.locks;
    this.holdOwnerLock(locks);
    const started = this.draftDeletions;
    const adopt = async (owner: string) => {
      const sends = await this.adoptSends(scope, owner, started);
      if (sends.length) receive(sends);
    };
    const adoptOnceFree = (owner: string, options: LockOptions) =>
      Result.tryPromise({
        try: () =>
          locks.request(owner, options, async (lock) => {
            if (lock) await adopt(owner);
            return !!lock;
          }),
        catch: () => undefined,
      }).then((adopted) => adopted.match({ ok: (value) => value, err: () => false }));
    const owners = new Set((await this.readSends(scope)).map((row) => row.owner));
    await Promise.all(
      [...owners].map(async (owner) => {
        if (owner === this.owner) return adopt(owner);
        if (await adoptOnceFree(owner, { ifAvailable: true })) return;
        void adoptOnceFree(owner, { signal: AbortSignal.timeout(OWNER_EXIT_MS) });
      }),
    );
  }
  private holdOwnerLock(locks: Pick<LockManager, "request">): void {
    if (this.ownerLocked) return;
    this.ownerLocked = true;
    void Result.tryPromise({
      try: () => locks.request(this.owner, () => new Promise<never>(() => {})),
      catch: () => undefined,
    });
  }
  private sendRow(scope: CacheScope, threadId: string, send: StoredSend): SendRow {
    return {
      key: sendKey(scope, threadId, send.commandId),
      scopeKey: cacheScopeKey(scope),
      kind: "send",
      threadId,
      owner: this.owner,
      send,
    };
  }
  private forgetSends(prefix: string): void {
    for (const key of this.sends.keys()) if (key.startsWith(prefix)) this.sends.delete(key);
  }
  private async writeSend(
    change: (store: IDBObjectStore) => unknown,
    current: () => boolean,
  ): Promise<boolean> {
    const write = () =>
      this.run(async (db) => {
        const tx = db.transaction("drafts", "readwrite");
        const done = completed(tx);
        await change(tx.objectStore("drafts"));
        tx.commit();
        await assertCommitted(done);
      });
    this.sendWrites++;
    let written = await write();
    if ("failed" in written) {
      await this.dropCopies();
      // Meanwhile a newer change can have replaced this one.
      if (current()) written = await write();
    }
    this.sendWrites--;
    return "value" in written;
  }
  private async readSends(scope: CacheScope): Promise<SendRow[]> {
    const loaded = await this.run(async (db) => {
      const tx = db.transaction("drafts", "readonly");
      return this.scopeSends(tx.objectStore("drafts"), scope);
    });
    return "value" in loaded ? loaded.value : [];
  }
  private async sendKeys(store: IDBObjectStore, scope: CacheScope): Promise<string[]> {
    const keys = await idbRequest(store.index("scope").getAllKeys(cacheScopeKey(scope)));
    const prefix = sendKeyPrefix(scope);
    return (Array.isArray(keys) ? keys : []).filter(
      (key): key is string => typeof key === "string" && key.startsWith(prefix),
    );
  }
  private async scopeSends(store: IDBObjectStore, scope: CacheScope): Promise<SendRow[]> {
    const scopeKey = cacheScopeKey(scope);
    const rows: SendRow[] = [];
    for (const key of await this.sendKeys(store, scope)) {
      const row = decodeSendRow(await idbRequest(store.get(key)));
      if (row?.scopeKey === scopeKey) rows.push(row);
    }
    return rows;
  }
  private async adoptSends(
    scope: CacheScope,
    owner: string,
    started: number,
  ): Promise<ThreadSend[]> {
    const adopted = await this.run(async (db) => {
      const tx = db.transaction("drafts", "readwrite");
      const done = completed(tx);
      const store = tx.objectStore("drafts");
      const rows = (await this.scopeSends(store, scope))
        .filter((row) => row.owner === owner)
        .map((row) => ({ ...row, owner: this.owner }));
      for (const row of rows) store.put(row);
      await assertCommitted(done);
      return rows;
    });
    const rows = ("value" in adopted ? adopted.value : []).filter(
      (row) => !this.draftDeletedSince(threadKey(scope, row.threadId), started),
    );
    for (const row of rows) this.sends.set(row.key, row);
    return rows.map(({ threadId, send }) => ({ threadId, send }));
  }
  close(): void {
    this.database?.close();
    this.database = undefined;
    this.connection = undefined;
  }
}
