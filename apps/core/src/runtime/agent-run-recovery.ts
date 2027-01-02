import {
  parseRequestControlFromRaw,
  parseSubagentMetaFromRaw,
  isJobWakeRequestRaw,
  parseWorkflowRequestHintFromRaw,
  preserveAgentRunnerRaw,
  getChainMessageIdsFromRaw,
  type AgentRunnerRaw,
} from "../surface/bridge/bus-agent-runner/raw";
import { Result, type Result as ResultType } from "better-result";
import {
  QuestionStoreFailed,
  type QuestionCall,
} from "@stanley2058/lilac-surface-contracts/question-domain";
import {
  RequestDeliverySqliteFailure,
  type createCoreRequestDelivery,
} from "@stanley2058/lilac-request-delivery";
import { isHeartbeatSessionId } from "@stanley2058/lilac-surface-contracts/heartbeat-session";
import {
  type AgentRunJournal,
  type SqliteAgentRunJournal,
  type AgentRunRecoveryHead,
} from "@stanley2058/lilac-request-delivery/agent-run-journal";

type AgentRunRecoveryJoinLogger = {
  warn(message: string, context: Readonly<Record<string, string | number | boolean>>): void;
};

type CoreRequestDeliveryStore = ReturnType<typeof createCoreRequestDelivery>["store"];

/** A card may already be visible before the first checkpoint, or outlive a terminal journal entry. */
export function ownsDeferredQuestion(
  store: Pick<CoreRequestDeliveryStore, "load">,
  journal: Pick<SqliteAgentRunJournal, "isTerminal">,
  call: Pick<QuestionCall, "requestDeliveryId" | "requestId" | "sessionId">,
): ResultType<boolean, QuestionStoreFailed> {
  const unread = ({ code, message }: { code: string; message: string }) =>
    new QuestionStoreFailed({ operation: "read-question-owner", code, message });
  const delivery = store.load(call.requestDeliveryId);
  if (delivery.isErr()) {
    if (RequestDeliverySqliteFailure.is(delivery.error)) return Result.err(unread(delivery.error));
    return Result.ok(false);
  }
  if (delivery.value.state !== "accepted") return Result.ok(false);
  const { work } = delivery.value;
  if (
    work.requestDeliveryId !== call.requestDeliveryId ||
    work.requestId !== call.requestId ||
    work.sessionId !== call.sessionId ||
    work.requestClient !== "discord" ||
    work.data.queue !== "prompt" ||
    isHeartbeatSessionId(work.sessionId)
  )
    return Result.ok(false);
  const raw = preserveAgentRunnerRaw({ data: work.data });
  if (
    parseWorkflowRequestHintFromRaw(raw) ||
    isJobWakeRequestRaw(raw) ||
    parseSubagentMetaFromRaw(raw).profile !== "primary"
  )
    return Result.ok(false);
  return journal
    .isTerminal(call.requestDeliveryId)
    .map((terminal) => !terminal)
    .mapError(unread);
}

function compareAgentRunRecoveryHeads(
  left: AgentRunRecoveryHead,
  right: AgentRunRecoveryHead,
): number {
  if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt;
  if (left.handle.runId === right.handle.runId) return 0;
  return left.handle.runId < right.handle.runId ? -1 : 1;
}

function settleAgentRunRecoveryHeadCleanup(input: {
  readonly head: AgentRunRecoveryHead;
  readonly operation: "reconcile" | "reset";
  readonly reason:
    | "owner-missing"
    | "owner-terminal"
    | "owner-not-accepted"
    | "owner-load-failed"
    | "incompatible-identity"
    | "invalid-retained-delivery"
    | "unusable-checkpoint-blobs";
  readonly journal: Pick<AgentRunJournal, "removeReconciled" | "resetRun">;
  readonly logger: AgentRunRecoveryJoinLogger;
}): void {
  const result =
    input.operation === "reconcile"
      ? input.journal.removeReconciled(input.head.handle.runId)
      : input.journal.resetRun(input.head.handle.runId);
  if (result.isErr()) {
    input.logger.warn("Agent run journal startup cleanup failed", {
      requestDeliveryId: input.head.handle.runId,
      operation: input.operation,
      reason: input.reason,
      errorTag: result.error.name,
      errorCode: result.error.code,
    });
    return;
  }
  input.logger.warn("Agent run journal startup progress discarded", {
    requestDeliveryId: input.head.handle.runId,
    operation: input.operation,
    reason: input.reason,
  });
}

