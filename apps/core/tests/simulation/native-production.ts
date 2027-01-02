import type {
  BootstrapInput,
  BootstrapReply,
  NativeInput,
  NativeQuestion,
  NativeThread,
  ScheduleSummary,
  SecretRequestAnswer,
  TurnSlot,
} from "@stanley2058/lilac-client-protocol";
import type { NativeStore } from "@stanley2058/lilac-native-store/store";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { RecordedChooser } from "./engine/decisions";
import { installVirtualGlobals, running } from "./engine/globals";
import { Generation, Simulation } from "./engine/simulation";
import { loadCorePipeline, type CorePipeline } from "./core-pipeline";
import type { Production } from "./production";
import { loadSignInProduction, type SignInProduction } from "./sign-in-production";
import {
  loadWebProduction,
  type Attachment,
  type UploadReference,
  type WebProduction,
} from "./web-production";

export type { ScheduleSummary };
export type Checkpoint = {
  readonly protocolVersion: 1;
  readonly historyGeneration: number;
  readonly projectionRevision: number;
  readonly cursor: string;
};

/** What the scenario uses of the client. Its own types need the DOM library, which Core does without. */
export type ClientThread = {
  readonly checkpoint: Checkpoint | undefined;
  readonly slotIds: readonly string[];
  get(slotId: string): TurnSlot | undefined;
};

export type ClientRpc = {
  readonly participants: {
    set(input: {
      readonly threadId: string;
      readonly userId: string;
      readonly role: "read" | "edit";
    }): Promise<unknown>;
    remove(input: { readonly threadId: string; readonly userId: string }): Promise<unknown>;
  };
  readonly runs: {
    cancel(input: ThreadCommand & { readonly runId?: string }): Promise<unknown>;
    queue(input: { readonly threadId: string }): Promise<{
      readonly items: ReadonlyArray<{ readonly inputId: string; readonly text: string }>;
    }>;
    removeQueued(input: ThreadCommand & { readonly inputId: string }): Promise<unknown>;
  };
  readonly threads: {
    rewind(
      input: ThreadCommand & { readonly turnId: string; readonly expectedRevision: number },
    ): Promise<unknown>;
    create(input: {
      readonly commandId: string;
      readonly title: string;
      readonly autoTitle?: boolean;
    }): Promise<NativeThread>;
    update(input: {
      readonly threadId: string;
      readonly expectedRevision: number;
      readonly title?: string;
      readonly archived?: boolean;
    }): Promise<NativeThread>;
    delete(input: ThreadCommand): Promise<unknown>;
    sync(input: { readonly threadId: string }): Promise<{ readonly checkpoint: Checkpoint }>;
  };
  readonly users: {
    setToolMode(input: {
      readonly userId: string;
      readonly toolMode: "restricted" | "full";
    }): Promise<unknown>;
  };
  readonly schedules: {
    list(input: object): Promise<{ readonly items: readonly ScheduleSummary[] }>;
    update(input: { readonly scheduleId: string; readonly enabled: boolean }): Promise<unknown>;
    run(input: { readonly scheduleId: string }): Promise<unknown>;
    delete(input: { readonly scheduleId: string }): Promise<unknown>;
  };
  readonly secrets: {
    answer(input: {
      readonly threadId: string;
      readonly messageId: string;
      readonly answer: SecretRequestAnswer;
    }): Promise<unknown>;
  };
  readonly questions: {
    pending(input: { readonly threadId: string }): Promise<readonly NativeQuestion[]>;
    dismiss(input: {
      readonly threadId: string;
      readonly messageId: string;
      readonly token: string;
      readonly historyGeneration: number;
    }): Promise<unknown>;
  };
};

type ThreadCommand = {
  readonly threadId: string;
  readonly commandId: string;
  readonly historyGeneration: number;
};

export type ClientEvent =
  | { readonly kind: "bootstrap"; readonly bootstrap: BootstrapReply }
  | { readonly kind: "thread"; readonly thread: NativeThread }
  | { readonly kind: "removed"; readonly threadId: string }
  | { readonly kind: "connection"; readonly state: string }
  | { readonly kind: "input" | "catalog" | "error" };

