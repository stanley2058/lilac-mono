import { QuestionContinuation } from "@stanley2058/lilac-request-delivery/question-continuation";
import type { NativeOutputFrontier } from "@stanley2058/lilac-event-bus";
import type { McpImageCheckpointReference } from "@stanley2058/lilac-utils/mcp-image-checkpoint";
import { McpImageCheckpointRegistry } from "@stanley2058/lilac-request-delivery/image-checkpoint";
import { type ModelMessage, type ToolSet } from "ai";
import type { DurableResolvedModelRequest, ModelReasoningEffort } from "@stanley2058/lilac-utils";
import {
  type AdapterPlatform,
  type RequestQueueMode,
  type RequestRunPolicy,
  type StoredMessageV1,
} from "@stanley2058/lilac-event-bus";
import {
  AiSdkPiAgent,
  type AgentInputQueueId,
  type HistoryProviderState,
} from "@stanley2058/lilac-agent";
import type { RunCorePrimaryLineage } from "@stanley2058/lilac-event-bus/run-primary-lineage";
import type { WorkflowLiveParentBridge } from "@stanley2058/lilac-workflow/workflow-live-parent-bridge";
import { type RequestMessageCacheOwner } from "../../../tool-server/request-message-cache";
import { isHeartbeatSessionId } from "@stanley2058/lilac-surface-contracts/heartbeat-session";
import { type StoredMessageIdentityProjectionV1 } from "@stanley2058/lilac-transcript/stored-message-materialization";
import type {
  AcceptedRequestDelivery,
  CoreAcceptedRequestWork,
  RequestDeliveryTerminalOutcome,
} from "@stanley2058/lilac-request-delivery";
import {
  type AgentRunCheckpointV1,
  type AgentRunJournalHandle,
  type FinishedReply,
  type RunResponse,
} from "@stanley2058/lilac-request-delivery/agent-run-journal";
import { LineageToolAuthority } from "./lineage-tool-authority";
import { hasWakeDeadline, isScheduledControl } from "./scheduled-wake";
import {
  controlsDispatchOf,
  parseBufferedForActiveRequestIdFromRaw,
  parseDiscordInputRefFromRaw,
  parseRequestControlFromRaw,
  isRequestOfMessage,
  type RequestControl,
  type AgentRunProfile,
  type AgentRunnerRaw,
} from "./raw";
import { type SessionSafetyMode } from "@stanley2058/lilac-surface-contracts/session-policy";
import type {
  AuthenticatedSurfaceOrigin,
  MsgRef,
} from "@stanley2058/lilac-surface-contracts/types";
import type {
  NativeOutputPublisher,
  NativeOutputPublication,
} from "@stanley2058/lilac-surface-native/output";
import { joinCorePrimaryLineages } from "./lineage";
import type { RunNews } from "./run-news";
import {
  discordInputKeyMessageIds,
  discordInputKeys,
  joinPromptMessageIds,
  withoutDiscordInput,
} from "@stanley2058/lilac-surface-discord/discord-input";

export type AgentRunnerRetainedRequestDelivery = {
  readonly requestDeliveryId: string;
  readonly outcome: RequestDeliveryTerminalOutcome;
};

