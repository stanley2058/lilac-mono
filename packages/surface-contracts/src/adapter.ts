import type { AdapterPlatform } from "@stanley2058/lilac-event-bus";
import { TaggedError, type Result as ResultType } from "better-result";

import type { AnswerMessages } from "./answer-messages";
import type {
  ContentOpts,
  LimitOpts,
  MsgRef,
  RegisteredSurfacePlatform,
  SendOpts,
  SessionRef,
  SurfaceAttachment,
  SurfaceMessage,
  SurfaceReactionDetail,
  SurfaceSelf,
  SurfaceSession,
  SurfaceSessionParticipantsResult,
} from "./types";
import type { AdapterEvent } from "./events";

export type SurfaceToolSendResult =
  | { readonly status: "queued" }
  | { readonly status: "sent"; readonly ref: MsgRef };

export type SurfaceOperation =
  | "resolve-session-alias"
  | "list-sessions"
  | "list-session-participants"
  | "start-output"
  | "push-output"
  | "finish-output"
  | "abort-output"
  | "start-typing"
  | "stop-typing"
  | "send-message"
  | "read-message"
  | "list-messages"
  | "edit-message"
  | "delete-message"
  | "get-reply-context"
  | "plan-reply-chain"
  | "plan-merge-block"
  | "add-reaction"
  | "remove-reaction"
  | "list-reactions"
  | "list-reaction-details";

export class SurfaceOperationUnsupported extends TaggedError("SurfaceOperationUnsupported")<{
  readonly platform: RegisteredSurfacePlatform;
  readonly operation: SurfaceOperation;
  readonly message: string;
}> {}

export class SurfacePlatformMismatch extends TaggedError("SurfacePlatformMismatch")<{
  readonly operation: SurfaceOperation;
  readonly refRole: string;
  readonly expectedPlatform: RegisteredSurfacePlatform;
  readonly receivedPlatform: AdapterPlatform;
  readonly message: string;
}> {}

export class SurfaceSessionMismatch extends TaggedError("SurfaceSessionMismatch")<{
  readonly operation: SurfaceOperation;
  readonly refRole: string;
  readonly message: string;
}> {}

export class SurfaceInvalidInput extends TaggedError("SurfaceInvalidInput")<{
  readonly platform: RegisteredSurfacePlatform;
  readonly operation: SurfaceOperation;
  readonly field: string;
  readonly message: string;
}> {}

export class SurfaceOperationPartiallyCompleted extends TaggedError(
  "SurfaceOperationPartiallyCompleted",
)<{
  readonly platform: RegisteredSurfacePlatform;
  readonly operation: SurfaceOperation;
  readonly created: MsgRef;
  readonly message: string;
}> {}

export class SurfaceMessageNotFound extends TaggedError("SurfaceMessageNotFound")<{
  readonly platform: RegisteredSurfacePlatform;
  readonly operation: SurfaceOperation;
  readonly message: string;
}> {}

export class SurfacePermissionDenied extends TaggedError("SurfacePermissionDenied")<{
  readonly platform: RegisteredSurfacePlatform;
  readonly operation: SurfaceOperation;
  readonly message: string;
}> {}

export class SurfaceRateLimited extends TaggedError("SurfaceRateLimited")<{
  readonly platform: RegisteredSurfacePlatform;
  readonly operation: SurfaceOperation;
  readonly retryAfterMs?: number;
  readonly message: string;
}> {}

export class SurfaceUnavailable extends TaggedError("SurfaceUnavailable")<{
  readonly platform: RegisteredSurfacePlatform;
  readonly operation: SurfaceOperation;
  readonly message: string;
}> {}

export type SurfaceOperationError =
  | SurfaceOperationUnsupported
  | SurfacePlatformMismatch
  | SurfaceSessionMismatch
  | SurfaceInvalidInput
  | SurfaceOperationPartiallyCompleted
  | SurfaceMessageNotFound
  | SurfacePermissionDenied
  | SurfaceRateLimited
  | SurfaceUnavailable;

export type SurfaceOperationResult<T> = ResultType<T, SurfaceOperationError>;

/** How long to wait before another attempt, or null when it would fail in the same way. */
export function surfaceRetryAfterMs(error: SurfaceOperationError): number | null {
  if (error._tag === "SurfaceRateLimited") return error.retryAfterMs ?? 0;
  return error._tag === "SurfaceUnavailable" ? 0 : null;
}

export type SurfaceSendPreparationInput = {
  readonly text?: string;
  readonly attachmentCount: number;
  readonly actionCount: number;
};

export type SurfaceToolStatusUpdate = {
  toolCallId: string;
  display: string;
  status: "start" | "update" | "end";
  ok?: boolean;
  error?: string;
};

export type SurfaceReasoningStatusUpdate = {
  startedAtMs: number;
  detailText?: string;
};

export type SurfaceTextPhase = "commentary" | "final_answer";