export type SubmitOutcome = {
  readonly kind: "accepted" | "uncertain" | "rejected";
  readonly error?: { readonly message: string };
};

export type SimulatedClient = {
  readonly rpc: ClientRpc | undefined;
  readonly connectionState: string;
  start(threadId?: string): Promise<void>;
  selectThread(threadId: string | undefined): Promise<void>;
  subscribe(listener: (event: ClientEvent) => void): () => void;
  submit(input: NativeInput): Promise<SubmitOutcome>;
  retry(commandId: string): Promise<SubmitOutcome>;
  hydrate(threadId: string, slotId: string): Promise<void>;
  loadTurnPage(threadId: string, slotId: string): Promise<void>;
};

export type ClientScope = {
  readonly installationId: string;
  readonly principalId: string;
  readonly protocolVersion: 1;
  readonly projectionVersion: 1;
};
type ReadBootstrap = (input: BootstrapInput, signal?: AbortSignal) => Promise<BootstrapReply>;

export type WebSession = {
  readonly client: SimulatedClient;
  readonly scope: ClientScope;
  readonly initial: BootstrapReply;
};

export type WebSessionState =
  | { readonly kind: "starting" | "offline" }
  | {
      readonly kind: "login";
      readonly message?: string;
      readonly signingOut?: boolean;
      readonly logoutFailed?: boolean;
    }
  | { readonly kind: "ready"; readonly session: WebSession };

export type WebSessionController = {
  start(): Promise<void>;
  subscribe(listener: () => void): () => void;
  getSnapshot(): WebSessionState;
  logout(endProviderSession: () => Promise<unknown>): Promise<void>;
};

export type ThreadMetadataStore = {
  getState(): {
    readonly threads: ReadonlyMap<string, NativeThread>;
    readonly listed: readonly NativeThread[];
    setListed(update: (current: readonly NativeThread[]) => readonly NativeThread[]): void;
  };
};

/** `ComposerSubmission` of the page. */
type Submission = {
  readonly text: string;
  readonly mode: "steer" | "followup";
  readonly skillIds: readonly string[];
  readonly attachments: readonly Attachment[];
};

/** `PendingInput` of the page: a message that Core has not confirmed. */
export type PendingEntry = {
  readonly commandId: string;
  readonly text: string;
  readonly createdAt: number;
  readonly submission: Submission;
  readonly input?: NativeInput;
  readonly error?: string;
  readonly optimisticSlotIds?: readonly string[];
  readonly restored?: { readonly opensTurn: boolean };
  readonly filesLost?: boolean;
  readonly state: "preparing" | "uncertain" | "rejected" | "accepted";
};

/** `creation` in `DraftThread` of the page: a conversation that begins with a message. */
export type Creation = {
  readonly commandId: string;
  readonly title: string;
  readonly autoTitle?: boolean;
  readonly entry: PendingEntry;
};

type StoredSend = { readonly commandId: string; readonly text: string };
export type WebDraft = {
  readonly text: string;
  readonly skillIds: readonly string[];
  readonly attachmentReferences?: readonly UploadReference[];
};
export type RestoredSend = { readonly threadId: string; readonly send: StoredSend };

export type WebCache = {
  readonly persistent: boolean;
  saveDraft(scope: ClientScope, threadId: string, draft: WebDraft): Promise<void>;
  flushDrafts(): Promise<void>;
  readDraft(scope: ClientScope, threadId: string): Promise<WebDraft>;
  deleteDraft(scope: ClientScope, threadId: string): Promise<void>;
  listLocalDrafts(
    scope: ClientScope,
  ): Promise<ReadonlyArray<{ readonly threadId: string; readonly draft: WebDraft }>>;
  createSend(scope: ClientScope, threadId: string, send: StoredSend): Promise<void>;
  updateSend(scope: ClientScope, threadId: string, send: StoredSend, from?: string): Promise<void>;
  deleteSend(scope: ClientScope, threadId: string, commandId: string): Promise<void>;
  restoreSends(
    scope: ClientScope,
    receive: (sends: readonly RestoredSend[]) => void,
  ): Promise<void>;
};