export type Enqueued = {
  expired?: boolean;
  nativeHistoryProviderState?: HistoryProviderState;
  requestDeliveryId?: string;
  acceptedWork?: CoreAcceptedRequestWork;
  /** The delivery is recorded as soon as its prompt is put together. */
  promptComposedTs?: number;
  /** Wall time minus monotonic time in this process, initially sampled at admission. */
  clockOffset?: number;
  lastProgressAt?: number;
  /** The messages in the chat that the prompt covers. Undefined when that is not known. */
  promptMessageIds?: readonly string[];
  requestId: string;
  sessionId: string;
  requestClient: AdapterPlatform;
  queue: RequestQueueMode;
  /** Queued from the store, so an earlier process can have published output for it. */
  resumed?: boolean;
  runPolicy: RequestRunPolicy;
  messages: ModelMessage[];
  storedMessages: StoredMessageV1[];
  corePrimaryLineage?: RunCorePrimaryLineage;
  modelOverride?: string;
  raw?: AgentRunnerRaw;
  authenticatedOrigin?: AuthenticatedSurfaceOrigin;
  currentTurnUserId?: string;
  currentTurnMessageRef?: MsgRef;
  verifiedIngress?: boolean;
  identityOwner?: RequestMessageCacheOwner;
  restoredSafetyMode?: SessionSafetyMode;
  nativeResolvedModelRequest?: DurableResolvedModelRequest;
  recovery?: {
    checkpointMessages: ModelMessage[];
    /** Reply text that the output already has. Unknown for a checkpoint of an older version. */
    partialText: string | undefined;
    nativeOutputFrontier?: NativeOutputFrontier;
    anthropicThinkingRepaired?: boolean;
    finishedReply?: FinishedReply;
    /** Unknown for a checkpoint of an older version. */
    response?: RunResponse;
  };
  storedRecoveryCheckpoint?: StoredMessageV1[];
  recoveryMcpImages?: McpImageCheckpointReference[];
  previousRecoveryCheckpoint?: AgentRunCheckpointV1;
  previousRecoveryCheckpointAt?: number;
  loadedCatalogIds?: readonly string[];
  questionResultIds?: readonly string[];
  acceptedCorePrimaryLineage?: RunCorePrimaryLineage;
  acceptedCurrentTurnUserId?: string;
  retainedRequestDeliveries?: readonly AgentRunnerRetainedRequestDelivery[];
  journalHandle?: AgentRunJournalHandle;
  /** Buffered messages that this input took along. Their own deliveries have ended. */
  absorbedMessageRefs?: readonly MsgRef[];
  /** What it needs could not be read or handed on, so it waits in the queue for another attempt. */
  postponed?: { readonly delayMs: number; waits: boolean };
};

const FIRST_POSTPONEMENT_MS = 250;
const LONGEST_POSTPONEMENT_MS = 15_000;

/** Calls `resume` when the entry may be tried again, a little later each time. */
export function postponeEntry(entry: Enqueued, resume: () => void): void {
  const delayMs = entry.postponed
    ? Math.min(entry.postponed.delayMs * 2, LONGEST_POSTPONEMENT_MS)
    : FIRST_POSTPONEMENT_MS;
  const postponed = { delayMs, waits: true };
  entry.postponed = postponed;
  setTimeout(() => {
    postponed.waits = false;
    resume();
  }, delayMs).unref?.();
}

/** A request that waits for another attempt holds up the later ones. An input that missed its request does not. */
export function nextQueuedEntry(queue: readonly Enqueued[]): Enqueued | undefined {
  const next = queue.find((entry) => !entry.postponed?.waits || !missedDiscordInput(entry, queue));
  return next?.postponed?.waits ? undefined : next;
}

/** An input for a request that is no longer there to take it. */
export type MissedDiscordInput = {
  readonly endedRequestId: string;
  readonly messageRef: MsgRef | null;
};

/** A request starts once, so an input that missed its request does not start it again. */
export function missedDiscordInput(
  entry: Enqueued,
  queue: readonly Enqueued[],
): MissedDiscordInput | null {
  const canMiss = entry.requestClient === "discord" && !isCancelControlEntry(entry);
  // An earlier version could give such an input a run of its own, which a restart resumes.
  if (!canMiss || entry.recovery || entry.journalHandle) return null;
  const bufferedFor = parseBufferedForActiveRequestIdFromRaw(entry.raw);
  if (entry.queue === "prompt" && bufferedFor === null) return null;
  const endedRequestId = bufferedFor ?? entry.requestId;
  const requestWaits = queue.some(
    (queued) =>
      queued !== entry &&
      queued.requestId === endedRequestId &&
      (queued.queue === "prompt" || queued.recovery !== undefined),
  );
  if (requestWaits) return null;
  return { endedRequestId, messageRef: parseDiscordInputRefFromRaw(entry.raw) };
}

type QueueCancellationGroup = {
  readonly requestId: string;
  /** Its request ended without it. */
  readonly isMissedInput: boolean;
  /** The entry started the request, so nothing else publishes the end. */
  readonly isOwnRequest: boolean;
  readonly requestClient: AdapterPlatform;
  readonly entries: readonly Enqueued[];
};

export type QueueLifecycleAttempt = {
  readonly eventId: string;
  readonly controlRequestId: string;
  readonly controlRequestClient: AdapterPlatform;
  readonly sessionId: string;
  readonly kind: "queued-cancellation" | "missed-input-cancellation" | "buffered-absorption";
  readonly detail: string;
  pendingGroups: QueueCancellationGroup[];
  controlApplied: boolean;
  acceptedRecord?: AcceptedRequestDelivery<CoreAcceptedRequestWork>;
};