export type SurfaceOutputPart =
  | { type: "text.delta"; delta: string; phase?: SurfaceTextPhase }
  | {
      type: "text.set";
      text: string;
      phase?: SurfaceTextPhase;
      finalSegments?: readonly string[];
    }
  | { type: "reasoning.status"; update: SurfaceReasoningStatusUpdate }
  | { type: "meta.stats"; line: string }
  | { type: "tool.status"; update: SurfaceToolStatusUpdate }
  | { type: "attachment.add"; attachment: SurfaceAttachment };

export type SurfaceOutputResult = {
  created: MsgRef[];
  last: MsgRef;
};

export type SurfaceOutputPartDisposition = "visible" | "terminal" | "ignored";

export type SurfaceReplyChainPlanOptions = {
  maxDepth?: number;
};

export type SurfaceMergeBlockPlanOptions = {
  lookbackLimit?: number;
};

export interface SurfaceOutputStream {
  /** Whether `finish` posts the whole answer in messages of its own, so that nothing shown before it stays. */
  readonly postsWholeText?: boolean;
  push(part: SurfaceOutputPart): Promise<SurfaceOperationResult<SurfaceOutputPartDisposition>>;
  finish(): Promise<SurfaceOperationResult<SurfaceOutputResult>>;
  abort(reason?: string): Promise<SurfaceOperationResult<void>>;
}

export type StartOutputOpts = {
  replyTo?: MsgRef;
  /** Existing output message to edit when reconnecting a recovered stream. */
  resumeAt?: MsgRef;
  /** The messages of the whole answer. The output goes on with those it finds there. */
  messages?: AnswerMessages;
  /** Set when `messages` can miss one that an earlier output has posted, so that the surface has to be asked. */
  mayBePosted?: boolean;
  /** What an earlier run has posted without a record of its messages. This output takes the place of that answer. */
  repeatedText?: string;
  /** Set when nothing tells any more which files the answer has, so that those on the surface stay. */
  mayLackFiles?: boolean;
  /** Whether a message on the surface is known to belong to another request. */
  isOfOtherRequest?: (msgRef: MsgRef) => boolean;
  /** An unlinked message can need positive proof that this request owns it. */
  messageOwnership?: (msgRef: MsgRef) => "own" | "other" | "unknown" | "unread";
  /** Checks the current repair window, including after a retry or a suspension. */
  mayStillWrite?: () => boolean;
  /** Counts how often the answer has moved to another message to reply to. */
  lane?: number;
  /** Shows nothing before the end that would go again at once. */
  withoutPreview?: boolean;
  /** Disables mentions and the reply ping. */
  silent?: boolean;
  sessionMode?: "mention" | "active";
  requestId?: string;
  requestStartedAtMs?: number;
  onMessageCreated?: (msgRef: MsgRef) => void;
};

export type AdapterSubscription = {
  stop(): Promise<void>;
};

export type TypingIndicatorSubscription = {
  stop(): Promise<SurfaceOperationResult<void>>;
};

export type AdapterEventHandler = (evt: AdapterEvent) => Promise<void> | void;

export interface SurfaceAdapterEventSource {
  subscribe(handler: AdapterEventHandler): Promise<AdapterSubscription>;
}

export type StartTypingOpts = {
  /** Called after the surface confirms the first typing indicator request. */
  onStarted?: () => void;
};

/** For as long as this, a surface surely returns the message that it has posted for a card key before. */
const CARD_KEY_LIFETIME_MS = 5 * 60_000;

/**
 * From then on nobody may send the card again before they have looked for it, because it could come twice. A clock that
 * has been set back does not tell how long ago it was.
 */
export function isCardKeyForgotten(since: number, now: number): boolean {
  return now < since || now - since > CARD_KEY_LIFETIME_MS;
}

/** A message that this account has posted. */
export type PostedCard = {
  readonly messageId: string;
  readonly text: string;
  readonly actionIds: readonly string[];
  /** Whether its date fits `postedAfter`. The clocks of Core and of the surface can differ by more than is allowed for. */
  readonly isDated: boolean;
};

export type FindCardOptions = {
  /** By the clock of Core. Tells where to look, and decides nothing. */
  readonly postedAfter: number;
  /** What has asked for the card. Its message is older by the clock of the surface, so it also tells where to look. */
  readonly requestId?: string;
  readonly isCard: (card: PostedCard) => boolean;
};

export interface SurfaceAdapter {
  connect(): Promise<void>;
  /** The caller waits for no longer than `deadlineMs`. */
  disconnect(options?: { readonly deadlineMs: number }): Promise<void>;
  getSelf(): Promise<SurfaceSelf>;

  resolveSessionAlias?(alias: string): Promise<SurfaceOperationResult<SessionRef>>;

