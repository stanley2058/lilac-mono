import { randomUUID } from "node:crypto";
import type { DisplayMessage } from "@stanley2058/lilac-client-protocol";
import type { DurableResolvedModelRequest, ModelReasoningEffort } from "@stanley2058/lilac-utils";
import { Result, type Result as ResultType } from "better-result";

import {
  SurfaceInvalidInput,
  SurfacePermissionDenied,
  SurfaceUnavailable,
  type SurfaceOperation,
  type SurfaceOperationError,
} from "../adapter";
import {
  projectThreadTimeline,
  sliceTimelineItem,
  timelineItemMessageId,
  type SurfaceThreadControlPort,
  type ThreadControlCaller,
  type ThreadReadInput,
  type ThreadReadResult,
  type ThreadSendMode,
  type ThreadSendResult,
} from "../thread-control";
import { nativeSurfaceError } from "./adapter";
import { nativeThreadId } from "./native-protocol";
import { nativeFailure, NativeStoreFailure } from "./errors";
import { withReadableFiles } from "./readable-files";
import { NATIVE_AUTO_STEER_COMMAND_PREFIX, type NativeStore } from "./store";
import type { NativeSurfaceStore } from "./store-surface";

export type NativeThreadControlDependencies = {
  readonly store: NativeStore;
  readonly surface: NativeSurfaceStore;
  readonly serviceUserId?: string;
  /** The deployment's cross-thread setting: whether an agent's message also runs the thread. */
  readonly shouldTriggerRun: () => boolean;
  readonly resolveModel: (
    modelId?: string,
    reasoning?: ModelReasoningEffort,
  ) => ResultType<DurableResolvedModelRequest, Error>;
  readonly kick: (threadId: string) => void;
  readonly notifyPostedMessage?: (threadId: string) => void;
  readonly cancel: (
    actorId: string,
    threadId: string,
    runId: string,
  ) => Promise<ResultType<void, Error>>;
  readonly now?: () => number;
};

function invalid(operation: SurfaceOperation, field: string, message: string) {
  return new SurfaceInvalidInput({ platform: "native", operation, field, message });
}

function cancellationError(error: Error): SurfaceOperationError {
  if (NativeStoreFailure.is(error)) return nativeSurfaceError("send-message", error);
  return new SurfaceUnavailable({
    platform: "native",
    operation: "send-message",
    message: error.message,
  });
}

const SEND_DISPOSITIONS = {
  prompt: "started",
  followup: "queued",
  steer: "steered",
} as const satisfies Record<string, ThreadSendResult["disposition"]>;

/**
 * Commands are scoped to the user, so a stable key per user makes retries idempotent. An `auto`
 * send carries the prefix that lets the store turn a steer that missed its run into a follow-up.
 */
function commandIdentity(commandId: string | undefined, mode: ThreadSendMode): string {
  const prefix = mode === "auto" ? NATIVE_AUTO_STEER_COMMAND_PREFIX : "agent-send-";
  if (!commandId) return `${prefix}${randomUUID()}`;
  return `${prefix}${digest(commandId)}`;
}

function digest(value: string): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex").slice(0, 40);
}