export async function settlesBefore(
  operations: readonly Promise<unknown>[],
  deadlineAtMs: number,
): Promise<boolean> {
  if (operations.length === 0) return true;
  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  const settled = await Promise.race([
    Promise.allSettled(operations).then(() => true),
    new Promise<false>((resolve) => {
      deadlineTimer = setTimeout(() => resolve(false), Math.max(0, deadlineAtMs - Date.now()));
      deadlineTimer.unref?.();
    }),
  ]);
  if (deadlineTimer) clearTimeout(deadlineTimer);
  return settled;
}

export function isCancelControlEntry(entry: Enqueued): boolean {
  return parseRequestControlFromRaw(entry.raw).cancel;
}

export function collectBufferedPromptEntriesForActiveRequest(input: {
  queue: readonly Enqueued[];
  activeRequestId: string;
}): Enqueued[] {
  const out: Enqueued[] = [];

  for (const next of input.queue) {
    if (next.queue !== "prompt") continue;
    if (parseBufferedForActiveRequestIdFromRaw(next.raw) !== input.activeRequestId) continue;
    out.push(next);
  }

  return out;
}

export function removeQueuedEntriesByReference(
  queue: Enqueued[],
  removed: readonly Enqueued[],
): number {
  if (removed.length === 0) return 0;
  const targets = new Set(removed);
  const before = queue.length;

  for (let i = 0; i < queue.length;) {
    if (!targets.has(queue[i]!)) {
      i += 1;
      continue;
    }

    queue.splice(i, 1);
  }

  return before - queue.length;
}

/** The request owns its deadline and its controls, whatever order the store lists them in. */
export function enqueueResumed(queue: Enqueued[], entry: Enqueued): void {
  if (entry.journalHandle) {
    const lastBegun = queue.findLastIndex(({ journalHandle }) => journalHandle !== undefined);
    queue.splice(lastBegun + 1, 0, entry);
    return;
  }
  if (entry.queue === "prompt" && !isCancelControlEntry(entry)) {
    const firstInput = queue.findIndex(({ requestId, raw, journalHandle, queue: mode }) => {
      if (journalHandle) return false;
      const control = parseRequestControlFromRaw(raw);
      if (control.cancel) return isEndedBy({ requestId, control }, entry, queue);
      return mode !== "prompt" && entry.requestId === requestId;
    });
    if (firstInput >= 0) {
      queue.splice(firstInput, 0, entry);
      return;
    }
  }
  queue.push(entry);
}

/** Missed input comes first, because a new request can take it over until its delivery ends. */
export function groupQueueCancellationEntries(
  entries: readonly Enqueued[],
  isMissedInput: (entry: Enqueued) => boolean,
): QueueCancellationGroup[] {
  const groups = new Map<string, QueueCancellationGroup>();
  for (const entry of entries) {
    const existing = groups.get(entry.requestId);
    if (existing) {
      groups.set(entry.requestId, {
        ...existing,
        entries: [...existing.entries, entry],
      });
      continue;
    }
    groups.set(entry.requestId, {
      requestId: entry.requestId,
      isMissedInput: isMissedInput(entry),
      isOwnRequest: entry.queue === "prompt",
      requestClient: entry.requestClient,
      entries: [entry],
    });
  }
  return [...groups.values()].sort((a, b) => Number(b.isMissedInput) - Number(a.isMissedInput));
}

export type UnconsumedControlDisposition = "requeue" | "abandon" | "cancel" | "expire" | "release";

/**
 * Unconsumed controls normally go back to the session queue. A run left for recovery keeps
 * them, and a cancel ends them with the run. A workflow request runs only
 * under its dispatch authority, so its controls cannot start another run and end with it instead.
 */
export function unconsumedControlDisposition(input: {
  readonly terminalPanic: boolean;
  readonly terminalized: boolean;
  readonly cancelled: boolean;
  readonly expired?: boolean;
  readonly workflowRequest: boolean;
}): UnconsumedControlDisposition {
  switch (true) {
    case input.terminalPanic || !input.terminalized:
      return "release";
    case input.cancelled:
      return "cancel";
    case input.expired:
      return "expire";
    case input.workflowRequest:
      return "abandon";
    default:
      return "requeue";
  }
}

export function shouldCancelIdleOnlyGlobalRequest(params: {
  runPolicy: RequestRunPolicy;
  sessionId: string;
  states: ReadonlyMap<string, SessionQueue>;
}): boolean {
  if (params.runPolicy !== "idle_only_global") return false;

  for (const [queuedSessionId, state] of params.states) {
    if (!state.running) continue;
    if (queuedSessionId === params.sessionId) return true;
    if (!isHeartbeatSessionId(queuedSessionId)) return true;
  }

  return false;
}

