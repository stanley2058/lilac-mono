import type { JobService } from "@stanley2058/lilac-execution/jobs/job-service";
import type { ModelMessage } from "ai";
import { isDeepStrictEqual } from "node:util";
import {
  expandAssistantCitations,
  collectCitations,
  CITATION_INPUT_LIMIT,
  DEFAULT_DM_CONTEXT_GAP_MS,
  type DisplayMessage,
  type NativeQuestion,
} from "@stanley2058/lilac-client-protocol";
import type { BlobStore } from "@stanley2058/lilac-blob-storage";
import {
  EventPublishContractInvalid,
  EventPublishTransportFailed,
  lilacEventTypes,
  type LilacBus,
  type StoredMessageV1,
} from "@stanley2058/lilac-event-bus";
import { Result, type Result as ResultType } from "better-result";
import { CUSTOM_COMMAND_TEXT_PREFIX } from "@stanley2058/lilac-utils/custom-commands";
import type { CustomCommandManager } from "@stanley2058/lilac-utils/custom-command-manager";
import {
  TranscriptStoreSqliteDriverFailure,
  type TranscriptSnapshot,
  type TranscriptStore,
} from "@stanley2058/lilac-transcript/transcript-store";
import { parseNativeRequestEnvelope } from "@stanley2058/lilac-surface-contracts/authenticated-request";
import { RequestDeliveryCodecFailure } from "@stanley2058/lilac-request-delivery/types";
import { prepareStoredMessagesForBus } from "@stanley2058/lilac-request-delivery/prepare-bus-messages";
import {
  escapeSurfaceMetadataTags,
  formatSurfaceMetadataLine,
  parseSurfaceMetadataLine,
} from "@stanley2058/lilac-surface-contracts/surface-metadata";
import type {
  NativeInputRecord,
  NativeThreadRecord,
  NativeUploadRecord,
} from "@stanley2058/lilac-native-store/codec";
import { nativeFailure, NativeStoreFailure } from "@stanley2058/lilac-native-store/errors";
import { nativeSessionId } from "@stanley2058/lilac-surface-contracts/native/native-protocol";
import type { NativeRunnerLifecycle, NativeRunnerRequest } from "./runner-port";
import { nullableAuthority, type NativeStore } from "@stanley2058/lilac-native-store/store";
import type { NativeMetrics } from "./metrics";
import { opensNativeTurn } from "./turn-transcript";
import { projectAssistantTextHistory } from "@stanley2058/lilac-transcript/assistant-text-history";
import { deleteRequestBlobHandles } from "@stanley2058/lilac-request-delivery/request-blob-handles";

type UserContent = Exclude<Extract<StoredMessageV1, { role: "user" }>["content"], string>;

export type ReadNativeDelivery = (
  deliveryId: string,
) => ResultType<
  | "missing"
  | "owned"
  | "completed"
  | "failed"
  | "cancelled"
  | "abandoned"
  | "target-expired"
  | "interactive-expired",
  Error
>;

export type NativeRunnerControl = {
  /** Also ends those of the stopped requests that have not reached the session yet. */
  cancelNativeSession(
    sessionId: string,
    stopped?: readonly Pick<NativeRunnerRequest, "requestId" | "requestDeliveryId">[],
  ): Promise<ResultType<void, Error>>;
};

/** The same input fails in the same way on each later try. */
function isPermanentPublishFailure(error: Error): boolean {
  if (error instanceof AggregateError) return error.errors.some(isPermanentPublishFailure);
  if (EventPublishContractInvalid.is(error)) return true;
  return (
    error instanceof NativeStoreFailure &&
    (error.code === "invalid" || error.code === "forbidden" || error.code === "not-found")
  );
}

/** How long a message waits for a file that makes no progress. It holds up all that follow it. */
const UPLOAD_STALL_LIMIT_MS = 10 * 60_000;