type AgentRunRetainedRecoveryReference = NonNullable<
  AgentRunRecoveryHead["checkpoint"]
>["retainedRequestDeliveries"][number];

type AgentRunRetainedRecoveryOwner = {
  readonly ownerRunId: string;
  readonly ownerState: AgentRunRecoveryHead["state"];
  readonly outcome: AgentRunRetainedRecoveryReference["outcome"];
  readonly finalReplayDeadline?: number;
};

export type AgentRunRecoveryJoin = {
  readonly heads: Map<string, AgentRunRecoveryHead>;
  readonly retainedOwners: ReadonlyMap<string, AgentRunRetainedRecoveryOwner>;
  readonly recoverableRootParentRequestIds: readonly string[];
};

export function emptyAgentRunRecoveryJoin(): AgentRunRecoveryJoin {
  return {
    heads: new Map(),
    retainedOwners: new Map(),
    recoverableRootParentRequestIds: [],
  };
}

function terminalOutcomesMatch(
  left: AgentRunRetainedRecoveryReference["outcome"],
  right: AgentRunRetainedRecoveryReference["outcome"],
): boolean {
  return left.kind === right.kind && left.code === right.code;
}

function resolveRetainedDeliveriesForRecovery(input: {
  readonly head: AgentRunRecoveryHead;
  readonly hasEnded: boolean;
  readonly ownerRequestId: string;
  readonly ownerSessionId: string;
  readonly ownerRaw: AgentRunnerRaw | undefined;
  readonly journalHeadRunIds: ReadonlySet<string>;
  readonly requestDeliveryStore: Pick<CoreRequestDeliveryStore, "load">;
}): readonly AgentRunRetainedRecoveryReference[] | null {
  const retained = input.head.checkpoint?.retainedRequestDeliveries ?? [];
  const observedDeliveryIds = new Set<string>();

  for (const reference of retained) {
    if (
      reference.requestDeliveryId === input.head.handle.runId ||
      input.journalHeadRunIds.has(reference.requestDeliveryId) ||
      observedDeliveryIds.has(reference.requestDeliveryId)
    ) {
      return null;
    }
    observedDeliveryIds.add(reference.requestDeliveryId);

    const retainedOwner = input.requestDeliveryStore.load(reference.requestDeliveryId).match<
      | {
          readonly kind: "accepted";
          readonly requestDeliveryId: string;
          readonly requestId: string;
          readonly workRequestDeliveryId: string;
          readonly workRequestId: string;
          readonly sessionId: string;
          readonly raw: AgentRunnerRaw | undefined;
        }
      | {
          readonly kind: "terminal";
          readonly requestDeliveryId: string;
          readonly requestId: string;
          readonly outcome: AgentRunRetainedRecoveryReference["outcome"];
        }
      | { readonly kind: "invalid" }
    >({
      ok: (record) => {
        if (record.state === "terminal") {
          return {
            kind: "terminal",
            requestDeliveryId: record.requestDeliveryId,
            requestId: record.requestId,
            outcome: record.outcome,
          };
        }
        return record.state === "accepted"
          ? ({
              kind: "accepted",
              requestDeliveryId: record.requestDeliveryId,
              requestId: record.requestId,
              workRequestDeliveryId: record.work.requestDeliveryId,
              workRequestId: record.work.requestId,
              sessionId: record.work.sessionId,
              raw: preserveAgentRunnerRaw({ data: record.work.data }),
            } as const)
          : { kind: "invalid" };
      },
      err: () => ({ kind: "invalid" }),
    });
    if (retainedOwner.kind === "invalid") return null;

    if (retainedOwner.kind === "terminal") {
      if (!input.hasEnded) return null;
      const terminalIdentityMatches =
        retainedOwner.requestDeliveryId === reference.requestDeliveryId &&
        retainedOwner.requestId === input.ownerRequestId;
      if (
        !terminalIdentityMatches ||
        !terminalOutcomesMatch(retainedOwner.outcome, reference.outcome)
      ) {
        return null;
      }
      continue;
    }

    const identityMatches =
      retainedOwner.requestDeliveryId === reference.requestDeliveryId &&
      retainedOwner.workRequestDeliveryId === retainedOwner.requestDeliveryId &&
      retainedOwner.workRequestId === retainedOwner.requestId &&
      retainedOwner.sessionId === input.ownerSessionId;
    if (!identityMatches) return null;

    const control = parseRequestControlFromRaw(retainedOwner.raw);
    const targetsOwnerRequest = retainedOwner.requestId === input.ownerRequestId;
    // An older Core also ended a run that only had the message in its conversation.
    const targetsOwnerMessage =
      control.cancel &&
      control.targetMessageId !== null &&
      getChainMessageIdsFromRaw(input.ownerRaw).includes(control.targetMessageId);
    if (!targetsOwnerRequest && !targetsOwnerMessage) return null;
  }

  return retained;
}

