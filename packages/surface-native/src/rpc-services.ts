import { nativeSessionId } from "@stanley2058/lilac-surface-contracts/native/native-protocol";
import type { JobService } from "@stanley2058/lilac-execution/jobs/job-service";
import type { NativeQuestions } from "./questions";
import type { NativeSecretRequests } from "./secret-requests";
import type { NativePush } from "./push";
import type { NativeComputer } from "./computer";
import type { NativeReferences } from "./references";
import { resolveLinkPreview } from "./link-preview";
import type { NativeLiveFileService } from "./resources-live";
import type { NativeSubagents } from "./subagents";
import type { NativeWorkflows } from "./workflows";
import type { NativeSchedules } from "./schedules";
import { randomUUID } from "node:crypto";
import type {
  BootstrapReply,
  ReplayReply,
  TurnSlot,
  LiveUpdate,
  CatalogEvent,
  NativeRpcInputs,
  NativeThread,
  ResourceDisplay,
  ThreadEvent,
  DisplayStreamTarget,
} from "@stanley2058/lilac-client-protocol";
import { Result } from "better-result";
import type { ModelReasoningEffort, DurableResolvedModelRequest } from "@stanley2058/lilac-utils";
import type { NativeAuthenticator, NativePrincipal } from "./auth";
import type { NativeClerkAuthenticator } from "./auth-clerk";
import type { NativeCatalogService } from "./catalogs";
import type { NativeUploadRecord } from "@stanley2058/lilac-native-store/codec";
import { agentIdentity, nativeUserDisplay } from "@stanley2058/lilac-native-store/identity";
import type { NativeConfigService } from "./config-service";
import { nativeFailure } from "@stanley2058/lilac-native-store/errors";
import type { NativeExecution } from "./execution";
import type { NativeResourceService } from "./resources";
import type { ThemeEntry } from "@stanley2058/lilac-client-protocol";
import { nativeRpcValue, type NativeRpcServices, type NativeServiceError } from "./rpc";
import type { NativeExternalThreads } from "./search-external";
import type { NativeStore } from "@stanley2058/lilac-native-store/store";
import type { NativeTitleGeneration } from "./title-generation";
import type { NativeVoice } from "./voice";
import type { NativeSearchStore } from "@stanley2058/lilac-native-store/store-search";
import { searchExcerpt } from "@stanley2058/lilac-native-store/search-excerpt";
import {
  ReactorNameBudget,
  type NativeSurfaceStore,
} from "@stanley2058/lilac-native-store/store-surface";
import { cutResourceName } from "./output-projection";
import { cutReplyList } from "./reply-limits";

/** Clients delete what they lose access to, so a failed read must not look like lost access. */
function accessEnded(error: NativeServiceError): boolean {
  switch (error.code) {
    case "unauthorized":
    case "expired":
    case "forbidden":
    case "not-found":
      return true;
    default:
      return false;
  }
}

/** Returns null when the user has lost access. Any other error ends the stream as unavailable. */
function streamValue<T>(result: Result<T, NativeServiceError>): T | null {
  return nativeRpcValue(
    result.tryRecover((error) =>
      accessEnded(error) ? Result.ok(null) : Result.err(nativeFailure("sqlite", error.message)),
    ),
  );
}

export type NativeRpcServiceOptions = {
  jobs?: Pick<JobService, "stopSession">;
  questions?: Pick<NativeQuestions, "read" | "pending" | "dismiss">;
  secretRequests?: Pick<NativeSecretRequests, "answer">;
  push?: NativePush;
  computer?: Pick<NativeComputer, "read">;
  references?: Pick<NativeReferences, "resolve" | "read" | "range">;
  files?: Pick<NativeLiveFileService, "resolve" | "tree" | "document" | "saveDocument">;
  subagents?: Pick<NativeSubagents, "list" | "read" | "stream">;
  workflows?: Pick<NativeWorkflows, "list" | "get">;
  schedules?: Pick<NativeSchedules, "list" | "get" | "update" | "run" | "delete" | "endThread">;
  store: NativeStore;
  auth: NativeAuthenticator;
  installationId: string;
  workingIndicators?: () => readonly string[];
  themes?: () => Promise<ThemeEntry[]>;
  catalogs: Pick<NativeCatalogService, "get" | "subscribe"> &
    Partial<Pick<NativeCatalogService, "selection" | "models">>;
  config: Pick<NativeConfigService, "read" | "save" | "reloadMcp" | "mcpStatus" | "authorizeMcp">;
  titles?: Pick<NativeTitleGeneration, "regenerate">;
  voice?: Pick<NativeVoice, "status" | "cleanup">;
  execution: Pick<
    NativeExecution,
    "kick" | "cancel" | "rewind" | "deleteThread" | "validateCommand" | "context"
  >;
  resources: Pick<NativeResourceService, "reserve">;
  search: Pick<NativeSearchStore, "searchMessages">;
  external: Pick<NativeExternalThreads, "list" | "read">;
  surface: Pick<
    NativeSurfaceStore,
    "markTurnRead" | "setReaction" | "invokeAction" | "personalizeMessage" | "personalizePart"
  >;
  profileProvider?: Pick<NativeClerkAuthenticator, "lookupUser" | "updateDisplayName">;
  lookupUser?: NativeClerkAuthenticator["lookupUser"];
  resolveModel: (
    modelId?: string,
    reasoning?: ModelReasoningEffort,
  ) => Result<DurableResolvedModelRequest, Error>;
};

function displayResource(upload: NativeUploadRecord): ResourceDisplay {
  return {
    id: upload.id,
    name: cutResourceName(upload.filename),
    mediaType: upload.mediaType,
    size: upload.size,
    state: upload.state,
  };
}