export function shouldCancelRunPolicyRequest(params: {
  runPolicy: RequestRunPolicy;
  sessionId: string;
  states: ReadonlyMap<string, SessionQueue>;
}): boolean {
  if (params.runPolicy === "idle_only_global") {
    return shouldCancelIdleOnlyGlobalRequest(params);
  }

  if (params.runPolicy !== "idle_only_session") return false;

  const state = params.states.get(params.sessionId);
  return Boolean(state?.running);
}

export type SessionQueue = {
  running: boolean;
  agent: AiSdkPiAgent<ToolSet> | null;
  queue: Enqueued[];
  /** What the current drain took from the queue. */
  dequeued?: Enqueued;
  activeRequestId: string | null;
  activeRun: {
    mcpImages: McpImageCheckpointRegistry;
    requestDeliveryId?: string;
    requestId: string;
    sessionId: string;
    requestClient: AdapterPlatform;
    runProfile: AgentRunProfile;
    anthropicThinkingRepaired?: boolean;
    /** Set while the last model turn ended with a full answer and no other turn has started. */
    finishedReply: FinishedReply | undefined;
    lastProgressAt: number;
    corePrimaryLineage?: RunCorePrimaryLineage;
    toolAuthority: LineageToolAuthority;
    questionContinuation: QuestionContinuation;
    modelOverride?: string;
    currentTurnUserId?: string;
    raw?: AgentRunnerRaw;
    resolvedModelSpec: string | null;
    resolvedReasoning: ModelReasoningEffort | undefined;
    resolvedProviderFamily: HistoryProviderState["lastFamily"] | null;
    partialText: string;
    liveParent: ReturnType<WorkflowLiveParentBridge["registerParent"]> | undefined;
    hasPendingJobEvents?: () => boolean;
    news: RunNews;
    stopAwaitJobs?: () => Promise<void>;
    materializeStoredMessages:
      | ((messages: readonly StoredMessageV1[]) => Promise<ModelMessage[]>)
      | null;
    rememberStoredMessages: (
      providerMessages: readonly ModelMessage[],
      storedMessages: readonly StoredMessageV1[],
    ) => void;
    notifyWaiters: () => void;
    flushOutput: () => void;
    setCurrentTurnContext: (userId: string | undefined, messageRef: MsgRef | undefined) => void;
    cancel: () => void;
    started: boolean;
    acceptsInput: boolean;
    /** Settles when the newest input that still loads its files is applied. */
    loadingInput?: Promise<void>;
    cancelled: PromiseWithResolvers<"cancelled">;
    startedAt: number;
    activeTools: Map<string, { toolName: string; startedAt: number }>;
    retainedRequestDeliveries: Map<string, RequestDeliveryTerminalOutcome>;
    checkpointedRetainedRequestDeliveryIds: Set<string>;
    retainedRequestDeliveryByInputId: Map<AgentInputQueueId, string>;
    /** The Discord messages that the request has, whether or not compaction removed them since. */
    heldDiscordInput: Set<string>;
    /** Go back to the session queue if the run never takes them. */
    queuedControlEntries: Map<AgentInputQueueId, Enqueued>;
    /** Taken by the run, which has not asked the model since. They go back to the session queue too. */
    unreadControls: readonly Enqueued[];
    /** Deliveries that started with the run, which has not asked the model since. They fail with it. */
    unreadJoinedDeliveryIds: ReadonlySet<string>;
    journalHandle: AgentRunJournalHandle | null;
    nativeOutput: NativeOutputPublisher | undefined;
    checkpointWriter: {
      disabled: boolean;
      pending: {
        readonly messages: readonly ModelMessage[];
        readonly canonicalInputIds: ReadonlySet<AgentInputQueueId>;
        readonly identityProjection: StoredMessageIdentityProjectionV1;
        readonly nativeOutputBarrier?: Promise<NativeOutputPublication>;
        readonly nativeOutputFrontier?: NativeOutputFrontier;
        readonly anthropicThinkingRepaired?: boolean;
        readonly finishedReply?: FinishedReply;
        readonly publishedText: string;
        readonly lastProgressAt: number;
        readonly acknowledgeNews: () => void;
        readonly response: RunResponse;
      } | null;
      operation: Promise<void> | null;
      closed: boolean;
      abandoned: boolean;
      retryInputIds: Set<AgentInputQueueId>;
      inFlightInputIds: ReadonlySet<AgentInputQueueId> | null;
      /** Go with the next checkpoint that is taken, because one that already waits does not have them. */
      deferredInputIds: Set<AgentInputQueueId>;
      lastCommittedAnthropicThinkingRepaired: boolean;
      lastCommittedProviderMessages: readonly ModelMessage[];
      lastCommittedStoredMessages: readonly StoredMessageV1[];
      retainedPredecessorStoredMessages: readonly StoredMessageV1[];
    };
  } | null;
  compactedToolCallIds: Set<string>;
};