export function createNativeThreadControl(
  dependencies: NativeThreadControlDependencies,
): SurfaceThreadControlPort {
  const { store, surface } = dependencies;
  const serviceUserId = dependencies.serviceUserId ?? "lilac";

  /** Agent authority comes from the run's own thread, which its user must have started. */
  function authorizeCaller(caller: ThreadControlCaller, operation: SurfaceOperation) {
    return store
      .authorizeThread(caller.userId, nativeThreadId(caller.sourceThreadId))
      .mapError((error) => nativeSurfaceError(operation, error))
      .andThen((thread) =>
        thread.starterId === caller.userId
          ? Result.ok(thread)
          : Result.err(
              new SurfacePermissionDenied({
                platform: "native",
                operation,
                message: "Agent authority must match the source thread starter",
              }),
            ),
      );
  }

  /**
   * The thread a read opens and whose access it uses. Without a caller the read is agent memory's:
   * any retained thread, and only its messages.
   */
  function openForRead(caller: ThreadControlCaller | null, id: string, input: ThreadReadInput) {
    return Result.gen(function* () {
      if (caller) {
        yield* authorizeCaller(caller, "list-messages");
        const thread = yield* store
          .authorizeThread(caller.userId, id)
          .mapError((error) => nativeSurfaceError("list-messages", error));
        return Result.ok({ thread, userId: caller.userId });
      }
      const namesActivity = input.item && timelineItemMessageId(input.item.id) !== input.item.id;
      if (input.view === "activity" || namesActivity)
        return Result.err(
          new SurfacePermissionDenied({
            platform: "native",
            operation: "list-messages",
            message: "Agent memory holds only the messages of a thread, not its tool calls",
          }),
        );
      const thread = yield* store
        .getThreadRecord(id)
        .mapError((error) => nativeSurfaceError("list-messages", error));
      if (thread.deleted || thread.ephemeral || thread.mutationPending)
        return Result.err(
          nativeSurfaceError("list-messages", nativeFailure("not-found", "Thread is unavailable")),
        );
      return Result.ok({ thread, userId: thread.starterId });
    });
  }

  /**
   * Only a read with a user's own access gets URIs; agent memory's shows names and types. A relayed
   * read covers one thread, so it gets URIs for that thread's files alone.
   */
  function readableBy(caller: ThreadControlCaller | null, threadId: string) {
    const resourceUri = caller
      ? (uploadId: string) =>
          store.readUpload(caller.userId, uploadId).match({
            ok: (upload) => {
              // Files no message sent expire, though their records stay ready.
              if (upload.state !== "ready" || !upload.published) return undefined;
              if (caller.relayed && upload.threadId !== threadId) return undefined;
              return upload.resourceUri;
            },
            err: () => undefined,
          })
      : null;
    return (message: DisplayMessage) => withReadableFiles(message, resourceUri);
  }

  /** Reports a message's input outcome unless it was simply admitted. */
  function inputStateOf(message: DisplayMessage): string | undefined {
    const inputId = message.metadata?.inputId;
    if (!inputId) return undefined;
    return store.getInput(inputId).match({
      ok: (record) => (record.state === "admitted" ? undefined : record.state),
      err: () => undefined,
    });
  }

  /** One item of a message, from its text offset, for continuing a truncated item. */
  function readItem(
    userId: string,
    header: Pick<ThreadReadResult, "threadId" | "title" | "activeRunId">,
    item: NonNullable<ThreadReadInput["item"]>,
    maxChars: number,
    readable: (message: DisplayMessage) => DisplayMessage,
  ) {
    return surface
      .readMessage(userId, header.threadId, timelineItemMessageId(item.id))
      .mapError((error) => nativeSurfaceError("list-messages", error))
      .map((row) => {
        const full = row
          ? projectThreadTimeline(
              [readable(row.message)],
              "activity",
              Number.MAX_SAFE_INTEGER,
              inputStateOf,
            )
          : [];
        return { ...header, items: sliceTimelineItem(full, item, maxChars), hasMore: false };
      });
  }

  /** A page with the named message in it, and the messages on either side. */
  function listAround(
    userId: string,
    threadId: string,
    itemId: string,
    { limit, view }: Pick<ThreadReadInput, "limit" | "view">,
  ) {
    return Result.gen(function* () {
      const messageId = timelineItemMessageId(itemId);
      const anchor = yield* surface.readMessage(userId, threadId, messageId);
      if (!anchor)
        return Result.err(nativeFailure("not-found", `No message ${messageId} in this thread`));
      // A place in a tool call still opens the page there when the view hides the call itself.
      const shown = yield* surface.readMessage(userId, threadId, messageId, view);
      const target = shown ? [shown] : [];
      const room = limit - target.length;
      // One more than the page can hold shows whether older messages remain.
      const before = yield* surface.listMessages(userId, threadId, {
        beforeMessageId: messageId,
        limit: room + 1,
        view,
      });
      const after = room
        ? yield* surface.listMessages(userId, threadId, {
            afterMessageId: messageId,
            limit: room,
            view,
          })
        : [];
      // Each side gets half the room, and whatever the other side cannot fill.
      const olderCount = Math.min(
        before.length,
        Math.max(Math.floor(room / 2), room - after.length),
      );
      const older = before.slice(before.length - olderCount);
      const newer = after.slice(0, room - olderCount);
      return Result.ok({
        rows: [...older, ...target, ...newer],
        hasMore: before.length > olderCount,
      });
    });
  }

  function listPage(userId: string, threadId: string, input: ThreadReadInput) {
    if (input.around) return listAround(userId, threadId, input.around, input);
    return (
      surface
        .listMessages(userId, threadId, {
          limit: input.limit,
          view: input.view,
          ...(input.before ? { beforeMessageId: input.before } : {}),
          ...(input.after ? { afterMessageId: input.after } : {}),
        })
        // The message an `after` cursor names is itself older than the page.
        .map((rows) => ({ rows, hasMore: Boolean(input.after) || rows.length >= input.limit }))
    );
  }

  function otherThread(caller: ThreadControlCaller, threadId: string, operation: SurfaceOperation) {
    const id = nativeThreadId(threadId);
    if (id === nativeThreadId(caller.sourceThreadId))
      return Result.err(invalid(operation, "id", "This run already belongs to that thread"));
    return Result.ok(id);
  }

  return {
    async read(caller, threadId, input) {
      return Result.gen(function* () {
        const id = nativeThreadId(threadId);
        const { thread, userId } = yield* openForRead(caller, id, input);
        const header = {
          threadId: id,
          title: thread.title,
          activeRunId: thread.activeRunId ?? null,
        };
        const readable = readableBy(caller, id);
        if (input.item)
          return readItem(userId, header, input.item, input.maxCharsPerItem, readable);
        const { rows, hasMore } = yield* listPage(userId, id, input).mapError((error) =>
          nativeSurfaceError("list-messages", error),
        );
        const first = rows[0]?.message.id;
        const last = rows.at(-1)?.message.id ?? input.after;
        return Result.ok({
          ...header,
          items: projectThreadTimeline(
            rows.map((row) => readable(row.message)),
            input.view,
            input.maxCharsPerItem,
            inputStateOf,
          ),
          hasMore: Boolean(first && hasMore),
          ...(first && hasMore ? { before: first } : {}),
          ...(last ? { after: last } : {}),
        });
      });
    },

    async send(caller, threadId, input) {
      return Result.gen(function* () {
        yield* authorizeCaller(caller, "send-message");
        const id = yield* otherThread(caller, threadId, "send-message");
        const thread = yield* store
          .authorizeThread(caller.userId, id, true)
          .mapError((error) => nativeSurfaceError("send-message", error));
        const message: DisplayMessage = {
          // A retried post with the same key lands on the same message, which the store keeps once.
          id: input.commandId
            ? `agent-post-${digest(`${caller.userId}:${id}:${input.commandId}`)}`
            : randomUUID(),
          role: "assistant",
          metadata: {
            phase: "final",
            authorId: serviceUserId,
            createdAt: (dependencies.now ?? Date.now)(),
          },
          parts: [{ type: "text", text: input.text }],
        };
        if (!dependencies.shouldTriggerRun()) {
          yield* store
            .postMessage(caller.userId, id, message)
            .mapError((error) => nativeSurfaceError("send-message", error));
          dependencies.notifyPostedMessage?.(id);
          return Result.ok({ disposition: "posted" as const, messageId: message.id });
        }
        const model = yield* dependencies
          .resolveModel(thread.modelId, thread.reasoning)
          .mapError((error) => invalid("send-message", "model", error.message));
        const nativeInput = {
          threadId: id,
          commandId: commandIdentity(input.commandId, input.mode),
          historyGeneration: thread.historyGeneration,
          text: input.text,
          attachmentIds: [],
          skillIds: [],
          // The store admits steer or queue as a new prompt when the thread is idle.
          mode: input.mode === "queue" ? ("followup" as const) : ("steer" as const),
        };
        const replayed = yield* store
          .lookupInputReceipt(caller.userId, nativeInput)
          .mapError((error) => nativeSurfaceError("send-message", error));
        const receipt =
          replayed ??
          (yield* store
            .acceptSurfaceInput(caller.userId, nativeInput, serviceUserId, message, model)
            .mapError((error) => nativeSurfaceError("send-message", error)));
        dependencies.kick(id);
        const accepted = yield* store
          .getInput(receipt.inputId)
          .mapError((error) => nativeSurfaceError("send-message", error));
        const runId = accepted.mode === "steer" ? accepted.runId : accepted.requestId;
        return Result.ok({
          disposition: SEND_DISPOSITIONS[accepted.mode],
          messageId: receipt.messageId,
          ...(runId ? { runId } : {}),
        });
      });
    },

    async interrupt(caller, threadId, input) {
      return Result.gen(async function* () {
        yield* authorizeCaller(caller, "send-message");
        const id = yield* otherThread(caller, threadId, "send-message");
        const thread = yield* store
          .authorizeThread(caller.userId, id, true)
          .mapError((error) => nativeSurfaceError("send-message", error));
        const active = thread.activeRunId;
        if (input.runId && input.runId !== active)
          return Result.ok({ status: "ended" as const, runId: input.runId });
        if (!active) return Result.ok({ status: "idle" as const });
        yield* Result.await(
          dependencies
            .cancel(caller.userId, id, active)
            .then((result) => result.mapError(cancellationError)),
        );
        return Result.ok({ status: "cancelled" as const, runId: active });
      });
    },

    async create(caller, input) {
      return Result.gen(function* () {
        const source = yield* authorizeCaller(caller, "send-message");
        // Operator conversations are temporary, as the threads.create RPC enforces for them.
        if (source.ephemeral)
          return Result.err(
            new SurfacePermissionDenied({
              platform: "native",
              operation: "send-message",
              message: "A temporary conversation cannot start threads",
            }),
          );
        const thread = yield* store
          .createThread(caller.userId, {
            commandId: input.commandId
              ? `agent-create-${digest(`${nativeThreadId(caller.sourceThreadId)}:${input.commandId}`)}`
              : randomUUID(),
            ...(input.title ? { title: input.title } : {}),
          })
          .mapError((error) => nativeSurfaceError("send-message", error));
        return Result.ok({ threadId: thread.id, title: thread.title });
      });
    },
  };
}