function summarySignature(thread: NativeThread): string {
  return JSON.stringify([
    thread.id,
    thread.title,
    thread.modelId,
    thread.reasoning,
    thread.archived,
    thread.capabilities,
    thread.starterDisplayName,
    thread.starterAvatarUrl,
    thread.displayStatus,
    thread.waitingOn,
    thread.hasActiveWorkflow,
    thread.hasActiveSchedule,
    thread.workingSince,
    thread.preview,
  ]);
}

function noSchedule() {
  return Result.err(nativeFailure("not-found", "Schedule not found"));
}

function offsetCursor(cursor?: string): Result<number, Error> {
  if (cursor === undefined) return Result.ok(0);
  const offset = Number(cursor);
  if (!/^\d+$/u.test(cursor) || !Number.isSafeInteger(offset))
    return Result.err(nativeFailure("invalid", "Invalid page cursor"));
  return Result.ok(offset);
}

class CoalescedWake {
  private pending = true;
  private resolve: (() => void) | undefined;
  private readonly unsubscribe: () => void;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly abort = () => this.notify();

  constructor(
    subscribe: (notify: () => void) => () => void,
    private readonly signal?: AbortSignal,
  ) {
    this.unsubscribe = subscribe(() => this.notify());
    this.timer = setInterval(() => this.notify(), 30_000);
    this.timer.unref();
    signal?.addEventListener("abort", this.abort, { once: true });
  }

  notify(): void {
    this.pending = true;
    this.resolve?.();
    this.resolve = undefined;
  }

  async wait(): Promise<void> {
    if (!this.pending && !this.signal?.aborted)
      await new Promise<void>((resolve) => {
        this.resolve = resolve;
      });
    this.pending = false;
  }

  [Symbol.dispose](): void {
    this.unsubscribe();
    clearInterval(this.timer);
    this.signal?.removeEventListener("abort", this.abort);
    this.notify();
  }
}