type PendingEntries = ReadonlyMap<string, PendingEntry[]>;
export type PendingPatch = Partial<PendingEntry> | null;

export type NativeProduction = {
  readonly order: CorePipeline["native"];
  readonly runtime: typeof import("@stanley2058/lilac-surface-native/runtime");
  readonly bus: typeof import("../../src/runtime/core-event-bus");
  readonly nativeStore: typeof import("@stanley2058/lilac-native-store/store");
  readonly transcripts: typeof import("@stanley2058/lilac-transcript/transcript-store");
  readonly resources: typeof import("@stanley2058/lilac-transcript/resource");
  readonly workflows: typeof import("@stanley2058/lilac-workflow/durable-workflow-store");
  readonly blobs: typeof import("@stanley2058/lilac-blob-storage");
  readonly utils: typeof import("@stanley2058/lilac-utils");
  readonly commands: typeof import("@stanley2058/lilac-utils/custom-command-manager");
  readonly client: {
    readonly NativeClient: new (options: {
      readonly scope: ClientScope;
      readonly transport: "websocket";
      readonly openSocket: () => unknown;
      readonly bootstrap: ReadBootstrap;
      readonly cache?: object;
    }) => SimulatedClient;
    readonly MemoryNativeCache: new () => object;
  };
  readonly webCache: {
    readonly WebNativeCache: new (options: {
      readonly indexedDB: object;
      readonly maxThreads?: number;
      readonly locks: object;
    }) => WebCache;
  };
  readonly pendingInput: {
    canRetryInput(entry: PendingEntry): boolean;
    notSent(entry: PendingEntry, error: string): Partial<PendingEntry>;
    deliverPendingInput(
      entry: PendingEntry,
      prepare: () => Promise<NativeInput | undefined>,
      submit: (input: NativeInput) => Promise<SubmitOutcome>,
      update: (patch: PendingPatch) => Promise<void> | void,
      editable: boolean,
    ): Promise<SubmitOutcome | undefined>;
    storedOrLate(stored: Promise<void> | void): Promise<void>;
    patchPendingInputs(
      inputs: PendingEntries,
      threadId: string,
      update: ((entries: PendingEntry[]) => PendingEntry[]) | null,
    ): PendingEntries;
  };
  readonly storedSend: {
    storedSend(
      entry: PendingEntry,
      uploads: readonly Attachment[],
      creation?: Creation,
    ): StoredSend;
    restoredInput(send: StoredSend): PendingEntry;
    restoredCreation(send: StoredSend): Creation | undefined;
    storePendingChange(
      cache: WebCache,
      scope: ClientScope,
      threadId: string,
      before: readonly PendingEntry[],
      after: readonly PendingEntry[],
      uploads: readonly Attachment[],
    ): Promise<void>;
  };
  readonly draftThread: {
    prepareDraftSend(
      thread: {
        readonly draft: WebDraft;
        readonly attachments: readonly Attachment[];
        readonly title: string;
        readonly creation?: Creation;
      },
      submission: Submission,
    ): Creation;
  };
  readonly inputMode: {
    inputDeliveryOptions(
      active: boolean,
      requestedMode: "steer" | "followup",
      modelId: undefined,
      customCommand: false,
    ): Pick<NativeInput, "mode" | "modelId">;
  };
  readonly webBootstrap: {
    readonly WebSessionController: new (options: {
      readonly cache: object;
      readonly openSocket: () => unknown;
      readonly openHttp: () => never;
      readonly bootstrap: ReadBootstrap;
      readonly currentUrl: () => URL;
      readonly channel: object | null;
    }) => WebSessionController;
  };
  readonly web: WebProduction;
  readonly signIn: SignInProduction;
  readonly webHttp: {
    readonly readBootstrap: ReadBootstrap;
    decodeWebBootstrap(value: unknown): {
      match<T>(cases: { ok: (reply: BootstrapReply) => T; err: (error: Error) => T }): T;
    };
  };
  readonly threadMetadata: {
    createThreadMetadataStore(initial: readonly NativeThread[]): ThreadMetadataStore;
    followClientThreads(store: ThreadMetadataStore, client: SimulatedClient): () => void;
    mergeThread(current: NativeThread | undefined, next: NativeThread): NativeThread;
  };
  readonly connectionLifecycle: {
    watchConnectionLifecycle(client: SimulatedClient, page: object, events: object): () => void;
  };
};

