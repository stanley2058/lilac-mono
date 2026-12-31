import { formatTaggedErrorForLog } from "@stanley2058/lilac-utils";
import { safeRuntimeErrorText } from "@stanley2058/lilac-utils/runtime-error-format";
import {
  RequestDeliverySqliteFailure,
  type createCoreRequestDelivery,
} from "@stanley2058/lilac-request-delivery";
import type {
  AgentRunJournalSqliteFailure,
  AgentRunRecoveryHead,
  SqliteAgentRunJournal,
} from "@stanley2058/lilac-request-delivery/agent-run-journal";
import type {
  SqliteTranscriptStore,
  TranscriptStoreSqliteDriverFailure,
} from "@stanley2058/lilac-transcript/transcript-store";
import {
  RetryBudget,
  retryTemporary,
  type RetryClock,
} from "@stanley2058/lilac-utils/retry-temporary";
import { Result, type Result as ResultType } from "better-result";
import type { startBusAgentRunner } from "../surface/bridge/bus-agent-runner";
import {
  type AgentRunRecoveryJoin,
  agentRunCheckpointBlobOwners,
  discardUnusableCheckpointRun,
  emptyAgentRunRecoveryJoin,
  joinAgentRunRecoveryHeads,
  removeFullyReconciledAgentRunTerminalHeads,
  selectAgentRunAcceptedRecovery,
} from "./agent-run-recovery";

const RECOVERY_READ_RETRY_LIMIT_MS = 15_000;

type CoreRequestDelivery = ReturnType<typeof createCoreRequestDelivery>;
type AgentRunner = Awaited<ReturnType<typeof startBusAgentRunner>>;
type LogContext = Readonly<Record<string, unknown>>;
type AgentRunStartupLogger = {
  warn(message: string, context: LogContext): void;
  error(message: string, context: LogContext): void;
};

export type AgentRunStartupRecovery = {
  /** `null` when this Core keeps no journal. */
  readonly journal: SqliteAgentRunJournal | null;
  readonly join: AgentRunRecoveryJoin;
};

type AgentRunStartupInput = {
  readonly journal: SqliteAgentRunJournal | null;
  readonly requestDeliveryStore: Pick<CoreRequestDelivery["store"], "load">;
  readonly transcriptStore: Pick<SqliteTranscriptStore, "reconcileAgentRunCheckpointBlobs">;
  readonly workflowAuthority?: Parameters<typeof joinAgentRunRecoveryHeads>[0]["workflowAuthority"];
  readonly logger: AgentRunStartupLogger;
  readonly retryClock?: RetryClock;
};

type AgentRunRecoveryReadFailure =
  | AgentRunJournalSqliteFailure
  | RequestDeliverySqliteFailure
  | TranscriptStoreSqliteDriverFailure;

/** Reads every request that the heads name, so that a failed read is not taken for a request that is gone. */
function loadRecoveryOwners(
  heads: readonly AgentRunRecoveryHead[],
  store: AgentRunStartupInput["requestDeliveryStore"],
): ResultType<AgentRunStartupInput["requestDeliveryStore"], RequestDeliverySqliteFailure> {
  const loaded = new Map<string, ReturnType<typeof store.load>>();
  for (const head of heads) {
    const retained = head.checkpoint?.retainedRequestDeliveries ?? [];
    for (const id of [head.handle.runId, ...retained.map((entry) => entry.requestDeliveryId)]) {
      const record = store.load(id);
      const unread = record.match({
        ok: () => null,
        err: (error) => (RequestDeliverySqliteFailure.is(error) ? error : null),
      });
      if (unread) return Result.err(unread);
      loaded.set(id, record);
    }
  }
  return Result.ok({ load: (id) => loaded.get(id) ?? store.load(id) });
}

function readRecovery(
  journal: SqliteAgentRunJournal,
  input: AgentRunStartupInput,
): ResultType<AgentRunRecoveryJoin, AgentRunRecoveryReadFailure> {
  const { logger, transcriptStore } = input;
  return Result.gen(function* () {
    const { heads, resets } = yield* journal.loadRecoveryHeads();
    for (const reset of resets) {
      logger.warn("Agent run journal progress reset", {
        scope: reset.scope,
        ...(reset.runId ? { requestDeliveryId: reset.runId } : {}),
        reason: reset.reason,
        errorTag: reset.errorName,
      });
    }
    const requestDeliveryStore = yield* loadRecoveryOwners(heads, input.requestDeliveryStore);
    const joinHeads = (joined: readonly AgentRunRecoveryHead[]) =>
      joinAgentRunRecoveryHeads({
        heads: joined,
        requestDeliveryStore,
        journal,
        ...(input.workflowAuthority ? { workflowAuthority: input.workflowAuthority } : {}),
        logger,
      });
    const join = joinHeads(heads);
    const unusable = new Set(
      yield* transcriptStore.reconcileAgentRunCheckpointBlobs({
        checkpoints: agentRunCheckpointBlobOwners(join.heads),
      }),
    );
    if (unusable.size === 0) return Result.ok(join);
    const usable: AgentRunRecoveryHead[] = [];
    for (const head of join.heads.values()) {
      if (unusable.has(head.handle.runId)) discardUnusableCheckpointRun({ head, journal, logger });
      else usable.push(head);
    }
    return Result.ok(joinHeads(usable));
  });
}