export function joinAgentRunRecoveryHeads(input: {
  readonly heads: readonly AgentRunRecoveryHead[];
  readonly requestDeliveryStore: Pick<CoreRequestDeliveryStore, "load">;
  readonly journal: Pick<AgentRunJournal, "removeReconciled" | "resetRun">;
  readonly workflowAuthority?: {
    authorizeWorkflowRequest(input: {
      readonly requestId: string;
      readonly sessionId: string;
      readonly platform: string;
    }): {
      readonly policy: {
        readonly runId: string;
        readonly operationId: string;
        readonly dispatchEpoch: string;
      };
    } | null;
  };
  readonly logger: AgentRunRecoveryJoinLogger;
}): AgentRunRecoveryJoin {
  const validatedHeads = new Map<string, AgentRunRecoveryHead>();
  const retainedOwners = new Map<string, AgentRunRetainedRecoveryOwner>();
  const recoverableRootParentRequestIds: string[] = [];
  const orderedHeads = [...input.heads].sort(compareAgentRunRecoveryHeads);
  const journalHeadRunIds = new Set(orderedHeads.map((head) => head.handle.runId));

  for (const head of orderedHeads) {
    const ownership = input.requestDeliveryStore.load(head.handle.runId).match<
      | {
          readonly kind: "accepted";
          readonly requestId: string;
          readonly workRequestId: string;
          readonly sessionId: string;
          readonly requestClient: string;
          readonly raw: AgentRunnerRaw | undefined;
          readonly workflowHint: ReturnType<typeof parseWorkflowRequestHintFromRaw>;
        }
      | {
          readonly kind: "discard";
          readonly reason: "owner-terminal" | "owner-not-accepted";
        }
      | {
          readonly kind: "terminal";
          readonly requestId: string;
          readonly outcome: AgentRunRetainedRecoveryReference["outcome"];
          readonly finalReplayDeadline?: number;
        }
      | { readonly kind: "missing" }
      | { readonly kind: "load-failed" }
    >({
      ok: (record) => {
        if (record.state === "terminal") {
          // What the request had taken may still have to end, also when the journal does not know of its end.
          if (head.state !== "terminal" && !head.checkpoint?.retainedRequestDeliveries.length) {
            return { kind: "discard", reason: "owner-terminal" };
          }
          return {
            kind: "terminal",
            requestId: record.requestId,
            outcome: record.outcome,
            ...(record.finalReplayDeadline === undefined
              ? {}
              : { finalReplayDeadline: record.finalReplayDeadline }),
          };
        }
        if (record.state !== "accepted") {
          return { kind: "discard", reason: "owner-not-accepted" };
        }
        return {
          kind: "accepted",
          requestId: record.requestId,
          workRequestId: record.work.requestId,
          sessionId: record.work.sessionId,
          requestClient: record.work.requestClient,
          raw: preserveAgentRunnerRaw({ data: record.work.data }),
          workflowHint: parseWorkflowRequestHintFromRaw(
            preserveAgentRunnerRaw({ data: record.work.data }),
          ),
        };
      },
      err: (error) =>
        error.name === "RequestDeliveryNotFound" ? { kind: "missing" } : { kind: "load-failed" },
    });

    if (ownership.kind === "missing") {
      settleAgentRunRecoveryHeadCleanup({
        head,
        operation: "reconcile",
        reason: "owner-missing",
        journal: input.journal,
        logger: input.logger,
      });
      continue;
    }
    if (ownership.kind === "load-failed") {
      settleAgentRunRecoveryHeadCleanup({
        head,
        operation: "reset",
        reason: "owner-load-failed",
        journal: input.journal,
        logger: input.logger,
      });
      continue;
    }
    if (ownership.kind === "discard") {
      settleAgentRunRecoveryHeadCleanup({
        head,
        operation: ownership.reason === "owner-terminal" ? "reconcile" : "reset",
        reason: ownership.reason,
        journal: input.journal,
        logger: input.logger,
      });
      continue;
    }

    if (ownership.kind === "terminal") {
      const terminalIdentityMatches = head.handle.requestId === ownership.requestId;
      const terminalStateMatches =
        head.state !== "terminal" ||
        (head.terminalOutcome !== undefined &&
          terminalOutcomesMatch(head.terminalOutcome, ownership.outcome) &&
          head.finalReplayDeadline === ownership.finalReplayDeadline);
      if (!terminalIdentityMatches || !terminalStateMatches) {
        settleAgentRunRecoveryHeadCleanup({
          head,
          operation: "reset",
          reason: "incompatible-identity",
          journal: input.journal,
          logger: input.logger,
        });
        continue;
      }
    }

    const identityMatches =
      ownership.kind === "terminal" ||
      (head.handle.requestId === ownership.requestId &&
        ownership.workRequestId === ownership.requestId &&
        head.handle.sessionId === ownership.sessionId);
    if (!identityMatches) {
      settleAgentRunRecoveryHeadCleanup({
        head,
        operation: "reset",
        reason: "incompatible-identity",
        journal: input.journal,
        logger: input.logger,
      });
      continue;
    }
    const hasEnded = head.state === "terminal" || ownership.kind === "terminal";
    const { finalReplayDeadline } = ownership.kind === "terminal" ? ownership : head;
    const retainedReferences = resolveRetainedDeliveriesForRecovery({
      head,
      hasEnded,
      ownerRequestId: ownership.requestId,
      ownerSessionId: ownership.kind === "terminal" ? head.handle.sessionId : ownership.sessionId,
      ownerRaw: ownership.kind === "terminal" ? undefined : ownership.raw,
      journalHeadRunIds,
      requestDeliveryStore: input.requestDeliveryStore,
    });
    if (
      retainedReferences === null ||
      retainedReferences.some((reference) => retainedOwners.has(reference.requestDeliveryId))
    ) {
      settleAgentRunRecoveryHeadCleanup({
        head,
        operation: "reset",
        reason: "invalid-retained-delivery",
        journal: input.journal,
        logger: input.logger,
      });
      continue;
    }
    if (!hasEnded) {
      const authorizedWorkflow =
        ownership.kind === "accepted" && ownership.workflowHint
          ? (input.workflowAuthority?.authorizeWorkflowRequest({
              requestId: ownership.requestId,
              sessionId: ownership.sessionId,
              platform: ownership.requestClient,
            }) ?? null)
          : null;
      const isWorkflowOwned =
        ownership.kind === "accepted" &&
        ownership.workflowHint !== null &&
        authorizedWorkflow !== null &&
        authorizedWorkflow.policy.runId === ownership.workflowHint.runId &&
        authorizedWorkflow.policy.operationId === ownership.workflowHint.operationId &&
        authorizedWorkflow.policy.dispatchEpoch === ownership.workflowHint.dispatchEpoch;
      if (!isHeartbeatSessionId(head.handle.sessionId) && !isWorkflowOwned) {
        recoverableRootParentRequestIds.push(head.handle.requestId);
      }
    }
    validatedHeads.set(head.handle.runId, head);
    for (const reference of retainedReferences) {
      retainedOwners.set(reference.requestDeliveryId, {
        ownerRunId: head.handle.runId,
        ownerState: hasEnded ? "terminal" : head.state,
        outcome: reference.outcome,
        ...(finalReplayDeadline === undefined ? {} : { finalReplayDeadline }),
      });
    }
  }

  return {
    heads: validatedHeads,
    retainedOwners,
    recoverableRootParentRequestIds,
  };
}