  listSessions(opts?: {
    limit?: number;
    archived?: boolean;
  }): Promise<SurfaceOperationResult<SurfaceSession[]>>;
  listSessionParticipants(
    sessionRef: SessionRef,
    opts?: { limit?: number },
  ): Promise<SurfaceOperationResult<SurfaceSessionParticipantsResult>>;

  startOutput(
    sessionRef: SessionRef,
    opts?: StartOutputOpts,
  ): Promise<SurfaceOperationResult<SurfaceOutputStream>>;
  startTyping(
    sessionRef: SessionRef,
    opts?: StartTypingOpts,
  ): Promise<SurfaceOperationResult<TypingIndicatorSubscription>>;

  prepareSendMsg(
    sessionRef: SessionRef,
    input: SurfaceSendPreparationInput,
    opts?: SendOpts,
  ): Promise<SurfaceOperationResult<void>>;
  sendToolMsg?(
    sessionRef: SessionRef,
    content: ContentOpts,
    opts?: SendOpts,
  ): Promise<SurfaceOperationResult<SurfaceToolSendResult>>;

  sendMsg(
    sessionRef: SessionRef,
    content: ContentOpts,
    opts?: SendOpts,
  ): Promise<SurfaceOperationResult<MsgRef>>;
  readMsg(msgRef: MsgRef): Promise<SurfaceOperationResult<SurfaceMessage | null>>;
  listMsg(
    sessionRef: SessionRef,
    opts?: LimitOpts,
  ): Promise<SurfaceOperationResult<SurfaceMessage[]>>;
  /** Looks for a card that nobody has heard back about, after the surface has forgotten its `cardKey`. */
  findCard?(
    sessionRef: SessionRef,
    options: FindCardOptions,
  ): Promise<SurfaceOperationResult<MsgRef | null>>;
  editMsg(msgRef: MsgRef, content: ContentOpts): Promise<SurfaceOperationResult<void>>;
  deleteMsg(msgRef: MsgRef, mayStillWrite?: () => boolean): Promise<SurfaceOperationResult<void>>;
  getReplyContext(
    msgRef: MsgRef,
    opts?: LimitOpts,
  ): Promise<SurfaceOperationResult<SurfaceMessage[]>>;
  planReplyChain(
    msgRef: MsgRef,
    opts?: SurfaceReplyChainPlanOptions,
  ): Promise<SurfaceOperationResult<readonly MsgRef[]>>;
  planMergeBlockEndingAt(
    msgRef: MsgRef,
    opts?: SurfaceMergeBlockPlanOptions,
  ): Promise<SurfaceOperationResult<readonly MsgRef[]>>;

  addReaction(msgRef: MsgRef, reaction: string): Promise<SurfaceOperationResult<void>>;
  removeReaction(msgRef: MsgRef, reaction: string): Promise<SurfaceOperationResult<void>>;
  listReactions(msgRef: MsgRef): Promise<SurfaceOperationResult<string[]>>;
  listReactionDetails(msgRef: MsgRef): Promise<SurfaceOperationResult<SurfaceReactionDetail[]>>;
}

export type SurfaceBurstCacheInput = {
  /** Prefer passing msgRef for targeted invalidation. */
  msgRef?: MsgRef;
  /** Used when msgRef is unknown (e.g. listing a session). */
  sessionRef?: SessionRef;
  reason: "surface_tool" | "other";
};

/** Invalidates in-memory provider caches for a "latest view" read. */
export interface SurfaceCacheBurstProvider {
  burstCache(input: SurfaceBurstCacheInput): Promise<void>;
}

export interface SurfaceRequestReadScopeProvider {
  withRequestReadScope<T>(run: () => Promise<T>): Promise<T>;
}

/** For a thread, the parent is the channel it was opened in. */
export type SurfaceChannelScope = {
  readonly guildId: string | null;
  readonly parentChannelId: string | null;
  readonly name?: string;
};

export interface SurfaceChannelScopeResolver {
  fetchChannelScope(channelId: string): Promise<SurfaceChannelScope | null>;
}

export function hasCacheBurstProvider(
  adapter: SurfaceAdapter,
): adapter is SurfaceAdapter & SurfaceCacheBurstProvider {
  return "burstCache" in adapter && typeof adapter.burstCache === "function";
}

export function hasRequestReadScopeProvider(
  adapter: SurfaceAdapter,
): adapter is SurfaceAdapter & SurfaceRequestReadScopeProvider {
  return "withRequestReadScope" in adapter && typeof adapter.withRequestReadScope === "function";
}

export function withSurfaceRequestReadScope<T>(
  adapter: SurfaceAdapter,
  run: () => Promise<T>,
): Promise<T> {
  return hasRequestReadScopeProvider(adapter) ? adapter.withRequestReadScope(run) : run();
}

export function hasSurfaceChannelScopeResolver(
  adapter: SurfaceAdapter,
): adapter is SurfaceAdapter & SurfaceChannelScopeResolver {
  return "fetchChannelScope" in adapter && typeof adapter.fetchChannelScope === "function";
}