export function createNativeRpcServices(options: NativeRpcServiceOptions): NativeRpcServices {
  const { store, auth, catalogs, config, execution, resources, search, external } = options;

  /**
   * Settling is a per-user sidebar preference that needs only read access, so a viewer who cannot
   * edit the thread moves their own sidebar without stopping anything for other participants.
   */
  function stopJobsForSettledThread(
    actorId: string,
    input: { readonly threadId: string; readonly section: string },
  ): void {
    if (input.section !== "settled" || !options.jobs) return;
    const canEdit = store.authorizeThread(actorId, input.threadId, true).match({
      ok: () => true,
      err: () => false,
    });
    if (canEdit) void options.jobs.stopSession(nativeSessionId(input.threadId), "thread_settled");
  }
  let catalogCursor = randomUUID();
  store.subscribe(() => {
    catalogCursor = randomUUID();
  });
  catalogs.subscribe(() => {
    catalogCursor = randomUUID();
  });

  function catalog(principal: NativePrincipal, revision?: string) {
    return store
      .getUser(principal.userId)
      .map((user) => catalogs.get({ key: `${user.id}_${user.toolMode}` }, revision));
  }

  function generation(
    principal: NativePrincipal,
    input: { threadId: string; historyGeneration: number },
  ) {
    return store.authorizeThread(principal.userId, input.threadId, true).andThen((thread) => {
      if (thread.historyGeneration !== input.historyGeneration)
        return Result.err(nativeFailure("stale", "Thread history changed"));
      return Result.ok(thread);
    });
  }

  function modelChoice(
    principal: NativePrincipal,
    modelId?: string,
    reasoning?: ModelReasoningEffort,
  ): Result<void, Error> {
    if (!modelId && !reasoning) return Result.ok();
    if (options.catalogs.selection)
      return options.catalogs.selection(modelId, reasoning)
        ? Result.ok()
        : Result.err(nativeFailure("invalid", "Model or reasoning setting is unavailable"));
    return catalog(principal).andThen((reply) => {
      if (reply.kind !== "catalog" || !reply.catalog.models.some((model) => model.id === modelId))
        return Result.err(nativeFailure("invalid", "Configured model is unavailable"));
      return Result.ok();
    });
  }

  function inputSelections(
    principal: NativePrincipal,
    input: NativeRpcInputs["inputs"]["submit"],
  ): Result<void, Error> {
    return Result.gen(function* () {
      const reply = yield* catalog(principal);
      if (reply.kind !== "catalog")
        return Result.err(nativeFailure("invalid", "Input catalog is unavailable"));
      for (const skillId of input.skillIds) {
        if (!reply.catalog.skills.some((skill) => skill.id === skillId))
          return Result.err(nativeFailure("invalid", "Selected skill is unavailable"));
      }
      if (
        input.command &&
        !reply.catalog.commands.some(
          (command) =>
            (command.kind === "custom" || command.id === "compact") &&
            command.id === input.command?.id,
        )
      )
        return Result.err(nativeFailure("invalid", "Selected command is unavailable"));
      return execution.validateCommand(input);
    });
  }

  function personalizeSlots(
    principal: NativePrincipal,
    threadId: string,
    slots: TurnSlot[],
  ): Result<TurnSlot[], Error> {
    const budget = new ReactorNameBudget();
    return Result.all(
      slots.map((slot): Result<TurnSlot, Error> => {
        if (slot.kind !== "ready") return Result.ok(slot);
        return Result.all(
          slot.messages.map((message) =>
            options.surface.personalizeMessage(principal.userId, threadId, message, budget),
          ),
        ).map((messages) => ({ ...slot, messages }));
      }),
    );
  }

  function personalizeChange(
    principal: NativePrincipal,
    threadId: string,
    change: LiveUpdate["changes"][number],
    budget: ReactorNameBudget,
  ): Result<LiveUpdate["changes"][number], Error> {
    switch (change.kind) {
      case "insert":
        return Result.all(
          change.slot.messages.map((message) =>
            options.surface.personalizeMessage(principal.userId, threadId, message, budget),
          ),
        ).map((messages) => ({ ...change, slot: { ...change.slot, messages } }));
      case "append-message":
        return options.surface
          .personalizeMessage(principal.userId, threadId, change.message, budget)
          .map((message) => ({ ...change, message }));
      case "set-part":
        return options.surface
          .personalizePart(principal.userId, threadId, change.messageId, change.part, budget)
          .map((part) => ({ ...change, part }));
      default:
        return Result.ok(change);
    }
  }

  function personalizeReplay(
    principal: NativePrincipal,
    threadId: string,
    reply: ReplayReply,
  ): Result<ReplayReply, Error> {
    switch (reply.kind) {
      case "window":
        return personalizeSlots(principal, threadId, reply.slots).map((slots) => ({
          ...reply,
          slots,
        }));
      case "delta": {
        const budget = new ReactorNameBudget();
        return Result.all(
          reply.changes.map((change) => personalizeChange(principal, threadId, change, budget)),
        ).map((changes) => ({ ...reply, changes }));
      }
      default:
        return Result.ok(reply);
    }
  }

  function regenerateTitle(
    principal: NativePrincipal,
    input: NativeRpcInputs["threads"]["update"],
  ) {
    return Result.gen(async function* () {
      const { threadId, expectedRevision, regenerateTitle: _, ...other } = input;
      if (Object.values(other).some((value) => value !== undefined))
        return Result.err(
          nativeFailure("invalid", "Regenerate the title without other thread changes"),
        );
      const thread = yield* store.authorizeThread(principal.userId, threadId, true);
      if (thread.revision !== expectedRevision)
        return Result.err(nativeFailure("stale", "Thread changed before this update"));
      if (thread.kind === "dm")
        return Result.err(nativeFailure("forbidden", "The DM cannot be renamed"));
      if (!options.titles)
        return Result.err(nativeFailure("invalid", "Title generation is unavailable"));
      yield* Result.await(options.titles.regenerate(thread.id));
      return store.getThread(principal.userId, thread.id);
    });
  }

  function syncThreadReplay(principal: NativePrincipal, input: NativeRpcInputs["threads"]["sync"]) {
    return store
      .sync(principal.userId, input.threadId, input.checkpoint)
      .andThen((reply) => personalizeReplay(principal, input.threadId, reply));
  }

  function pageThread(principal: NativePrincipal, input: NativeRpcInputs["threads"]["turnPage"]) {
    return Result.gen(function* () {
      const page = yield* store.turnPage(principal.userId, input);
      const budget = new ReactorNameBudget();
      const messages = yield* Result.all(
        page.messages.map((message) =>
          options.surface.personalizeMessage(principal.userId, input.threadId, message, budget),
        ),
      );
      if (!page.chunks) return Result.ok({ ...page, messages });
      const chunks = yield* Result.all(
        page.chunks.map((chunk) =>
          options.surface
            .personalizePart(principal.userId, input.threadId, chunk.messageId, chunk.part, budget)
            .map((part) => ({ ...chunk, part })),
        ),
      );
      return Result.ok({ ...page, messages, chunks });
    });
  }

  function resolveStream(principal: NativePrincipal, target: DisplayStreamTarget) {
    if (target.kind === "thread")
      return store.authorizeThread(principal.userId, target.threadId).map((thread) => thread.id);
    return (
      options.subagents?.stream(principal.userId, target) ??
      Result.err(nativeFailure("not-found", "Subagents unavailable"))
    ).map((stream) => stream.id);
  }

  function syncStream(principal: NativePrincipal, input: NativeRpcInputs["streams"]["sync"]) {
    if (input.target.kind === "thread")
      return syncThreadReplay(principal, {
        threadId: input.target.threadId,
        checkpoint: input.checkpoint,
      });
    return resolveStream(principal, input.target).andThen((id) =>
      store.syncAgentStream(principal.userId, input.target.threadId, id, input.checkpoint),
    );
  }

  async function* watchAgentStream(
    principal: NativePrincipal,
    input: NativeRpcInputs["streams"]["watch"],
    id: string,
    signal?: AbortSignal,
  ): AsyncGenerator<ThreadEvent> {
    using wake = new CoalescedWake(
      (notify) =>
        store.subscribe((changed) => {
          if (!changed || changed === id || changed === input.target.threadId) notify();
        }),
      signal,
    );
    let checkpoint = input.checkpoint;
    let first = true;
    while (!signal?.aborted) {
      await wake.wait();
      if (signal?.aborted) return;
      const reply = streamValue(
        Result.gen(function* () {
          yield* auth.checkSession(principal);
          return syncStream(principal, { target: input.target, checkpoint });
        }),
      );
      if (!reply) {
        yield { kind: "revoked" };
        return;
      }
      checkpoint = reply.checkpoint;
      if (first || reply.kind !== "unchanged") yield { kind: "replay", reply };
      first = false;
    }
  }

  function selectedThread(
    principal: NativePrincipal,
    input: NativeRpcInputs["bootstrap"]["get"],
  ): Result<Pick<BootstrapReply, "selectedThread" | "selectedThreadUnavailable">, Error> {
    if (!input.threadId) return Result.ok({});
    return syncThreadReplay(principal, { threadId: input.threadId, checkpoint: input.checkpoint })
      .map((reply) => ({ selectedThread: reply }))
      .tryRecover((error) =>
        Result.ok(accessEnded(error) ? { selectedThreadUnavailable: true as const } : {}),
      );
  }

  async function* watchThread(
    principal: NativePrincipal,
    input: NativeRpcInputs["threads"]["watch"],
    signal?: AbortSignal,
  ): AsyncGenerator<ThreadEvent, void, void> {
    using wake = new CoalescedWake(
      (notify) =>
        store.subscribe((threadId) => {
          if (!threadId || threadId === input.threadId) notify();
        }),
      signal,
    );
    let checkpoint = input.checkpoint;
    let first = true;
    let summary: string | undefined;
    const receipts = new Map<string, string>();
    while (!signal?.aborted) {
      await wake.wait();
      if (signal?.aborted) return;
      const update = streamValue(
        Result.gen(function* () {
          yield* auth.checkSession(principal);
          const snapshot = yield* store.getThreadUpdate(
            principal.userId,
            input.threadId,
            checkpoint,
          );
          const reply = yield* personalizeReplay(principal, input.threadId, snapshot.reply);
          return Result.ok({ ...snapshot, reply });
        }),
      );
      if (update === null) {
        yield { kind: "revoked" };
        return;
      }
      const { reply } = update;
      const afterRevision =
        checkpoint?.historyGeneration === reply.checkpoint.historyGeneration
          ? checkpoint.projectionRevision
          : undefined;
      const changedInputs = update.checkReceipts
        ? store
            .listInputReceipts(principal.userId, input.threadId, { afterRevision })
            .match({ ok: (items) => items, err: () => [] })
        : [];
      checkpoint = reply.checkpoint;
      if (first || reply.kind !== "unchanged") yield { kind: "replay", reply };
      if (signal?.aborted) return;
      const signature = summarySignature(update.summary);
      if (summary !== signature && !first) {
        const current = streamValue(
          auth
            .checkSession(principal)
            .andThen(() => store.getThread(principal.userId, input.threadId)),
        );
        if (current === null) {
          yield { kind: "revoked" };
          return;
        }
        yield { kind: "thread", thread: current };
      }
      summary = signature;
      first = false;
      for (const changed of changedInputs) {
        if (signal?.aborted) return;
        const current = streamValue(
          Result.gen(function* () {
            yield* auth.checkSession(principal);
            const thread = yield* store.authorizeThread(principal.userId, input.threadId);
            if (thread.historyGeneration !== reply.checkpoint.historyGeneration)
              return Result.ok({ receipt: null });
            const record = yield* store.getInput(changed.inputId);
            if (record.historyGeneration !== thread.historyGeneration)
              return Result.ok({ receipt: null });
            return Result.ok({
              receipt: {
                inputId: record.id,
                messageId: record.messageId,
                turnId: record.turnId,
                runId: record.runId,
                state: record.state,
              },
            });
          }),
        );
        if (!current) {
          yield { kind: "revoked" };
          return;
        }
        if (!current.receipt) {
          wake.notify();
          break;
        }
        const receiptKey = JSON.stringify(current.receipt);
        if (receipts.get(current.receipt.inputId) === receiptKey) continue;
        receipts.delete(current.receipt.inputId);
        receipts.set(current.receipt.inputId, receiptKey);
        if (receipts.size > 256) {
          const oldest = receipts.keys().next().value;
          if (oldest !== undefined) receipts.delete(oldest);
        }
        yield { kind: "input", receipt: current.receipt };
      }
    }
  }

  async function* watchCatalog(
    principal: NativePrincipal,
    cursor: string,
    signal?: AbortSignal,
  ): AsyncGenerator<CatalogEvent, void, void> {
    let resync = cursor !== catalogCursor;
    let catalogChanged = false;
    const pending = new Set<string>();
    const visible = new Map<string, string>();
    const track = (threadId: string, signature: string) => {
      visible.set(threadId, signature);
      if (visible.size <= 1000) return;
      const oldest = visible.keys().next().value;
      if (oldest !== undefined) visible.delete(oldest);
    };
    const trackListed = () =>
      store.listThreads(principal.userId, { limit: 100, excludeSettled: true }).match({
        ok: (threads) => {
          for (const thread of threads) track(thread.id, catalogThreadSignature(thread));
        },
        err: () => undefined,
      });
    trackListed();
    /** The client can load a thread before its change reaches the stream, so it counts from here. */
    const follow = (threadId: string): boolean => {
      if (visible.has(threadId)) return true;
      const authorized = store
        .authorizeThread(principal.userId, threadId)
        .match({ ok: () => true, err: () => false });
      if (authorized) track(threadId, "");
      return authorized;
    };
    const isWithdrawn = (threadId: string): boolean =>
      store
        .authorizeThread(principal.userId, threadId)
        .match({ ok: () => false, err: accessEnded });
    using wake = new CoalescedWake((notify) => {
      const stopCatalog = catalogs.subscribe(() => {
        catalogChanged = true;
        notify();
      });
      const stopStore = store.subscribe((threadId) => {
        if (threadId && !follow(threadId)) return;
        if (threadId) pending.add(threadId);
        if (!threadId || pending.size > 100) resync = true;
        notify();
      });
      return () => {
        stopCatalog();
        stopStore();
      };
    }, signal);
    while (!signal?.aborted) {
      await wake.wait();
      if (signal?.aborted) return;
      const accessible = auth
        .checkSession(principal)
        .andThen(() => store.getUser(principal.userId))
        .match({ ok: () => true, err: () => false });
      if (!accessible) return;
      if (catalogChanged) {
        catalogChanged = false;
        const next = catalog(principal).unwrapOr(null);
        if (next?.kind === "catalog")
          yield {
            kind: "catalog-invalidated",
            revision: next.catalog.revision,
            cursor: catalogCursor,
          };
        if (resync || pending.size > 0) wake.notify();
        continue;
      }
      if (resync) {
        resync = false;
        const changed = [...pending];
        pending.clear();
        // A client that loads the list again still keeps the threads that are gone from it.
        for (const threadId of changed) {
          if (!isWithdrawn(threadId) || !visible.delete(threadId)) continue;
          yield { kind: "removed", threadId, cursor: catalogCursor };
        }
        // The client now loads the list again, so later changes count from what it finds there.
        trackListed();
        yield { kind: "resync", cursor: catalogCursor };
        continue;
      }
      for (const threadId of pending) {
        if (resync) break;
        pending.delete(threadId);
        if (
          signal?.aborted ||
          !auth.checkSession(principal).match({ ok: () => true, err: () => false })
        )
          return;
        const visibleToClient = store.getThreadRecord(threadId).match({
          ok: (record) =>
            principal.provider === "operator"
              ? record.ephemeral?.sessionId === principal.sessionId
              : !record.ephemeral,
          err: () => true,
        });
        if (!visibleToClient) {
          visible.delete(threadId);
          continue;
        }
        const { thread, removed } = store
          .getThread(principal.userId, threadId)
          .match<{ thread?: NativeThread; removed?: boolean }>({
            ok: (value) => ({ thread: value }),
            err: (error) => ({ removed: accessEnded(error) }),
          });
        if (removed) {
          if (!visible.delete(threadId)) continue;
          yield { kind: "removed", threadId, cursor: catalogCursor };
          continue;
        }
        if (!thread) {
          // The client can now load a state of this thread that is not known here.
          track(threadId, "");
          yield { kind: "resync", cursor: catalogCursor };
          continue;
        }
        const signature = catalogThreadSignature(thread);
        const known = visible.get(threadId);
        if (known === signature) continue;
        const settled = store.isSidebarThreadSettled(principal.userId, threadId).unwrapOr(false);
        const current = settled ? `settled_${signature}` : signature;
        if (known === current) continue;
        track(threadId, current);
        if (settled) {
          yield { kind: "resync", cursor: catalogCursor };
          continue;
        }
        yield { kind: "thread", thread, cursor: catalogCursor };
      }
    }
  }

  function catalogThreadSignature(thread: NativeThread): string {
    return `${summarySignature(thread)}_${thread.activeRunId ?? ""}`;
  }

  const success = () => ({ ok: true as const });
  return {
    notifications: {
      presence: (principal, input, signal) =>
        options.push?.presence(principal.userId, input, signal) ?? Result.ok({ ok: true as const }),
      key: () =>
        options.push?.key() ??
        Result.err(nativeFailure("invalid", "Background push is unavailable")),
      subscribe: (principal, input) =>
        options.push?.subscribe(principal.userId, input, principal.sessionId) ??
        Result.err(nativeFailure("invalid", "Background push is unavailable")),
      unsubscribe: (principal, input) =>
        options.push?.unsubscribe(principal.userId, input.endpoint) ??
        Result.ok({ ok: true as const }),
      read: (principal, input) => store.notificationContent(principal.userId, input.threadId),
    },
    streams: {
      sync: syncStream,
      watch(principal, input, signal) {
        if (input.target.kind === "thread")
          return store
            .authorizeThread(principal.userId, input.target.threadId)
            .map(() =>
              watchThread(
                principal,
                { threadId: input.target.threadId, checkpoint: input.checkpoint },
                signal,
              ),
            );
        return resolveStream(principal, input.target).map((id) =>
          watchAgentStream(principal, input, id, signal),
        );
      },
      hydrate(principal, input) {
        if (input.target.kind === "thread")
          return store
            .hydrate(principal.userId, { ...input, threadId: input.target.threadId })
            .andThen((hydration) =>
              personalizeSlots(principal, input.target.threadId, hydration.slots).map((slots) => ({
                ...hydration,
                slots,
              })),
            );
        return resolveStream(principal, input.target).andThen((id) =>
          store.hydrateAgentStream(principal.userId, input.target.threadId, id, {
            ...input,
            threadId: id,
          }),
        );
      },
      turnPage(principal, input) {
        if (input.target.kind === "thread")
          return pageThread(principal, { ...input, threadId: input.target.threadId });
        return resolveStream(principal, input.target).andThen((id) =>
          store.pageAgentStream(principal.userId, input.target.threadId, id, {
            ...input,
            threadId: id,
          }),
        );
      },
      activity(principal, input) {
        const { turnId, partId } = input;
        if (input.target.kind === "thread")
          return store.activityText(principal.userId, {
            threadId: input.target.threadId,
            turnId,
            partId,
          });
        return resolveStream(principal, input.target).andThen((id) =>
          store.agentStreamActivityText(principal.userId, input.target.threadId, id, {
            turnId,
            partId,
          }),
        );
      },
    },
    appearance: {
      async themes() {
        return Result.ok({ themes: options.themes ? await options.themes() : [] });
      },
    },
    links: {
      async preview(_principal, input, signal) {
        return Result.ok(await resolveLinkPreview(input.url, signal));
      },
    },
    bootstrap: {
      get(principal, input) {
        return Result.gen(function* () {
          const viewer = yield* store.getUser(principal.userId);
          const items =
            principal.provider === "operator"
              ? []
              : yield* store.listThreads(principal.userId, { limit: 30, excludeSettled: true });
          const direct =
            principal.provider === "operator"
              ? undefined
              : yield* store.ensureDirectThread(principal.userId);
          const lastListed = items.at(-1);
          const nextCursor =
            items.length === 30 && lastListed
              ? `${lastListed.updatedAt}_${lastListed.id}`
              : undefined;
          if (direct) items.unshift(direct);
          const displayCatalog = yield* catalog(principal, input.catalogRevision);
          const workingIndicators = options.workingIndicators?.();
          const selected = yield* selectedThread(principal, input);
          if (
            selected.selectedThread &&
            input.threadId &&
            !items.some((thread) => thread.id === input.threadId)
          )
            items.push(yield* store.getThread(principal.userId, input.threadId));
          return Result.ok({
            installationId: options.installationId,
            transport: (yield* store.getDeployment()).settings.transport,
            viewer: nativeUserDisplay(viewer),
            threads: { items, ...(nextCursor ? { nextCursor } : {}) },
            catalog: displayCatalog,
            ...selected,
            catalogCursor,
            ...(workingIndicators ? { workingIndicators: [...workingIndicators] } : {}),
          });
        });
      },
      watch(principal, input, signal) {
        return Result.ok(watchCatalog(principal, input.cursor, signal));
      },
    },
    sidebar: {
      preferences(principal) {
        return store.getSidebarPreferences(principal.userId);
      },
      configure(principal, input) {
        return store.configureSidebar(principal.userId, input);
      },
      list(principal, input) {
        return store.listSidebar(principal.userId, input);
      },
      move(principal, input) {
        return store.moveSidebarThread(principal.userId, input).map((moved) => {
          stopJobsForSettledThread(principal.userId, input);
          return moved;
        });
      },
    },
    threads: {
      context(principal, input) {
        return execution.context(principal.userId, input.threadId).andThen((context) =>
          store.getDeployment().map((deployment) => ({
            ...context,
            timestampGapMs: deployment.settings.dmTimestampGapMs,
          })),
        );
      },
      outline(principal, input) {
        return store.getDeployment().andThen((deployment) =>
          store.outline(principal.userId, input.threadId, {
            beforePosition: input.beforePosition,
            dmContextGapMs: deployment.settings.dmContextGapMs,
          }),
        );
      },
      outlinePreviews(principal, input) {
        return store.outlinePreviews(principal.userId, input).map((previews) => ({
          historyGeneration: input.historyGeneration,
          previews,
        }));
      },
      get(principal, input) {
        return auth
          .checkSession(principal)
          .andThen(() => store.getThread(principal.userId, input.threadId));
      },
      list(principal, input) {
        return Result.gen(function* () {
          const limit = input.limit ?? 30;
          const items = yield* store.listThreads(principal.userId, {
            limit,
            cursor: input.cursor,
            archived: input.archived,
            excludeSettled: input.excludeSettled,
            query: input.query,
          });
          return Result.ok({
            items,
            ...(items.length === limit
              ? { nextCursor: `${items.at(-1)!.updatedAt}_${items.at(-1)!.id}` }
              : {}),
          });
        });
      },
      create(principal, input) {
        if (principal.provider === "operator")
          return Result.err(
            nativeFailure(
              "forbidden",
              "Operator conversations are managed by the terminal session",
            ),
          );
        return modelChoice(principal, input.modelId, input.reasoning).andThen(() =>
          store.createThread(principal.userId, input),
        );
      },
      update(principal, input) {
        if (input.regenerateTitle) return regenerateTitle(principal, input);
        return Result.gen(function* () {
          const thread = yield* store.authorizeThread(principal.userId, input.threadId, true);
          if (input.modelId !== undefined || input.reasoning !== undefined)
            yield* modelChoice(
              principal,
              input.modelId ?? thread.modelId,
              input.reasoning ??
                (input.modelId && input.modelId !== thread.modelId ? undefined : thread.reasoning),
            );
          const updated = yield* store.updateThread(principal.userId, {
            ...input,
            revision: input.expectedRevision,
            commandId: randomUUID(),
          });
          if (input.archived === true) {
            void options.jobs?.stopSession(nativeSessionId(input.threadId), "thread_archived");
            options.schedules?.endThread(input.threadId);
          }
          return Result.ok(updated);
        });
      },
      async delete(principal, input) {
        return Result.gen(async function* () {
          yield* Result.await(execution.deleteThread(principal.userId, input));
          options.schedules?.endThread(input.threadId);
          return Result.ok(success());
        });
      },
      markRead(principal, input) {
        return options.surface
          .markTurnRead(principal.userId, input.threadId, input.turnId)
          .map(success);
      },
      sync(principal, input) {
        return syncThreadReplay(principal, input);
      },
      watch(principal, input, signal) {
        return store
          .authorizeThread(principal.userId, input.threadId)
          .map(() => watchThread(principal, input, signal));
      },
      hydrate(principal, input) {
        return store.hydrate(principal.userId, input).andThen((hydration) =>
          personalizeSlots(principal, input.threadId, hydration.slots).map((slots) => ({
            ...hydration,
            slots,
          })),
        );
      },
      turnPage: pageThread,
      async rewind(principal, input) {
        return Result.gen(async function* () {
          const rewound = yield* Result.await(
            execution.rewind(principal.userId, { ...input, revision: input.expectedRevision }),
          );
          const reply = yield* store.sync(principal.userId, input.threadId);
          return Result.ok({ text: rewound.text, checkpoint: reply.checkpoint });
        });
      },
    },
    actions: {
      invoke(principal, input) {
        return options.surface.invokeAction(principal.userId, input);
      },
    },
    reactions: {
      set(principal, input) {
        return options.surface
          .setReaction(principal.userId, input.threadId, input.messageId, input.emoji, input.active)
          .map(success);
      },
    },
    participants: {
      list(principal, input) {
        return store
          .listParticipants(principal.userId, input.threadId)
          .map((items) => ({ items: cutReplyList("participants.list", items, 256) }));
      },
      set(principal, input) {
        return store.shareThread(principal.userId, { ...input, grant: input.role }).map(success);
      },
      remove(principal, input) {
        return store.shareThread(principal.userId, { ...input, grant: null }).map(success);
      },
    },
    profile: {
      async get(principal) {
        return Result.gen(async function* () {
          const user = yield* store.getUser(principal.userId);
          if (principal.provider !== "clerk") return Result.ok(nativeUserDisplay(user));
          if (!options.profileProvider)
            return Result.err(nativeFailure("invalid", "Profile provider is unavailable"));
          const profile = yield* Result.await(options.profileProvider.lookupUser(user.providerId));
          const current = yield* store.getUser(user.id);
          if (
            current.displayName !== user.displayName ||
            current.providerAvatarUrl !== user.providerAvatarUrl ||
            current.avatar?.blob.sha256 !== user.avatar?.blob.sha256
          )
            return Result.ok(nativeUserDisplay(current));
          const updated = yield* store.setUserProfile(user.id, {
            displayName: profile.displayName,
            providerAvatarUrl: profile.avatarUrl ?? null,
          });
          return Result.ok(nativeUserDisplay(updated));
        });
      },
      async update(principal, input) {
        return Result.gen(async function* () {
          const user = yield* store.getUser(principal.userId);
          if (principal.provider !== "clerk")
            return store.setUserProfile(user.id, input).map(nativeUserDisplay);
          if (!options.profileProvider)
            return Result.err(nativeFailure("invalid", "Profile provider is unavailable"));
          const profile = yield* Result.await(
            options.profileProvider.updateDisplayName(user.providerId, input.displayName),
          );
          const updated = yield* store.setUserProfile(user.id, {
            displayName: profile.displayName,
          });
          return Result.ok(nativeUserDisplay(updated));
        });
      },
    },
    identity: {
      update(principal, input) {
        return store.setAgentIdentity(principal.userId, input).map(agentIdentity);
      },
    },
    users: {
      list(principal, input) {
        return store.listUsers(principal.userId, input);
      },
      async add(principal, input) {
        return Result.gen(async function* () {
          yield* store.requireOwner(principal.userId);
          if (!options.lookupUser || principal.provider !== "clerk")
            return Result.err(
              nativeFailure("forbidden", "Local authentication has one fixed owner"),
            );
          const provider = yield* Result.await(options.lookupUser(input.providerUserId));
          const existing = yield* store.findUserByProviderId(provider.providerUserId);
          if (existing) return Result.ok(nativeUserDisplay(existing));
          const created = yield* store.upsertUser({
            id: randomUUID(),
            providerId: provider.providerUserId,
            displayName: provider.displayName,
            role: "participant",
            toolMode: input.toolMode,
          });
          return Result.ok(nativeUserDisplay(created));
        });
      },
      setToolMode(principal, input) {
        return store
          .setToolMode(principal.userId, input.userId, input.toolMode)
          .map(nativeUserDisplay);
      },
    },
    inputs: {
      async submit(principal, input) {
        // Synchronous so the run state read here still holds when acceptInput picks the mode.
        return Result.gen(function* () {
          const existing = yield* store.lookupInputReceipt(principal.userId, input);
          if (existing) return Result.ok(existing);
          yield* inputSelections(principal, input);
          const thread = yield* store.authorizeThread(principal.userId, input.threadId, true);
          if (input.command?.id === "compact") {
            if (
              input.mode === "steer" ||
              input.command.arguments.trim() ||
              input.attachmentIds.length ||
              input.skillIds.length
            )
              return Result.err(nativeFailure("invalid", "Send /compact on its own as a new turn"));
            if (!(yield* store.getLatestCanonicalRequestId(thread.id)))
              return Result.err(
                nativeFailure("invalid", "There is no completed context to compact"),
              );
          }
          const reasoning =
            input.reasoning ??
            (input.modelId && input.modelId !== thread.modelId ? undefined : thread.reasoning);
          // The store admits a steer without an active run as a prompt, which needs a pinned model.
          const steering = input.mode === "steer" && !!thread.activeRunId;
          if (!steering) yield* modelChoice(principal, input.modelId ?? thread.modelId, reasoning);
          const resolvedModelRequest =
            steering && !input.command
              ? undefined
              : yield* options.resolveModel(input.modelId ?? thread.modelId, reasoning);
          const receipt = yield* store.acceptInput(principal.userId, input, {
            resolvedModelRequest,
          });
          return Result.ok(receipt);
        });
      },
    },
    runs: {
      async cancel(principal, input) {
        return Result.gen(async function* () {
          const thread = yield* generation(principal, input);
          const runId = input.runId ?? thread.activeRunId;
          if (input.runId && thread.activeRunId !== input.runId)
            return Result.err(nativeFailure("stale", "The active run changed"));
          yield* Result.await(execution.cancel(principal.userId, input.threadId, runId));
          return Result.ok(success());
        });
      },
      queue(principal, input) {
        return store.listQueuedInputs(principal.userId, input.threadId).map((items) => ({ items }));
      },
      async removeQueued(principal, input) {
        return Result.gen(async function* () {
          yield* generation(principal, input);
          const pending = yield* store.getInput(input.inputId);
          if (pending.threadId !== input.threadId)
            return Result.err(nativeFailure("forbidden", "Input belongs to another thread"));
          yield* store.removeInput(principal.userId, input.inputId);
          return Result.ok(success());
        });
      },
    },
    catalogs: {
      async models(_principal, input) {
        return Result.ok((await options.catalogs.models?.(input)) ?? { providers: [], models: [] });
      },
      favorites(principal) {
        return store.getModelFavorites(principal.userId);
      },
      favorite(principal, input) {
        return store.setModelFavorite(principal.userId, input.modelId, input.favorite);
      },
      get(principal, input) {
        return catalog(principal, input.revision);
      },
    },
    files: {
      tree: (principal, input) =>
        options.files
          ? options.files.tree(principal.userId, input.threadId)
          : Result.err(nativeFailure("not-found", "File browsing is unavailable")),
      document: (principal, input) =>
        options.files
          ? options.files.document(principal.userId, input.threadId, input.path)
          : Result.err(nativeFailure("not-found", "File browsing is unavailable")),
      save: (principal, input) =>
        options.files
          ? options.files.saveDocument(principal.userId, input)
          : Result.err(nativeFailure("not-found", "File editing is unavailable")),
      resolve: (principal, input, signal) =>
        options.files
          ? options.files.resolve(principal.userId, input.threadId, input.path, signal)
          : Result.err(nativeFailure("not-found", "File browsing is unavailable")),
    },
    voice: {
      status() {
        return Result.ok(options.voice?.status() ?? { transcription: false, cleanup: false });
      },
      async cleanup(_principal, input, signal) {
        if (!options.voice)
          return Result.err(nativeFailure("invalid", "Transcript cleanup is off"));
        return (await options.voice.cleanup(input.text, signal)).map((text) => ({ text }));
      },
    },
    resources: {
      reserve(principal, input) {
        return resources
          .reserve(principal.userId, {
            threadId: input.threadId,
            filename: input.name,
            mediaType: input.mediaType,
            size: input.size,
            commandId: input.commandId,
          })
          .map(displayResource);
      },
      get(principal, input) {
        return store.readUpload(principal.userId, input.resourceId).map(displayResource);
      },
    },
    config: {
      readDeployment(principal) {
        return store.readDeployment(principal.userId);
      },
      setDeployment(principal, input) {
        return store.setDeployment(principal.userId, input);
      },
      read(principal, input) {
        return config.read(principal.userId, input.kind);
      },
      save(principal, input) {
        return config.save(principal.userId, input);
      },
      async reloadMcp(principal) {
        return (await config.reloadMcp(principal.userId)).map((outcomes) => ({
          servers: cutReplyList(
            "config.reloadMcp",
            outcomes.map((outcome) => ({
              name: outcome.serverId,
              state: outcome.result,
              reconciliation: outcome.reconciliation,
              ...(outcome.error ? { error: outcome.error.slice(0, 4096) } : {}),
            })),
            256,
          ),
        }));
      },
      mcpStatus(principal) {
        return config.mcpStatus(principal.userId).map(({ servers, oauthCallbackUrl }) => ({
          servers: cutReplyList(
            "config.mcpStatus",
            servers.map((status) =>
              status.status === "available"
                ? {
                    name: status.serverId,
                    transport: status.transport,
                    state: status.status,
                    toolCount: status.toolCount,
                  }
                : {
                    name: status.serverId,
                    transport: status.transport,
                    state: status.status,
                    error: status.error.slice(0, 4096),
                  },
            ),
            256,
          ),
          ...(oauthCallbackUrl ? { oauthCallbackUrl } : {}),
        }));
      },
      async authorizeMcp(principal, input) {
        return (await config.authorizeMcp(principal.userId, input.serverId)).map((result) =>
          result.status === "authorized"
            ? { status: result.status }
            : { status: result.status, authorizationUrl: result.authorizationUrl },
        );
      },
    },
    references: {
      range: (principal, target) =>
        options.references?.range(principal.userId, target) ??
        Result.err(nativeFailure("not-found", "References unavailable")),
      resolve: (principal, target) =>
        options.references?.resolve(principal.userId, target) ??
        Result.err(nativeFailure("not-found", "References unavailable")),
      read: (principal, input) =>
        options.references?.read(principal.userId, input) ??
        Result.err(nativeFailure("not-found", "References unavailable")),
    },
    search: {
      query(principal, input) {
        return Result.gen(function* () {
          const limit = input.limit ?? 30;
          const offset = yield* offsetCursor(input.cursor);
          const rows = yield* search.searchMessages(principal.userId, {
            query: input.query,
            threadId: input.threadId,
            limit: limit + 1,
            offset,
            phraseFirst: true,
          });
          return Result.ok({
            items: rows.slice(0, limit).map((row) => ({
              threadId: row.threadId,
              turnId: row.turnId,
              messageId: row.messageId,
              position: row.turnPosition,
              title: row.title,
              excerpt: searchExcerpt(row.text, input.query),
              surface: "native" as const,
            })),
            ...(rows.length > limit ? { nextCursor: String(offset + limit) } : {}),
          });
        });
      },
    },
    questions: {
      read: (principal, input) =>
        options.questions?.read(principal.userId, input) ??
        Result.err(nativeFailure("not-found", "Questions are unavailable")),
      pending: (principal, input) =>
        options.questions?.pending(principal.userId, input) ??
        Result.err(nativeFailure("not-found", "Questions are unavailable")),
      dismiss: (principal, input) =>
        options.questions?.dismiss(principal.userId, input) ??
        Result.err(nativeFailure("not-found", "Questions are unavailable")),
    },
    secrets: {
      answer: (principal, input) =>
        options.secretRequests?.answer(principal.userId, input) ??
        Result.err(nativeFailure("not-found", "Secret requests are unavailable")),
    },
    computer: {
      read: (principal, input, signal) =>
        options.computer?.read(principal.userId, input, signal) ?? Result.ok({ desktop: null }),
    },
    subagents: {
      list: (principal, input) =>
        options.subagents?.list(principal.userId, input) ?? Result.ok({ items: [] }),
      read: (principal, input) =>
        options.subagents?.read(principal.userId, input) ??
        Result.err(nativeFailure("not-found", "Subagent not found")),
    },
    workflows: {
      list: (principal, input) =>
        options.workflows?.list(principal.userId, input) ?? Result.ok({ items: [] }),
      get: (principal, input) =>
        options.workflows?.get(principal.userId, input) ??
        Result.err(nativeFailure("not-found", "Workflow not found")),
    },
    schedules: {
      list: (principal) => options.schedules?.list(principal.userId) ?? Result.ok({ items: [] }),
      get: (principal, input) =>
        options.schedules?.get(principal.userId, input.scheduleId) ?? noSchedule(),
      update: (principal, input) =>
        options.schedules?.update(principal.userId, input) ?? noSchedule(),
      run: (principal, input) =>
        options.schedules?.run(principal.userId, input.scheduleId) ?? noSchedule(),
      delete: (principal, input) =>
        options.schedules?.delete(principal.userId, input.scheduleId) ?? noSchedule(),
    },
    external: {
      list(principal, input) {
        return external.list(principal.userId, input);
      },
      read(principal, input) {
        return external.read(principal.userId, input);
      },
    },
  };
}