/**
 * Decides what the previous life left to resume. Runs before the agent runner starts. Fails when the stores stay
 * unreadable, because a start without the stored progress would run every tool again.
 */
export async function loadAgentRunStartupRecovery(
  input: AgentRunStartupInput,
): Promise<ResultType<AgentRunStartupRecovery, AgentRunRecoveryReadFailure>> {
  const { journal, logger } = input;
  if (!journal) return Result.ok({ journal, join: emptyAgentRunRecoveryJoin() });
  const read = await retryTemporary(
    new RetryBudget(input.retryClock, RECOVERY_READ_RETRY_LIMIT_MS),
    async () => readRecovery(journal, input),
    (error) => {
      logger.warn("Agent run journal recovery read failed", formatTaggedErrorForLog(error));
      return 0;
    },
  );
  return read.map((join) => ({ journal, join }));
}

/** What the journal knows of these accepted requests, which no run holds. Leaves the progress of live runs alone. */
export function loadUnheldRunRecovery(
  input: Omit<AgentRunStartupInput, "transcriptStore" | "retryClock">,
  unheld: ReadonlySet<string>,
): ResultType<
  AgentRunStartupRecovery,
  AgentRunJournalSqliteFailure | RequestDeliverySqliteFailure
> {
  const { journal } = input;
  if (!journal) return Result.ok({ journal, join: emptyAgentRunRecoveryJoin() });
  const hasEndedInStore = (requestDeliveryId: string): boolean =>
    input.requestDeliveryStore
      .load(requestDeliveryId)
      .match({ ok: (record) => record.state === "terminal", err: () => false });
  return Result.gen(function* () {
    const { heads } = yield* journal.loadRecoveryHeads();
    const concerned = heads.filter(
      ({ handle, checkpoint, state }) =>
        unheld.has(handle.runId) ||
        (checkpoint?.retainedRequestDeliveries.some(({ requestDeliveryId }) =>
          unheld.has(requestDeliveryId),
        ) &&
          (state === "terminal" || hasEndedInStore(handle.runId))),
    );
    const requestDeliveryStore = yield* loadRecoveryOwners(concerned, input.requestDeliveryStore);
    return Result.ok({
      journal,
      join: joinAgentRunRecoveryHeads({
        ...input,
        journal,
        heads: concerned,
        requestDeliveryStore,
      }),
    });
  });
}

/** Hands every accepted request to the paused runner, or ends it if its run already ended. */
export async function resumeAcceptedAgentRuns(input: {
  readonly recovery: AgentRunStartupRecovery;
  readonly runner: Pick<AgentRunner, "resumeAcceptedDelivery" | "discardPausedRecoveredDelivery">;
  readonly requestDelivery: CoreRequestDelivery["coordinator"];
  readonly requestDeliveryStore: CoreRequestDelivery["store"];
  readonly transcriptStore: Pick<SqliteTranscriptStore, "releaseAgentRunCheckpointBlobs">;
  readonly logger: AgentRunStartupLogger;
  /** Leaves the other accepted requests alone. */
  readonly only?: ReadonlySet<string>;
}): Promise<ResultType<void, Error>> {
  const { recovery, runner, logger } = input;
  const accepted = await input.requestDelivery.recoverAccepted(
    (record) => {
      const decision = selectAgentRunAcceptedRecovery(recovery.join, record.requestDeliveryId);
      return decision.kind === "retained-active"
        ? Promise.resolve(Result.ok(undefined))
        : runner.resumeAcceptedDelivery(
            record,
            decision.kind === "resume" ? decision.head : undefined,
          );
    },
    {
      ...(input.only ? { only: input.only } : {}),
      terminalRecovery: (record) => {
        const decision = selectAgentRunAcceptedRecovery(recovery.join, record.requestDeliveryId);
        if (decision.kind !== "terminal") return undefined;
        return {
          outcome: decision.outcome,
          ...(decision.finalReplayDeadline === undefined
            ? {}
            : { finalReplayDeadline: decision.finalReplayDeadline }),
        };
      },
      prepareTerminalRecovery: (record) =>
        Promise.resolve(runner.discardPausedRecoveredDelivery(record.requestDeliveryId)),
    },
  );
  if (accepted.isErr()) return Result.err(accepted.error);
  // One bad record must not keep Core down. It stays accepted, and the maintenance tries it again.
  for (const failure of accepted.value.failures) {
    logger.error("Accepted request recovery skipped a record", {
      requestDeliveryId: failure.requestDeliveryId,
      error: safeRuntimeErrorText(failure.error, "Opaque recovery failure"),
    });
  }
  if (!recovery.journal) return Result.ok(undefined);

  const removedRunIds = removeFullyReconciledAgentRunTerminalHeads({
    heads: recovery.join.heads,
    requestDeliveryStore: input.requestDeliveryStore,
    journal: recovery.journal,
  });
  for (const requestDeliveryId of removedRunIds) {
    const releaseError = input.transcriptStore
      .releaseAgentRunCheckpointBlobs({ requestDeliveryId })
      .match({ ok: () => null, err: (error) => error });
    if (!releaseError) continue;
    logger.warn(
      "Agent run checkpoint blob reference cleanup deferred",
      formatTaggedErrorForLog(releaseError),
    );
  }
  return Result.ok(undefined);
}