/**
 * Whether a cancel ends the entry. One at the message of an input leaves the request that the input is for, and
 * the others that wait under the same ID.
 */
export function isEndedBy(
  { requestId, control }: { readonly requestId: string; readonly control: RequestControl },
  entry: Pick<Enqueued, "requestId" | "raw">,
  queue: readonly Pick<Enqueued, "queue" | "raw">[],
): boolean {
  const target = control.cancelQueued ? control.targetMessageId : null;
  if (target !== null && isRequestOfMessage(entry.raw, target)) return true;
  if (entry.requestId !== requestId || !controlsDispatchOf(control, entry.raw)) return false;
  if (target === null) return true;
  if (parseBufferedForActiveRequestIdFromRaw(entry.raw) !== null) return false;
  return !queue.some(
    ({ queue: mode, raw }) => mode !== "prompt" && isRequestOfMessage(raw, target),
  );
}

/**
 * Finds the cancel that a restart left behind the run it stops, with the input that the run would
 * have taken before it. Later input stays queued, as it would after a live cancel.
 */
export function takeRecoveredCancel(
  first: Enqueued,
  queue: Enqueued[],
  reservedQueueEntries: ReadonlySet<Enqueued>,
): { readonly cancel: Enqueued; readonly cancelledInput: readonly Enqueued[] } | null {
  const cancelIndex = queue.findIndex((entry) => {
    const control = parseRequestControlFromRaw(entry.raw);
    if (!control.cancel || reservedQueueEntries.has(entry)) return false;
    return isEndedBy({ requestId: entry.requestId, control }, first, queue);
  });
  const cancel = queue[cancelIndex];
  if (!cancel) return null;
  const control = parseRequestControlFromRaw(cancel.raw);
  const cancelledInput = queue.slice(0, cancelIndex).filter((entry) => {
    if (reservedQueueEntries.has(entry) || entry.requestId !== first.requestId) return false;
    return isEndedBy({ requestId: first.requestId, control }, entry, queue);
  });
  removeQueuedEntriesByReference(queue, [cancel, ...cancelledInput]);
  return { cancel, cancelledInput };
}

/** Whether the input had messages of users, and the request has all of them. */
export function holdsAllInput(
  input: readonly StoredMessageV1[],
  missing: readonly StoredMessageV1[],
): boolean {
  const isUser = ({ role }: StoredMessageV1) => role === "user";
  return input.some(isUser) && !missing.some(isUser);
}

/** A targeted cancel can remove the reminder that made these controls wait for setup.
 * They still belong to this request, in arrival order. */
export function pendingStartupInputs(
  first: Enqueued,
  queue: readonly Enqueued[],
  reserved: ReadonlySet<Enqueued>,
): Enqueued[] {
  const pending = queue.filter(
    (entry) =>
      entry.requestId === first.requestId &&
      !entry.journalHandle &&
      !isCancelControlEntry(entry) &&
      (!first.recovery || entry.queue !== "prompt") &&
      !reserved.has(entry),
  );
  const start = pending.findIndex((entry) => entry.queue !== "prompt");
  return start < 0 ? [] : pending.slice(start);
}