export function removeFullyReconciledAgentRunTerminalHeads(input: {
  readonly heads: ReadonlyMap<string, AgentRunRecoveryHead>;
  readonly requestDeliveryStore: Pick<CoreRequestDeliveryStore, "load">;
  readonly journal: Pick<AgentRunJournal, "removeReconciled">;
}): readonly string[] {
  const removedRunIds: string[] = [];
  for (const [runId, head] of input.heads) {
    const { terminalOutcome } = head;
    const ownerIsTerminal = input.requestDeliveryStore.load(runId).match({
      ok: (record) =>
        record.state === "terminal" &&
        (terminalOutcome === undefined ||
          (terminalOutcomesMatch(record.outcome, terminalOutcome) &&
            record.finalReplayDeadline === head.finalReplayDeadline)),
      err: () => false,
    });
    if (!ownerIsTerminal) continue;

    const retainedAreTerminal = (head.checkpoint?.retainedRequestDeliveries ?? []).every(
      (reference) =>
        input.requestDeliveryStore.load(reference.requestDeliveryId).match({
          ok: (record) =>
            record.state === "terminal" &&
            record.requestId === head.handle.requestId &&
            terminalOutcomesMatch(record.outcome, reference.outcome),
          err: () => false,
        }),
    );
    if (!retainedAreTerminal) continue;
    input.journal.removeReconciled(runId).match({
      ok: () => removedRunIds.push(runId),
      err: () => undefined,
    });
  }
  return removedRunIds;
}