export async function loadNativeProduction({ root }: Production): Promise<NativeProduction> {
  const runtime = path.join(root, "packages/surface-native/src/runtime.ts");
  if (!existsSync(runtime)) throw new Error(`${root} has no native surface`);
  const load = (file: string) => import(path.join(root, file));
  const utils: NativeProduction["utils"] = await load("packages/utils/index.ts");
  endCatalogSubscriptions(utils.modelCatalogCache);
  return {
    order: (await loadCorePipeline(root)).native,
    runtime: await import(runtime),
    bus: await load("apps/core/src/runtime/core-event-bus.ts"),
    nativeStore: await load("packages/native-store/src/store.ts"),
    transcripts: await load("packages/transcript/src/transcript-store.ts"),
    resources: await load("packages/transcript/src/resource/index.ts"),
    workflows: await load("packages/workflow/src/durable-workflow-store.ts"),
    blobs: await load("packages/blob-storage/src/index.ts"),
    utils,
    commands: await load("packages/utils/custom-command-manager.ts"),
    client: await load("packages/client/src/index.ts"),
    webCache: await load("apps/web/src/cache.ts"),
    pendingInput: await load("apps/web/src/pending-input.ts"),
    storedSend: await load("apps/web/src/stored-send.ts"),
    draftThread: await load("apps/web/src/draft-thread.ts"),
    inputMode: await load("apps/web/src/input-mode.ts"),
    webBootstrap: await load("apps/web/src/bootstrap.ts"),
    webHttp: await load("apps/web/src/http.ts"),
    web: await loadWebProduction(root),
    signIn: await loadSignInProduction(root),
    threadMetadata: await load("apps/web/src/thread-metadata-store.ts"),
    connectionLifecycle: await load("apps/web/src/connection-lifecycle.ts"),
  };
}

/** The cache belongs to the module, so it outlives a simulated process and would keep all of its memory. */
function endCatalogSubscriptions(cache: NativeProduction["utils"]["modelCatalogCache"]): void {
  const subscribe = cache.subscribe.bind(cache);
  cache.subscribe = (listener) => {
    const unsubscribe = subscribe(listener);
    running.getStore()?.onEnd(unsubscribe);
    return unsubscribe;
  };
}

export const OWNER = "owner";
/** Takes part in the conversations that the owner shares, and has conversations of its own. */
export const GUEST = "guest";
const AGENT = "lilac";
const EVENTS = { events: 1, eventsPerInstant: 1, virtualMs: 1 };

/** The databases of Core, by the name of their file. */
export const DATABASES = {
  native: "native-surface.db",
  transcripts: "transcripts.db",
  workflows: "workflows.db",
} as const;

export type NativeSeed = {
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly threads: readonly string[];
};
type SeedOptions = {
  readonly retentionMs?: number;
  /** A second user can write in the first conversation and read the second one. */
  readonly hasGuest?: boolean;
  /** Who begins each conversation, if not the owner. Then the guest may not use all tools, and can write in each. */
  readonly starters?: readonly string[];
};
const seeds = new Map<string, Promise<NativeSeed>>();

/** Migrated databases with one conversation for each number of turns. Every case starts from a copy. */
export function seedNativeDatabase(
  { root, Result }: Production,
  production: NativeProduction,
  turns: readonly number[],
  options: SeedOptions = {},
): Promise<NativeSeed> {
  const key = `${root} ${turns.join(",")} ${options.retentionMs} ${options.hasGuest} ${options.starters}`;
  const seed = seeds.get(key) ?? buildSeed(production, Result, turns, options);
  seeds.set(key, seed);
  return seed;
}