export function mergeQueuedControlsForRecovery(
  first: Enqueued,
  queue: Enqueued[],
  reservedQueueEntries: ReadonlySet<Enqueued>,
): {
  readonly storedMessages: readonly StoredMessageV1[];
  readonly reapplied: readonly Enqueued[];
  /** The recovered run has their input already. */
  readonly repeated: readonly Enqueued[];
  readonly discarded: readonly Enqueued[];
} {
  const retainedRequestDeliveryIds = new Set(
    first.retainedRequestDeliveries?.map(({ requestDeliveryId }) => requestDeliveryId),
  );
  const storedMessages: StoredMessageV1[] = [];
  const reapplied: Enqueued[] = [];
  const repeated: Enqueued[] = [];
  const heldInput = discordInputKeys([
    ...(first.storedRecoveryCheckpoint ?? []),
    ...first.storedMessages,
  ]);
  const discarded: Enqueued[] = [];
  let deferForWake = false;

  for (let index = 0; index < queue.length;) {
    const entry = queue[index]!;
    const control = parseRequestControlFromRaw(entry.raw);
    const targetsRecoveredRun = entry.requestId === first.requestId;
    const isActiveControl = entry.queue !== "prompt" && !control.cancel && targetsRecoveredRun;
    if (!isActiveControl || entry.journalHandle || reservedQueueEntries.has(entry)) {
      index += 1;
      continue;
    }

    const alreadyRetained =
      entry.requestDeliveryId !== undefined &&
      retainedRequestDeliveryIds.has(entry.requestDeliveryId);
    if (!alreadyRetained && (deferForWake || isScheduledControl(entry))) {
      deferForWake = true;
      index += 1;
      continue;
    }
    discarded.push(entry);
    queue.splice(index, 1);
    if (alreadyRetained) continue;
    const missing = withoutDiscordInput(entry.storedMessages, heldInput);
    if (holdsAllInput(entry.storedMessages, missing)) {
      repeated.push(entry);
      continue;
    }
    for (const key of discordInputKeys(missing)) heldInput.add(key);
    storedMessages.push(...missing);
    reapplied.push(entry);
    first.currentTurnUserId = entry.currentTurnUserId;
    first.currentTurnMessageRef = entry.currentTurnMessageRef;
  }

  return { storedMessages, reapplied, repeated, discarded };
}

/** What is queued for the model, and what it did not get to read, is held too, but no prompt had it. */
export function readDiscordMessageIds(
  run: Pick<
    NonNullable<SessionQueue["activeRun"]>,
    "heldDiscordInput" | "queuedControlEntries" | "unreadControls"
  >,
): string[] {
  const waiting = [...run.unreadControls, ...run.queuedControlEntries.values()];
  const unread = discordInputKeys(waiting.flatMap(({ storedMessages }) => storedMessages));
  return discordInputKeyMessageIds([...run.heldDiscordInput].filter((key) => !unread.has(key)));
}

export function mergeQueuedForSameRequest(
  first: Enqueued,
  queue: Enqueued[],
  reservedQueueEntries: ReadonlySet<Enqueued>,
): {
  readonly storedMessages: StoredMessageV1[];
  readonly discarded: readonly Enqueued[];
} {
  const storedMessages: StoredMessageV1[] = [...first.storedMessages];
  const discarded: Enqueued[] = [];
  const joinedLineages: Enqueued["corePrimaryLineage"][] = [];
  const heldInput = discordInputKeys(first.storedMessages);

  for (let i = 0; i < queue.length;) {
    const next = queue[i]!;
    const isInputOfRequest =
      next.requestId === first.requestId && !next.journalHandle && !isCancelControlEntry(next);
    if (!isInputOfRequest || reservedQueueEntries.has(next)) {
      i += 1;
      continue;
    }
    // The prompt can expire before a model reads any of its controls. Preserve their
    // individual deliveries for the same handoff as a reminder that joined the run.
    if (isScheduledControl(next) || (next.queue !== "prompt" && hasWakeDeadline(first))) break;

    discarded.push(next);
    queue.splice(i, 1);
    const missing = withoutDiscordInput(next.storedMessages, heldInput);
    if (holdsAllInput(next.storedMessages, missing)) continue;
    for (const key of discordInputKeys(missing)) heldInput.add(key);
    // The stored turn begins with its prompt, so a steer that came first goes behind it.
    const isLatePrompt =
      first.requestClient === "native" && first.queue !== "prompt" && next.queue === "prompt";
    storedMessages.splice(isLatePrompt ? 0 : storedMessages.length, 0, ...missing);
    const isWhole =
      missing.length === next.storedMessages.length &&
      missing.every((message, index) => message === next.storedMessages[index]);
    joinedLineages.push(isWhole ? next.corePrimaryLineage : undefined);
    first.promptMessageIds = joinPromptMessageIds(first.promptMessageIds, next.promptMessageIds);
    if (isLatePrompt) continue;
    first.currentTurnUserId = next.currentTurnUserId;
    first.currentTurnMessageRef = next.currentTurnMessageRef;
  }

  if (joinedLineages.length > 0) {
    first.corePrimaryLineage = joinCorePrimaryLineages(first.corePrimaryLineage, joinedLineages);
  }

  return { storedMessages, discarded };
}