export function agentRunCheckpointBlobOwners(heads: ReadonlyMap<string, AgentRunRecoveryHead>) {
  return [...heads.values()].flatMap((head) =>
    head.checkpoint
      ? [
          {
            requestDeliveryId: head.handle.runId,
            messages: [...head.checkpoint.messages, ...(head.previousCheckpoint?.messages ?? [])],
          },
        ]
      : [],
  );
}

export function discardUnusableCheckpointRun(
  input: Pick<
    Parameters<typeof settleAgentRunRecoveryHeadCleanup>[0],
    "head" | "journal" | "logger"
  >,
): void {
  settleAgentRunRecoveryHeadCleanup({
    ...input,
    operation: "reset",
    reason: "unusable-checkpoint-blobs",
  });
}

export type AgentRunAcceptedRecoveryDecision =
  | { readonly kind: "resume"; readonly head?: AgentRunRecoveryHead }
  | { readonly kind: "retained-active"; readonly ownerRunId: string }
  | {
      readonly kind: "terminal";
      readonly outcome: AgentRunRetainedRecoveryReference["outcome"];
      readonly finalReplayDeadline?: number;
    };

export function selectAgentRunAcceptedRecovery(
  join: AgentRunRecoveryJoin,
  requestDeliveryId: string,
): AgentRunAcceptedRecoveryDecision {
  const head = join.heads.get(requestDeliveryId);
  if (head?.state === "terminal" && head.terminalOutcome) {
    return {
      kind: "terminal",
      outcome: head.terminalOutcome,
      ...(head.finalReplayDeadline === undefined
        ? {}
        : { finalReplayDeadline: head.finalReplayDeadline }),
    };
  }
  const retainedOwner = join.retainedOwners.get(requestDeliveryId);
  if (retainedOwner?.ownerState === "terminal") {
    return {
      kind: "terminal",
      outcome: retainedOwner.outcome,
      ...(retainedOwner.finalReplayDeadline === undefined
        ? {}
        : { finalReplayDeadline: retainedOwner.finalReplayDeadline }),
    };
  }
  if (retainedOwner) {
    return { kind: "retained-active", ownerRunId: retainedOwner.ownerRunId };
  }
  return { kind: "resume", ...(head ? { head } : {}) };
}