async function buildSeed(
  production: NativeProduction,
  Result: Production["Result"],
  turns: readonly number[],
  options: SeedOptions,
): Promise<NativeSeed> {
  const directory = await mkdtemp(path.join(tmpdir(), "lilac-simulation-seed-"));
  const file = (name: string) => path.join(directory, name);
  try {
    const simulation = new Simulation(new RecordedChooser({}), EVENTS);
    const generation = new Generation(simulation, "seed", 1);
    using _globals = installVirtualGlobals(() => {});
    const threads = running.run(generation, () => {
      new production.transcripts.SqliteTranscriptStore(file(DATABASES.transcripts)).close();
      new production.workflows.DurableWorkflowStore(file(DATABASES.workflows)).close();
      const database = new Database(file(DATABASES.native), { create: true });
      const created = seedConversations(production, Result, database, turns, options);
      database.close();
      return created;
    });
    const files = new Map<string, Uint8Array>();
    for (const name of Object.values(DATABASES)) files.set(name, await readFile(file(name)));
    return { files, threads };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const GRANTS = ["edit", "read"] as const;

function seedConversations(
  { nativeStore }: NativeProduction,
  Result: Production["Result"],
  database: Database,
  turns: readonly number[],
  { retentionMs, hasGuest, starters }: SeedOptions,
): readonly string[] {
  const store = new nativeStore.NativeStore(database);
  store.initialize().unwrap();
  for (const [id, role] of [
    [OWNER, "owner"],
    [AGENT, "service"],
    ...(hasGuest ? ([[GUEST, "participant"]] as const) : []),
  ] as const) {
    store
      .upsertUser({
        id,
        providerId: role === "service" ? "service:lilac" : id,
        displayName: id,
        role,
        toolMode: id === GUEST && starters ? "restricted" : "full",
      })
      .unwrap();
  }
  store
    .initializeDeployment({
      transport: "websocket",
      titleModel: "main",
      outputStreaming: "paragraph",
      dmContextGapMs: 7_200_000,
      dmTimestampGapMs: 7_200_000,
      oldMessageSelectionMaxAgeMs: null,
      storageRetentionMaxAgeMs: retentionMs ?? null,
      crossThreadSend: { triggerRun: false },
    })
    .unwrap();
  return turns.map((count, index) => {
    const title = `Conversation ${index + 1}`;
    const starter = starters?.[index] ?? OWNER;
    const thread = store.createThread(starter, { commandId: `seed-${index}`, title }).unwrap();
    for (let turn = 1; turn <= count; turn += 1) seedTurn(store, Result, thread.id, `old-${turn}`);
    const grant = hasGuest ? (starters ? "edit" : GRANTS[index]) : undefined;
    if (grant && starter === OWNER)
      store.shareThread(OWNER, { threadId: thread.id, userId: GUEST, grant }).unwrap();
    return thread.id;
  });
}

function seedTurn(
  store: NativeStore,
  Result: Production["Result"],
  threadId: string,
  text: string,
): void {
  const receipt = store
    .acceptInput(OWNER, {
      threadId,
      commandId: `seed-${threadId}-${text}`,
      historyGeneration: 0,
      text,
      mode: "prompt",
      attachmentIds: [],
      skillIds: [],
    })
    .unwrap();
  const input =
    store.prepareInput(receipt.inputId).unwrap() ?? store.getInput(receipt.inputId).unwrap();
  const turnId = input.turnId;
  if (!turnId) throw new Error("A seeded input has no turn");
  store.settleInput(input.id, "admitted").unwrap();
  store
    .appendMessage(threadId, 0, turnId, {
      id: `answer-${turnId}`,
      role: "assistant",
      metadata: { authorId: AGENT, createdAt: input.createdAt },
      parts: [{ type: "text", text: `Answer to ${text}.` }],
    })
    .unwrap();
  store
    .projectTurn(threadId, 0, `seed-${turnId}`, turnId, (slot) => {
      const { position } = slot;
      return Result.ok({
        slot: { ...slot, state: "complete" as const },
        changes: [{ kind: "turn-state" as const, turnId, position, state: "complete" as const }],
      });
    })
    .unwrap();
  store.markInputCompleted(input.id).unwrap();
}