export function createNativeExecution(options: {
  metrics?: NativeMetrics;
  store: NativeStore;
  bus: Pick<LilacBus, "publish">;
  transcriptStore: TranscriptStore;
  blobStore?: BlobStore;
  runner: () => NativeRunnerControl | undefined;
  customCommands?: CustomCommandManager;
  expandReferences?: (
    userId: string,
    text: string,
  ) => Promise<ResultType<string, Error>> | ResultType<string, Error>;
  validateSkill?: (skillId: string, starterId: string) => boolean;
  getOldMessageSelectionMaxAgeMs?: () => number | undefined;
  getDmContextGapMs?: () => number;
  now?: () => number;
  deliveryState?: ReadNativeDelivery;
  jobs?: Pick<JobService, "stopSession" | "discardRequestJobs" | "holdWakes">;
  /** Grows while an upload makes progress. */
  uploadProgress?: (uploadId: string) => number;
  warn?: (message: string, error: Error) => void;
}) {
  const { store } = options;
  const publications = new Map<string, Promise<ResultType<void, Error>>>();
  const followUps = new Map<string, Promise<ResultType<void, Error>>>();
  const activeCompactions = new Map<string, readonly ModelMessage[]>();
  const cancelingThreads = new Map<string, number>();
  /** Threads whose rewind or deletion runs now. */
  const mutatingThreads = new Set<string>();
  const rewinds = new Map<
    string,
    Promise<ResultType<{ text: string; historyGeneration: number }, Error>>
  >();
  const uploadWaits = new Map<string, { readonly progress: number; readonly since: number }>();
  let accepting = true;

  /** A row that does not decode counts as one that retention has deleted. */
  function readTranscript(requestId: string): ResultType<TranscriptSnapshot | null, Error> {
    const read = options.transcriptStore.getRequestTranscript?.({ requestId }) ?? Result.ok(null);
    return read.tryRecover((error) => {
      if (TranscriptStoreSqliteDriverFailure.is(error))
        return Result.err(nativeFailure("sqlite", error.message));
      options.warn?.("Native transcript is unreadable", error);
      return Result.ok(null);
    });
  }

  function validate(request: NativeRunnerRequest): ReturnType<NativeRunnerLifecycle["validate"]> {
    return Result.gen(function* () {
      const native = parseNativeRequestEnvelope(request);
      if (!native)
        return Result.err(nativeFailure("invalid", "Native request metadata is invalid"));
      const input = yield* store.getInput(native.inputId);
      const thread = yield* store.authorizeThread(input.initiatingUserId, input.threadId, true);
      const starter = yield* store.getUser(thread.starterId);
      if (!input.resolvedModelRequest)
        return Result.err(nativeFailure("invalid", "Native input has no pinned model selection"));
      const requestId = input.mode === "steer" ? input.runId : input.requestId;
      if (
        input.state !== "admitted" ||
        input.completedAt !== undefined ||
        thread.deleted ||
        thread.mutationPending ||
        input.historyGeneration !== thread.historyGeneration ||
        native.historyGeneration !== input.historyGeneration ||
        native.threadId !== input.threadId ||
        native.turnId !== input.turnId ||
        !!native.compact !== (input.command?.id === "compact") ||
        native.authorUserId !== input.authorId ||
        native.starterUserId !== starter.id ||
        native.requestDeliveryId !== input.deliveryId ||
        request.requestDeliveryId !== input.deliveryId ||
        request.requestId !== requestId ||
        native.requestId !== requestId ||
        request.sessionId !== nativeSessionId(input.threadId)
      )
        return Result.err(
          nativeFailure("stale", "Native request no longer matches its accepted intent"),
        );
      // For an expired run, let the runner record target-expired on the original delivery.
      if (
        input.mode === "steer" &&
        thread.activeRunId !== input.runId &&
        !(yield* targetExpired(input))
      ) {
        yield* settleUnreadSteer(input, "abandoned");
        return Result.err(nativeFailure("stale", "The steering target has ended"));
      }
      const previousRequestId = yield* store.getLatestCanonicalRequestId(input.threadId);
      const previous = previousRequestId ? yield* readTranscript(previousRequestId) : null;
      return Result.ok({
        createdAt: input.createdAt,
        ...(previous?.providerState ? { historyProviderState: previous.providerState } : {}),
        safetyMode:
          input.pinnedToolMode === "full" ? ("trusted" as const) : ("restricted" as const),
        resolvedModelRequest: input.resolvedModelRequest,
      });
    });
  }

  function directHistorySuffix(
    threadId: string,
    firstPosition: number,
    canonical: readonly StoredMessageV1[],
  ) {
    return Result.gen(function* () {
      for (const [index, message] of canonical.entries()) {
        if (message.role !== "user") continue;
        let content = "";
        if (typeof message.content === "string") content = message.content;
        else if (message.content[0]?.type === "text") content = message.content[0].text;
        const header = parseSurfaceMetadataLine(content);
        if (header?.meta.platform !== "native" || header.meta.thread_id !== threadId) continue;
        const direct = yield* store.getInputByRequestId(
          `native:${threadId}:${header.meta.message_id}`,
        );
        if (!direct || direct.mode === "steer" || direct.position < firstPosition) continue;
        return Result.ok({
          messages: canonical.slice(index),
          firstRequestId: direct.requestId,
        });
      }
      return Result.ok({ messages: [] as readonly StoredMessageV1[] });
    });
  }

  function selectFirstInput(
    thread: NativeThreadRecord,
    sessionAt: number,
  ): ResultType<NativeInputRecord | null, Error> {
    if (thread.kind === "dm")
      return store.selectSessionStartInput(thread.id, {
        gapMs: options.getDmContextGapMs?.() ?? DEFAULT_DM_CONTEXT_GAP_MS,
        at: sessionAt,
      });
    const maxAgeMs = options.getOldMessageSelectionMaxAgeMs?.();
    const cutoff =
      maxAgeMs === undefined ? 0 : Math.max(0, (options.now?.() ?? Date.now()) - maxAgeMs);
    return store.selectCanonicalInput(thread.id, { since: cutoff });
  }

  type TurnTranscript = {
    readonly messages: readonly StoredMessageV1[];
    readonly contextMeta?: TranscriptSnapshot["contextMeta"];
  };

  type SelectedHistory = {
    messages: readonly StoredMessageV1[];
    firstRequestId?: string;
  };

  function canonicalSource(threadId: string, turn: NativeInputRecord) {
    return turn.canonicalHistoryStartRequestId
      ? store.getInputByRequestId(turn.canonicalHistoryStartRequestId)
      : store.selectCanonicalInput(threadId);
  }

  /**
   * Transcript retention deletes the rows of an idle thread. The thread itself still holds what
   * people wrote and what the agent answered, so a missing row is rebuilt from that.
   */
  function turnTranscript(turn: NativeInputRecord): ResultType<TurnTranscript, Error> {
    return Result.gen(function* () {
      const snapshot = yield* readTranscript(turn.requestId);
      if (snapshot) return Result.ok(snapshot);
      return visibleTurnMessages(turn).map((messages) => ({ messages }));
    });
  }

  function visibleTurnMessages(
    turn: NativeInputRecord,
  ): ResultType<readonly StoredMessageV1[], Error> {
    return Result.gen(function* () {
      const shown = turn.turnId ? yield* store.getTurnMessages(turn.turnId) : [];
      const opening = shown.find((message) => message.id === turn.messageId);
      const messages: StoredMessageV1[] = [yield* visibleInputMessage(turn, opening)];
      for (const message of shown) {
        if (message === opening) continue;
        if (message.metadata?.inputId) {
          const steer = yield* store.getInput(message.metadata.inputId);
          messages.push(yield* visibleInputMessage(steer, message));
          continue;
        }
        const text = displayedText(message);
        if (message.role === "assistant" && text)
          messages.push({ role: "assistant", content: text });
      }
      return Result.ok(messages);
    });
  }

  function displayedText(message: DisplayMessage): string {
    return message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
  }

  /** A turn is found by the header of its opening input, so an input that is not shown keeps that. */
  function visibleInputMessage(
    input: NativeInputRecord,
    shown: DisplayMessage | undefined,
  ): ResultType<StoredMessageV1, Error> {
    return Result.gen(function* () {
      const thread = yield* store.getThreadRecord(input.threadId);
      const question = input.questionReply
        ? yield* nullableAuthority(
            store.readQuestion(
              input.initiatingUserId,
              input.threadId,
              input.questionReply.messageId,
            ),
          )
        : null;
      const typed = shown
        ? expandAssistantCitations(displayedText(shown))
        : "(This message is not shown in the conversation.)";
      const content: UserContent = [yield* inputText(thread, input, question, typed)];
      for (const part of shown?.parts ?? []) {
        if (part.type !== "data-resource") continue;
        const attachment = yield* nullableAuthority(store.getUpload(part.data.resourceId));
        if (attachment?.state !== "ready" || !attachment.resourceUri) continue;
        const readable = yield* nullableAuthority(
          store.authorizeThread(thread.starterId, attachment.threadId),
        );
        if (readable) content.push(attachmentPart(attachment, attachment.resourceUri));
      }
      return Result.ok({ role: "user" as const, content });
    });
  }

  function attachmentPart(attachment: NativeUploadRecord, uri: string): UserContent[number] {
    return {
      type: "resource",
      uri,
      filename: attachment.filename,
      mediaType: attachment.mediaType,
      size: attachment.size,
    };
  }

  function inputText(
    thread: NativeThreadRecord,
    input: NativeInputRecord,
    question: NativeQuestion | null,
    typed: string,
  ): ResultType<UserContent[number], Error> {
    return store.getUser(input.authorId).map((author) => {
      const header = formatSurfaceMetadataLine({
        platform: "native",
        thread_id: input.threadId,
        user_id: author.id,
        user_name: author.displayName || `user_${author.id}`,
        message_id: input.messageId,
        message_time: new Date(input.createdAt).toISOString(),
      });
      const skillText = input.skillIds.map((skillId) => `Use the skill $${skillId}.`).join("\n");
      const dmInstruction =
        thread.kind === "dm"
          ? "This is an ongoing personal conversation that may span unrelated topics. Follow the latest message, use earlier messages when relevant, and treat completed requests as history. Ask briefly when a reference is ambiguous. Older conversation can be searched.\n\n"
          : "";
      const questionContext = question
        ? `Reply to question ${question.questionCallId}:\n${JSON.stringify((question.prompts ?? []).map((prompt) => ({ header: prompt.header, question: prompt.question, options: prompt.options.map(({ index, label, description }) => ({ index, label, description })) })))}\n\n`
        : "";
      const body =
        dmInstruction + questionContext + (skillText ? `${skillText}\n\n${typed}` : typed);
      return { type: "text", text: `${header}\n${escapeSurfaceMetadataTags(body)}` };
    });
  }

  function canonicalTurnMessages(
    threadId: string,
    source: NativeInputRecord,
    latest: NativeInputRecord,
    messages: readonly StoredMessageV1[],
  ): ResultType<readonly StoredMessageV1[] | null, Error> {
    return Result.gen(function* () {
      const rows: (readonly StoredMessageV1[])[] = [messages];
      let turn = latest;
      let row = messages;
      while (turn.position > source.position && opensNativeTurn(row[0], turn.requestId)) {
        const previous = yield* store.selectCanonicalInput(threadId, { before: turn.position });
        if (!previous || previous.position < source.position) return Result.ok(null);
        turn = previous;
        row = (yield* turnTranscript(previous)).messages;
        rows.push(row);
      }
      return Result.ok(rows.toReversed().flatMap((row) => [...row]));
    });
  }

  /**
   * Rows written before native turn slices, and compaction checkpoints, hold the turn's whole
   * canonical context.
   */
  function fullRowHistory(
    thread: NativeThreadRecord,
    first: NativeInputRecord,
    latest: NativeInputRecord,
    canonical: readonly StoredMessageV1[],
  ): ResultType<SelectedHistory, Error> {
    return Result.gen(function* () {
      const empty = { messages: [] as readonly StoredMessageV1[] };
      const snapshots = new Map<string, readonly StoredMessageV1[]>([
        [latest.requestId, canonical],
      ]);
      const pending: { messages: readonly StoredMessageV1[]; firstRequestId: string }[] = [];
      let turn = latest;
      let selectedTurn = first;
      let selected: SelectedHistory = empty;
      while (true) {
        let messages = snapshots.get(turn.requestId);
        if (!messages) {
          const snapshot = yield* readTranscript(turn.requestId);
          // An expired row cannot show where the cutoff falls, but the retained row holds the rest.
          if (!snapshot) return directHistorySuffix(thread.id, first.position, canonical);
          messages = snapshot.messages;
          snapshots.set(turn.requestId, messages);
        }
        const source = yield* canonicalSource(thread.id, turn);
        if (!source || source.position > turn.position) return Result.ok(empty);
        const reconstructed = yield* canonicalTurnMessages(thread.id, source, turn, messages);
        if (!reconstructed) return Result.ok(empty);
        if (selectedTurn.position <= source.position) {
          selected = { messages: reconstructed, firstRequestId: source.requestId };
          break;
        }
        pending.push({ messages: reconstructed, firstRequestId: selectedTurn.requestId });
        const previous = yield* store.selectCanonicalInput(thread.id, {
          before: selectedTurn.position,
        });
        if (!previous) return Result.ok(empty);
        turn = previous;
        selectedTurn = source;
      }
      for (const boundary of pending.toReversed()) {
        if (
          !isDeepStrictEqual(
            boundary.messages.slice(0, selected.messages.length),
            selected.messages,
          )
        ) {
          const repairedPrefix = projectAssistantTextHistory(selected.messages);
          const onlyAssistantTextRetained =
            !isDeepStrictEqual(repairedPrefix, selected.messages) &&
            isDeepStrictEqual(boundary.messages.slice(0, repairedPrefix.length), repairedPrefix);
          if (thread.kind !== "dm" && !onlyAssistantTextRetained) return Result.ok(empty);
          return directHistorySuffix(thread.id, first.position, canonical);
        }
        selected = {
          messages: boundary.messages.slice(selected.messages.length),
          firstRequestId: boundary.firstRequestId,
        };
      }
      return Result.ok(selected);
    });
  }

  /**
   * Each native transcript row holds one turn, so the context is the turns from the selected start
   * through the latest one. A full-history row ends the walk.
   */
  function selectedHistory(
    input: NativeInputRecord,
    latestRequestId: string,
    sessionAt: number,
  ): ResultType<SelectedHistory, Error> {
    return Result.gen(function* () {
      const empty = { messages: [] as readonly StoredMessageV1[] };
      const latest = yield* store.getInputByRequestId(latestRequestId);
      if (!latest)
        return Result.err(nativeFailure("invalid", "Canonical history has no retained turn"));
      if (input.canonicalHistoryStartRequestId === input.requestId) return Result.ok(empty);
      const thread = yield* store.getThreadRecord(input.threadId);
      const first = input.canonicalHistoryStartRequestId
        ? yield* store.getInputByRequestId(input.canonicalHistoryStartRequestId)
        : yield* selectFirstInput(thread, sessionAt);
      if (!first) return Result.ok(empty);
      const source = yield* canonicalSource(input.threadId, latest);
      if (!source || source.position > latest.position) return Result.ok(empty);
      // The latest turn saw nothing before its own start, so neither does the next one.
      const start = first.position > source.position ? first : source;
      const turns: { requestId: string; messages: readonly StoredMessageV1[] }[] = [];
      let turn: NativeInputRecord | null = latest;
      while (turn && turn.position >= start.position) {
        const snapshot: TurnTranscript = yield* turnTranscript(turn);
        if (snapshot.contextMeta || !opensNativeTurn(snapshot.messages[0], turn.requestId)) {
          const full = yield* fullRowHistory(thread, start, turn, snapshot.messages);
          // A full row that cannot reach `start` leaves no valid prefix for the later turns.
          if (full.messages.length === 0) return Result.ok(empty);
          turns.push({ requestId: full.firstRequestId ?? turn.requestId, ...full });
          break;
        }
        turns.push({ requestId: turn.requestId, messages: snapshot.messages });
        turn =
          turn.position === start.position
            ? null
            : yield* store.selectCanonicalInput(input.threadId, { before: turn.position });
      }
      const earliest = turns.at(-1);
      if (!earliest) return Result.ok(empty);
      return Result.ok({
        messages: turns.toReversed().flatMap((selected) => selected.messages),
        firstRequestId: earliest.requestId,
      });
    });
  }

  function messageHeader(message: StoredMessageV1) {
    const text =
      typeof message.content === "string"
        ? message.content
        : (message.content.find((part) => part.type === "text")?.text ?? "");
    return parseSurfaceMetadataLine(text);
  }

  function includeDeliveredPosts(input: NativeInputRecord, canonical: readonly StoredMessageV1[]) {
    return Result.gen(function* () {
      const thread = yield* store.getThreadRecord(input.threadId);
      if (thread.kind !== "dm") return Result.ok([...canonical]);
      const inputTurnPosition = input.turnId
        ? yield* store.getTurnPosition(input.turnId)
        : undefined;
      const session = yield* store.selectSessionWindow(input.threadId, {
        gapMs: options.getDmContextGapMs?.() ?? DEFAULT_DM_CONTEXT_GAP_MS,
        at: input.createdAt,
        beforePosition: inputTurnPosition,
        includePosts: true,
      });
      const history = canonical.filter((message) => {
        if (message.role !== "assistant" || session.firstAt === null) return true;
        const header = messageHeader(message);
        if (
          header?.meta.platform !== "native" ||
          header.meta.thread_id !== input.threadId ||
          typeof header.meta.message_time !== "string"
        )
          return true;
        return !(Date.parse(header.meta.message_time) < session.firstAt);
      });
      if (session.postedTurns.length === 0) return Result.ok(history);
      const knownIds = new Set(
        history.flatMap((message) => {
          const header = messageHeader(message);
          return header?.meta.thread_id === input.threadId &&
            typeof header.meta.message_id === "string"
            ? [header.meta.message_id]
            : [];
        }),
      );
      const anchors: { index: number; position: number }[] = [];
      const turnPositions = new Map<string, number>();
      for (const [index, message] of history.entries()) {
        if (message.role !== "user") continue;
        const header = messageHeader(message);
        if (header?.meta.platform !== "native" || header.meta.thread_id !== input.threadId)
          continue;
        const source = yield* store.getInputByRequestId(
          `native:${input.threadId}:${header.meta.message_id}`,
        );
        if (!source?.turnId) continue;
        let turnPosition = turnPositions.get(source.turnId);
        if (turnPosition === undefined) {
          turnPosition = yield* store.getTurnPosition(source.turnId);
          turnPositions.set(source.turnId, turnPosition);
        }
        anchors.push({ index, position: turnPosition });
      }
      const hasSummary = history.some((message) => {
        const text =
          typeof message.content === "string"
            ? message.content
            : message.content
                .flatMap((part) => (part.type === "text" ? [part.text] : []))
                .join("\n");
        return text.startsWith("<context-compaction>");
      });
      const insertions = new Map<number, StoredMessageV1[]>();
      for (const turn of session.postedTurns) {
        if (
          hasSummary &&
          turn.position < (anchors[0]?.position ?? inputTurnPosition ?? Number.MAX_SAFE_INTEGER)
        )
          continue;
        for (const posted of turn.messages) {
          if (
            posted.role !== "assistant" ||
            posted.metadata?.inputId ||
            posted.id !== turn.turnId ||
            knownIds.has(posted.id)
          )
            continue;
          const content: Extract<StoredMessageV1, { role: "assistant" }>["content"] = [];
          const author = yield* store.getUser(posted.metadata?.authorId ?? "lilac");
          const text = posted.parts
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("");
          content.push({
            type: "text",
            text: `${formatSurfaceMetadataLine({
              platform: "native",
              thread_id: input.threadId,
              user_id: author.id,
              user_name: author.displayName,
              message_id: posted.id,
              message_time: new Date(posted.metadata?.createdAt ?? session.latestAt).toISOString(),
            })}\n${escapeSurfaceMetadataTags(text)}`,
          });
          for (const part of posted.parts) {
            if (part.type !== "data-resource") continue;
            const upload = yield* store.getUpload(part.data.resourceId);
            if (upload.state !== "ready" || !upload.resourceUri) continue;
            yield* store.authorizeThread(thread.starterId, upload.threadId);
            content.push({
              type: "resource",
              uri: upload.resourceUri,
              filename: upload.filename,
              mediaType: upload.mediaType,
              size: upload.size,
            });
          }
          const index =
            anchors.find((anchor) => anchor.position > turn.position)?.index ?? history.length;
          const messages = insertions.get(index) ?? [];
          messages.push({ role: "assistant", content });
          insertions.set(index, messages);
        }
      }
      const messages = history.flatMap((message, index) => [
        ...(insertions.get(index) ?? []),
        message,
      ]);
      messages.push(...(insertions.get(history.length) ?? []));
      return Result.ok(messages);
    });
  }

  async function inputMessages(
    input: NativeInputRecord,
  ): Promise<ResultType<StoredMessageV1[], Error>> {
    return Result.gen(async function* () {
      const thread = yield* store.getThreadRecord(input.threadId);
      for (const skillId of input.skillIds) {
        if (!options.validateSkill?.(skillId, thread.starterId))
          return Result.err(nativeFailure("invalid", `Skill '${skillId}' is unavailable`));
      }
      const expanded = options.expandReferences
        ? yield* Result.await(
            Promise.resolve(options.expandReferences(thread.starterId, input.text)),
          )
        : input.text;
      const cited = expandAssistantCitations(expanded);
      if (collectCitations(input.text).length && cited.length > CITATION_INPUT_LIMIT)
        return Result.err(
          nativeFailure("invalid", "Quoted input is too long. Shorten the quote or comment."),
        );
      const question = input.questionReply
        ? yield* store.readQuestion(
            input.initiatingUserId,
            input.threadId,
            input.questionReply.messageId,
          )
        : null;
      const commandText =
        input.command?.id === "compact"
          ? "The user requested context compaction. Briefly acknowledge completion; do not resume earlier tasks."
          : cited;
      const parts: UserContent = [yield* inputText(thread, input, question, commandText)];
      for (const attachmentId of input.attachmentIds) {
        const attachment = yield* store.getUpload(attachmentId);
        if (attachment.state !== "ready" || !attachment.resourceUri)
          return Result.err(nativeFailure("conflict", "Attachment is not ready for model input"));
        yield* store.authorizeThread(thread.starterId, attachment.threadId);
        parts.push(attachmentPart(attachment, attachment.resourceUri));
      }
      const message: StoredMessageV1 = { role: "user", content: parts };
      if (input.mode === "steer") return Result.ok([message]);
      const previousRequestId = yield* store.getLatestCanonicalRequestId(input.threadId);
      if (!previousRequestId) {
        yield* store.setInputCanonicalHistoryStart(input.id, input.requestId);
        const posts = yield* includeDeliveredPosts(input, []);
        return Result.ok([...posts, message]);
      }
      const history = yield* selectedHistory(input, previousRequestId, input.createdAt);
      yield* store.setInputCanonicalHistoryStart(
        input.id,
        history.messages.length > 0 ? (history.firstRequestId ?? input.requestId) : input.requestId,
      );
      const messages = yield* includeDeliveredPosts(input, history.messages);
      return Result.ok([...messages, message]);
    });
  }

  function commandMetadata(input: Pick<NativeInputRecord, "command">): ResultType<object, Error> {
    if (!input.command || input.command.id === "compact") return Result.ok({});
    const name = input.command.id.replace(/^custom:/u, "");
    const manager = options.customCommands;
    if (!manager?.get(name))
      return Result.err(nativeFailure("invalid", "Custom command is unavailable"));
    return manager
      .parseText(`/${CUSTOM_COMMAND_TEXT_PREFIX}${name} ${input.command.arguments}`)
      .mapError((error) => nativeFailure("invalid", error.message))
      .andThen((invocation) => {
        if (!invocation)
          return Result.err(nativeFailure("invalid", "Custom command could not be parsed"));
        return Result.ok({
          customCommand: {
            name,
            args: invocation.args,
            prompt: invocation.prompt ?? undefined,
            text: invocation.text,
            source: "text",
          },
        });
      });
  }

  async function publishInput(input: NativeInputRecord): Promise<ResultType<void, Error>> {
    return Result.gen(async function* () {
      const thread = yield* store.getThreadRecord(input.threadId);
      const messages = yield* Result.await(inputMessages(input));
      const custom = yield* commandMetadata(input);
      const requestId = input.mode === "steer" ? input.runId : input.requestId;
      if (!input.turnId || !requestId)
        return Result.err(nativeFailure("invalid", "Native input has no admitted turn"));
      if (input.mode !== "steer" && thread.activeRunId !== requestId)
        yield* store.setActiveRun(input.threadId, input.historyGeneration, requestId);
      const prepared = yield* Result.await(
        prepareStoredMessagesForBus({ blobStore: options.blobStore, messages }),
      );
      const published = await options.bus.publish(
        lilacEventTypes.CmdRequestMessage,
        {
          requestDeliveryId: input.deliveryId,
          queue: input.mode === "steer" ? "steer" : "prompt",
          messages: prepared.messages,
          ...(input.mode !== "steer" && input.modelId ? { modelOverride: input.modelId } : {}),
          raw: {
            ...(input.scheduledWake ? { scheduledWake: input.scheduledWake } : {}),
            native: {
              threadId: input.threadId,
              authorUserId: input.authorId,
              starterUserId: thread.starterId,
              turnId: input.turnId,
              historyGeneration: input.historyGeneration,
              compact: input.command?.id === "compact" || undefined,
              inputId: input.id,
              requestId,
              requestDeliveryId: input.deliveryId,
            },
            authenticatedActor: { platform: "native", userId: thread.starterId },
            authenticatedOrigin: {
              platform: "native",
              userId: thread.starterId,
              messageRef: {
                platform: "native",
                channelId: input.threadId,
                messageId: input.messageId,
              },
            },
            ...(input.mode === "steer" ? { requiresActive: true } : {}),
            ...custom,
          },
        },
        {
          headers: {
            request_id: requestId,
            session_id: nativeSessionId(input.threadId),
            request_client: "native",
          },
        },
      );
      const contractError = published.match({
        ok: () => undefined,
        err: (error) => (EventPublishContractInvalid.is(error) ? error : undefined),
      });
      if (contractError && options.blobStore)
        yield* Result.await(
          deleteRequestBlobHandles(options.blobStore, prepared.inputHandles).then((cleanup) =>
            cleanup.mapError(
              (error) =>
                new AggregateError(
                  [contractError, error],
                  "Native request validation and input handle cleanup failed",
                ),
            ),
          ),
        );
      return published.map(() => undefined);
    });
  }

  function failInput(admitted: NativeInputRecord): ResultType<void, Error> {
    return Result.gen(function* () {
      const input = yield* store.getInput(admitted.id);
      if (input.state === "admitted" && input.deliveryId === admitted.deliveryId)
        yield* store.settleInput(input.id, "failed");
      return Result.ok(undefined);
    });
  }

  function isUploadReady(uploadId: string): boolean {
    return store.getUpload(uploadId).match({
      ok: ({ state }) => state === "ready",
      err: () => false,
    });
  }

  /** Whether this input waits for a file, and none made progress for the whole limit. */
  function isUploadStalled(input: NativeInputRecord): boolean {
    // An input stays "uploading" until its turn comes, also when all of its files are there.
    if (input.attachmentIds.every(isUploadReady)) return false;
    const uploadProgress = options.uploadProgress ?? (() => 0);
    const progress = input.attachmentIds.reduce((sum, id) => sum + uploadProgress(id), 0);
    const now = performance.now();
    const wait = uploadWaits.get(input.id);
    if (wait && progress <= wait.progress) return now - wait.since >= UPLOAD_STALL_LIMIT_MS;
    uploadWaits.set(input.id, { progress, since: now });
    return false;
  }

  function targetExpired(input: NativeInputRecord): ResultType<boolean, Error> {
    const { deliveryState } = options;
    if (!deliveryState || !input.runId) return Result.ok(false);
    return store
      .getInputByRequestId(input.runId)
      .andThen((target) =>
        target
          ? deliveryState(target.deliveryId).map((state) => state === "interactive-expired")
          : Result.ok(false),
      );
  }

  // A schedule has its own deadline. A person's steer belongs only to the expired run.
  function settleUnreadSteer(
    input: NativeInputRecord,
    reason: "target-expired" | "abandoned",
  ): ResultType<NativeInputRecord | null, Error> {
    return Result.gen(function* () {
      if (reason !== "target-expired" || input.scheduledRun) {
        const next = yield* store.requeueMissedSteer(input.id, "any");
        if (next) return Result.ok(next);
      }
      yield* store.settleInput(input.id, "target-ended");
      return Result.ok(null);
    });
  }

  function reconcileAdmission(
    input: NativeInputRecord,
    thread: NativeThreadRecord,
  ): ResultType<NativeInputRecord | null, Error> {
    const { deliveryState } = options;
    if (!deliveryState) return Result.ok(input);
    const missed = input.mode === "steer" && thread.activeRunId !== input.runId;
    if (input.state !== "admitted" && !missed) return Result.ok(input);
    return Result.gen(function* () {
      const state = input.state === "admitted" ? yield* deliveryState(input.deliveryId) : "missing";
      if (state === "owned") return Result.ok(null);
      if (state === "missing" && !missed) return Result.ok(input);
      if (state === "missing" || state === "abandoned" || state === "target-expired") {
        if (input.mode !== "steer") return completeInput(input, "failed").map(() => null);
        const expired = state === "target-expired" || (yield* targetExpired(input));
        if (input.state !== "admitted" && !expired) return Result.ok(input);
        return settleUnreadSteer(input, expired ? "target-expired" : "abandoned");
      }
      return completeInput(input, state === "interactive-expired" ? "failed" : state).map(
        () => null,
      );
    });
  }

  /** Yields the input that is ready for its publication, or null when it ended or still waits. */
  function prepareDelivery(
    listed: NativeInputRecord,
    thread: NativeThreadRecord,
    holdsBack: boolean,
  ): ResultType<NativeInputRecord | null, Error> {
    return Result.gen(function* () {
      const input = yield* store.getInput(listed.id);
      if (input.completedAt !== undefined) return Result.ok(null);
      let candidate = yield* reconcileAdmission(input, thread);
      if (!candidate) return Result.ok(null);
      if (candidate.state === "uploading" && isUploadStalled(candidate)) {
        yield* store.failInputUploads(candidate.id);
        return Result.ok(null);
      }
      if (holdsBack) return Result.ok(null);
      if (candidate.scheduledRun && candidate.mode === "prompt" && thread.activeRunId) {
        yield* store.joinScheduledRun(candidate.id);
        candidate = yield* store.getInput(candidate.id);
      }
      if (
        candidate.mode !== "steer" &&
        thread.activeRunId &&
        thread.activeRunId !== candidate.requestId
      )
        return Result.ok(null);
      const prepared = yield* store.prepareInput(candidate.id);
      return prepared ? store.settleInput(prepared.id, "admitted") : Result.ok(null);
    });
  }

  /** Yields the error of a publication that a later pass repeats. */
  async function publishAdmitted(
    admitted: NativeInputRecord,
  ): Promise<ResultType<Error | null, Error>> {
    const published = await publishInput(admitted);
    return published.match<ResultType<Error | null, Error>>({
      ok: () => Result.ok(null),
      err: (error) => {
        // Stop can end the delivery while its publisher waits for the claim.
        if (EventPublishTransportFailed.is(error) && error.pending) {
          const end = storedEnd(admitted.deliveryId);
          if (end.isErr()) return Result.err(end.error);
          if (end.value) return completeInput(admitted, end.value).map(() => null);
        }
        options.metrics?.handoffFailure("admission", admitted.threadId, admitted.requestId);
        if (!isPermanentPublishFailure(error)) return Result.ok(error);
        options.warn?.("Native input failed before it reached the runner", error);
        return failInput(admitted).map(() => null);
      },
    });
  }

  async function publishPending(threadId: string): Promise<ResultType<void, Error>> {
    if (cancelingThreads.has(threadId)) return Result.ok(undefined);
    return Result.gen(async function* () {
      const pending = yield* store.listPendingInputs(threadId);
      yield* store.releaseEndedRuns(threadId);
      options.metrics?.queue(
        threadId,
        pending.filter((input) => input.state === "uploading").length,
        pending.filter((input) => input.state === "queued").length,
        pending.filter((input) => input.state === "admitted").length,
      );
      let unpublished: Error | null = null;
      for (const listed of pending) {
        const thread = yield* store.getThreadRecord(threadId);
        if (thread.mutationPending || thread.deleted) break;
        // Later inputs wait for a failed publication, but one that ended must settle before Core
        // deletes its record.
        const moved: ResultType<Error | null, Error> = await prepareDelivery(
          listed,
          thread,
          unpublished !== null,
        ).andThenAsync(async (admitted) =>
          admitted ? publishAdmitted(admitted) : Result.ok(null),
        );
        moved.match({
          ok: (failure) => {
            unpublished ??= failure;
          },
          err: (error) => options.warn?.("Native input could not be moved on", error),
        });
      }
      return unpublished ? Result.err(unpublished) : Result.ok(undefined);
    });
  }

  async function kick(threadId?: string): Promise<ResultType<void, Error>> {
    if (!accepting) return Result.ok(undefined);
    if (!threadId) {
      return Result.gen(async function* () {
        yield* store.releaseEndedRuns();
        const pending = yield* store.listPendingInputs();
        const waiting = new Set(pending.map((input) => input.id));
        for (const id of uploadWaits.keys()) if (!waiting.has(id)) uploadWaits.delete(id);
        for (const id of new Set(pending.map((input) => input.threadId))) {
          await admitNext(id);
        }
        return Result.ok(undefined);
      });
    }
    const running = publications.get(threadId);
    if (running) {
      const followUp = followUps.get(threadId) ?? kickAfter(threadId, running);
      followUps.set(threadId, followUp);
      return followUp;
    }
    const operation = publishPending(threadId);
    publications.set(threadId, operation);
    const result = await operation;
    publications.delete(threadId);
    return result;
  }

  /**
   * All that wait for the running pass share the one after it, because each pass reads every input.
   * A failure ends the wait: a pass changes the store, which asks for the next one.
   */
  async function kickAfter(
    threadId: string,
    running: Promise<ResultType<void, Error>>,
  ): Promise<ResultType<void, Error>> {
    const result = await running;
    followUps.delete(threadId);
    return result.andThenAsync(() => kick(threadId));
  }

  /** The run that ended must not fail because the next message could not be published. */
  async function admitNext(threadId: string): Promise<void> {
    const admitted = await kick(threadId);
    admitted.match({
      ok: () => undefined,
      err: (error) => options.warn?.("Native input admission deferred", error),
    });
  }

  /** The end that the request store has for this delivery. */
  function storedEnd(
    deliveryId: string,
  ): ResultType<"completed" | "failed" | "cancelled" | null, Error> {
    const read = options.deliveryState?.(deliveryId) ?? Result.ok("missing" as const);
    return read
      .map((state) => {
        if (state === "interactive-expired") return "failed" as const;
        return state === "completed" || state === "failed" || state === "cancelled" ? state : null;
      })
      .tryRecover((error) =>
        RequestDeliveryCodecFailure.is(error) ? Result.ok(null) : Result.err(error),
      );
  }

  /** The request store decides how an input ends. `fallback` is for a request that has no end there. */
  function completeInput(
    input: NativeInputRecord,
    fallback: "completed" | "failed" | "cancelled",
    deliveryId = input.deliveryId,
  ): ResultType<void, Error> {
    return Result.gen(function* () {
      const outcome = (yield* storedEnd(deliveryId)) ?? fallback;
      const requestId = input.mode === "steer" ? input.runId : input.requestId;
      // A completed run counts without its transcript, which a short retention age can delete first.
      const transcript =
        requestId && outcome !== "completed" ? yield* readTranscript(requestId) : null;
      return store.endInput({
        inputId: input.id,
        deliveryId,
        outcome,
        hasTranscript: !!transcript,
      });
    });
  }

  async function settled(
    request: NativeRunnerRequest,
    outcome: "completed" | "failed" | "cancelled",
  ): Promise<ResultType<void, Error>> {
    return Result.gen(async function* () {
      const native = parseNativeRequestEnvelope(request);
      if (!native)
        return Result.err(nativeFailure("invalid", "Settled native request metadata is invalid"));
      const input = yield* store.getInput(native.inputId);
      yield* completeInput(input, outcome, native.requestDeliveryId);
      activeCompactions.delete(input.requestId);
      await admitNext(native.threadId);
      return Result.ok(undefined);
    });
  }

  async function rejected(deliveryId: string): Promise<ResultType<void, Error>> {
    return Result.gen(async function* () {
      const input = yield* store.getInputByDeliveryId(deliveryId);
      if (!input || input.state === "target-ended") return Result.ok(undefined);
      const expired =
        input.state === "admitted" &&
        input.mode === "steer" &&
        options.deliveryState &&
        (yield* options.deliveryState(deliveryId)) === "target-expired";
      if (expired) yield* settleUnreadSteer(input, "target-expired");
      else yield* completeInput(input, "cancelled");
      activeCompactions.delete(input.requestId);
      // The stop admits the next message itself. Until then the agent runs, so nothing may hold the stop up.
      if (!cancelingThreads.has(input.threadId)) await admitNext(input.threadId);
      return Result.ok(undefined);
    });
  }

  /** Gives an input the end that its request has already, because a stop comes too late for it. */
  function settleEndedInputs(threadId: string): ResultType<void, Error> {
    return Result.gen(function* () {
      for (const input of yield* store.listPendingInputs(threadId)) {
        if (input.state !== "admitted") continue;
        const end = yield* storedEnd(input.deliveryId);
        if (end) yield* completeInput(input, end);
      }
      return Result.ok(undefined);
    });
  }

  async function cancel(
    actorId: string,
    threadId: string,
    runId?: string,
  ): Promise<ResultType<void, Error>> {
    return Result.gen(async function* () {
      const runner = options.runner();
      if (!runner) return Result.err(nativeFailure("conflict", "Native runner is unavailable"));
      settleEndedInputs(threadId).match({
        ok: () => undefined,
        err: (error) => options.warn?.("Native input could not be moved on", error),
      });
      const stopped = (yield* store.cancelRun(actorId, threadId, runId)).map((input) => ({
        requestId: input.mode === "steer" && input.runId ? input.runId : input.requestId,
        requestDeliveryId: input.deliveryId,
      }));
      options.jobs?.holdWakes(nativeSessionId(threadId));
      cancelingThreads.set(threadId, (cancelingThreads.get(threadId) ?? 0) + 1);
      const canceled = await runner.cancelNativeSession(nativeSessionId(threadId), stopped);
      const remaining = (cancelingThreads.get(threadId) ?? 1) - 1;
      if (remaining) cancelingThreads.set(threadId, remaining);
      else cancelingThreads.delete(threadId);
      yield* canceled;
      await admitNext(threadId);
      return Result.ok(undefined);
    });
  }

  function reconcileCanonical(threadId: string): ResultType<void, Error> {
    return Result.gen(function* () {
      const requestIds = yield* store.listCanonicalRequestIds(threadId);
      yield* (
        options.transcriptStore.reconcileNativeTranscriptReferences?.({
          sessionId: nativeSessionId(threadId),
          requestIds,
        }) ?? Result.ok(undefined)
      );
      return Result.ok(undefined);
    });
  }

  async function stopDiscardedJobs(threadId: string): Promise<ResultType<void, Error>> {
    const requestIds = store.listDiscardedRequestIds(threadId);
    if (requestIds.isErr()) return Result.err(requestIds.error);
    const discarded = await options.jobs?.discardRequestJobs(
      nativeSessionId(threadId),
      requestIds.value,
      "thread_rewound",
    );
    return discarded ?? Result.ok(undefined);
  }

  async function stopJobsOfDeleted(threadId: string): Promise<ResultType<void, Error>> {
    const stopped = await options.jobs?.stopSession(nativeSessionId(threadId), "thread_deleted");
    return stopped ?? Result.ok(undefined);
  }

  async function finishRewind(
    threadId: string,
    historyGeneration: number,
    text: string,
  ): Promise<ResultType<{ text: string; historyGeneration: number }, Error>> {
    return Result.gen(async function* () {
      const runner = options.runner();
      if (!runner) return Result.err(nativeFailure("conflict", "Native runner is unavailable"));
      yield* Result.await(runner.cancelNativeSession(nativeSessionId(threadId)));
      yield* Result.await(stopDiscardedJobs(threadId));
      yield* reconcileCanonical(threadId);
      yield* store.finishMutation(threadId, historyGeneration);
      return Result.ok({ text, historyGeneration });
    });
  }

  function holdMutation(threadId: string): DisposableStack {
    mutatingThreads.add(threadId);
    const held = new DisposableStack();
    held.defer(() => mutatingThreads.delete(threadId));
    return held;
  }

  async function rewind(
    actorId: string,
    request: {
      threadId: string;
      commandId: string;
      turnId: string;
      historyGeneration: number;
      revision: number;
    },
  ): Promise<ResultType<{ text: string; historyGeneration: number }, Error>> {
    return Result.gen(async function* () {
      const rewound = yield* store.beginRewind(
        actorId,
        request,
        cancelingThreads.has(request.threadId),
      );
      if (rewound.historyGeneration === undefined || rewound.text === undefined)
        return Result.err(nativeFailure("invalid", "Rewind receipt is incomplete"));
      const thread = yield* store.getThreadRecord(request.threadId);
      if (!thread.mutationPending || thread.historyGeneration !== rewound.historyGeneration)
        return Result.ok({ text: rewound.text, historyGeneration: rewound.historyGeneration });
      const key = `${request.threadId}:${rewound.historyGeneration}`;
      const pending = rewinds.get(key);
      if (pending) return await pending;
      const operation = finishRewind(request.threadId, rewound.historyGeneration, rewound.text);
      using mutation = holdMutation(request.threadId);
      mutation.defer(() => rewinds.delete(key));
      rewinds.set(key, operation);
      return await operation;
    });
  }

  async function deleteThread(
    actorId: string,
    request: { threadId: string; commandId: string; historyGeneration?: number },
  ): Promise<ResultType<void, Error>> {
    return Result.gen(async function* () {
      const deleted = yield* store.deleteThread(actorId, request);
      using _mutation = holdMutation(request.threadId);
      const runner = options.runner();
      if (!runner) return Result.err(nativeFailure("conflict", "Native runner is unavailable"));
      yield* Result.await(runner.cancelNativeSession(nativeSessionId(request.threadId)));
      yield* Result.await(stopJobsOfDeleted(request.threadId));
      if (deleted.historyGeneration === undefined)
        return Result.err(nativeFailure("invalid", "Deletion receipt is incomplete"));
      yield* reconcileCanonical(request.threadId);
      yield* store.finishMutation(request.threadId, deleted.historyGeneration);
      return Result.ok(undefined);
    });
  }

  async function recoverMutation(
    { id, deleted, historyGeneration }: NativeThreadRecord,
    runner: NativeRunnerControl,
  ): Promise<ResultType<void, Error>> {
    return Result.gen(async function* () {
      yield* Result.await(runner.cancelNativeSession(nativeSessionId(id)));
      yield* Result.await(deleted ? stopJobsOfDeleted(id) : stopDiscardedJobs(id));
      yield* reconcileCanonical(id);
      yield* store.finishMutation(id, historyGeneration);
      return Result.ok(undefined);
    });
  }

  /**
   * Finishes the rewinds and deletions that failed halfway. Until then their threads refuse every
   * message. One that fails again waits for the next pass.
   */
  async function recoverMutations(): Promise<ResultType<void, Error>> {
    return Result.gen(async function* () {
      const pending = (yield* store.listPendingMutations()).filter(
        ({ id }) => !mutatingThreads.has(id),
      );
      if (!pending.length) return Result.ok(undefined);
      const runner = options.runner();
      if (!runner) return Result.err(nativeFailure("conflict", "Native runner is unavailable"));
      for (const thread of pending)
        store.skipUnreadable(thread.id, await recoverMutation(thread, runner)).match({
          ok: () => undefined,
          err: (error) => options.warn?.("Native rewind or deletion is not finished", error),
        });
      return Result.ok(undefined);
    });
  }

  async function drainPublications(): Promise<ResultType<void, Error>> {
    accepting = false;
    return Result.all(await Promise.all(publications.values())).map(() => undefined);
  }

  function canonicalContext(actorId: string, threadId: string) {
    return Result.gen(function* () {
      const thread = yield* store.authorizeThread(actorId, threadId);
      const evaluatedAt = options.now?.() ?? Date.now();
      const latestId = yield* store.getLatestCanonicalRequestId(threadId);
      const empty = {
        historyGeneration: thread.historyGeneration,
        evaluatedAt,
        firstTurnPosition: null,
        hasSummary: false,
        active: !!thread.activeRunId,
      };
      if (!latestId) return Result.ok(empty);
      const latest = yield* store.getInputByRequestId(latestId);
      if (!latest) return Result.ok(empty);
      const active = thread.activeRunId
        ? yield* store.getInputByRequestId(thread.activeRunId)
        : null;
      const selector = active ?? {
        ...latest,
        requestId: "preview",
        canonicalHistoryStartRequestId: undefined,
      };
      const history = yield* selectedHistory(selector, latestId, active?.createdAt ?? evaluatedAt);
      if (active?.turnId && active.canonicalHistoryStartRequestId === active.requestId)
        return Result.ok({
          ...empty,
          firstTurnPosition: yield* store.getTurnPosition(active.turnId),
        });
      if (!history.firstRequestId) return Result.ok(empty);
      const first = yield* store.getInputByRequestId(history.firstRequestId);
      if (!first?.turnId) return Result.ok(empty);
      const firstTurnPosition = yield* store.getTurnPosition(first.turnId);
      const currentMessages = active ? activeCompactions.get(active.requestId) : undefined;
      const texts = (currentMessages ?? history.messages).flatMap((message) => {
        if (message.role !== "user") return [];
        if (typeof message.content === "string") return [message.content];
        return message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
      });
      const hasSummary = texts.some((text) => text.startsWith("<context-compaction>"));
      const directHeader = hasSummary
        ? texts
            .map(parseSurfaceMetadataLine)
            .find(
              (header) => header?.meta.platform === "native" && header.meta.thread_id === threadId,
            )
        : undefined;
      const directInput = directHeader?.meta.message_id
        ? yield* store.getInputByRequestId(`native:${threadId}:${directHeader.meta.message_id}`)
        : null;
      const summarizedBeforePosition = directInput?.turnId
        ? yield* store.getTurnPosition(directInput.turnId)
        : undefined;
      return Result.ok({
        ...empty,
        firstTurnPosition,
        hasSummary,
        summarizedBeforePosition,
        expiresAt: active ? undefined : contextExpiry(first, evaluatedAt),
      });
    });
  }

  function context(actorId: string, threadId: string) {
    return Result.gen(function* () {
      const result = yield* canonicalContext(actorId, threadId);
      const thread = yield* store.authorizeThread(actorId, threadId);
      if (thread.kind !== "dm") return Result.ok(result);
      const active = thread.activeRunId
        ? yield* store.getInputByRequestId(thread.activeRunId)
        : null;
      const activeTurnPosition = active?.turnId
        ? yield* store.getTurnPosition(active.turnId)
        : undefined;
      const gapMs = options.getDmContextGapMs?.() ?? DEFAULT_DM_CONTEXT_GAP_MS;
      const session = yield* store.selectSessionWindow(threadId, {
        gapMs,
        at: active?.createdAt ?? result.evaluatedAt,
        beforePosition: activeTurnPosition === undefined ? undefined : activeTurnPosition + 1,
      });
      return Result.ok({
        ...result,
        firstTurnPosition: session.firstPosition,
        expiresAt:
          active || session.firstPosition === null ? undefined : session.latestAt + gapMs + 1,
      });
    });
  }

  function contextExpiry(first: NativeInputRecord, evaluatedAt: number): number | undefined {
    const maxAgeMs = options.getOldMessageSelectionMaxAgeMs?.();
    if (maxAgeMs === undefined) return undefined;
    return Math.max(evaluatedAt + 1, first.createdAt + maxAgeMs + 1);
  }

  function validateCommand(input: Pick<NativeInputRecord, "command">): ResultType<void, Error> {
    return commandMetadata(input).map(() => undefined);
  }

  return {
    context,
    validateCommand,
    drainPublications,
    kick,
    storedEnd,
    cancel,
    rewind,
    deleteThread,
    recoverMutations,
    runnerLifecycle: {
      validate,
      settled,
      rejected,
      compacted(requestId: string, messages: readonly ModelMessage[]) {
        activeCompactions.set(requestId, messages);
      },
      waiting(request: Pick<NativeRunnerRequest, "requestId" | "raw">, waiting: boolean) {
        const native = parseNativeRequestEnvelope(request);
        if (native) store.setRunWaiting(native.threadId, request.requestId, waiting);
      },
    } satisfies NativeRunnerLifecycle,
  };
}

export type NativeExecution = ReturnType<typeof createNativeExecution>;
