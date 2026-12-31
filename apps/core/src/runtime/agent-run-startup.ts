import { formatTaggedErrorForLog } from "@stanley2058/lilac-utils";
import {
  captureRuntimeError,
  safeRuntimeErrorText,
} from "@stanley2058/lilac-utils/runtime-error-format";
import type { createCoreRequestDelivery } from "@stanley2058/lilac-request-delivery";
import type {
  AgentRunRecoveryHead,
  SqliteAgentRunJournal,
} from "@stanley2058/lilac-request-delivery/agent-run-journal";
import type { SqliteTranscriptStore } from "@stanley2058/lilac-transcript/transcript-store";
import { Result, TaggedError, type Result as ResultType } from "better-result";
import type { startBusAgentRunner } from "../surface/bridge/bus-agent-runner";
import {
  type AgentRunRecoveryJoin,
  emptyAgentRunRecoveryJoin,
  joinAgentRunRecoveryHeads,
  recoverAgentRunCheckpointBlobReferences,
  removeFullyReconciledAgentRunTerminalHeads,
  selectAgentRunAcceptedRecovery,
} from "./agent-run-recovery";

type CoreRequestDelivery = ReturnType<typeof createCoreRequestDelivery>;
type AgentRunner = Awaited<ReturnType<typeof startBusAgentRunner>>;
type LogContext = Readonly<Record<string, unknown>>;
type AgentRunStartupLogger = {
  warn(message: string, context: LogContext): void;
  error(message: string, context: LogContext): void;
};

export type AgentRunStartupRecovery = {
  /** `null` when the journal is off for this boot. A journal that this function gives up is closed. */
  readonly journal: SqliteAgentRunJournal | null;
  readonly join: AgentRunRecoveryJoin;
};

type AgentRunRecoveryLoad = {
  readonly journal: SqliteAgentRunJournal | null;
  readonly heads: readonly AgentRunRecoveryHead[];
};

function disableJournal(journal: SqliteAgentRunJournal): AgentRunStartupRecovery {
  Result.try({ try: () => journal.close(), catch: captureRuntimeError });
  return { journal: null, join: emptyAgentRunRecoveryJoin() };
}

function blobFailureForLog(error: Error, fallback: { errorTag: string; errorMessage: string }) {
  return TaggedError.is(error) ? formatTaggedErrorForLog(error) : fallback;
}

function loadHeads(
  journal: SqliteAgentRunJournal,
  logger: AgentRunStartupLogger,
): AgentRunRecoveryLoad {
  return journal.loadRecoveryHeads().match<AgentRunRecoveryLoad>({
    ok: ({ heads, resets }) => {
      for (const reset of resets) {
        logger.warn("Agent run journal progress reset", {
          scope: reset.scope,
          ...(reset.runId ? { requestDeliveryId: reset.runId } : {}),
          reason: reset.reason,
          errorTag: reset.errorName,
        });
      }
      return { journal, heads };
    },
    err: (error) => {
      logger.warn("Agent run journal recovery reset for this boot", {
        ...formatTaggedErrorForLog(error),
      });
      return journal.resetAll().match<AgentRunRecoveryLoad>({
        ok: () => ({ journal, heads: [] }),
        err: (resetFailure) => {
          logger.warn("Agent run journal disabled after reset failure", {
            ...formatTaggedErrorForLog(resetFailure),
          });
          return { journal: disableJournal(journal).journal, heads: [] };
        },
      });
    },
  });
}

function reconcileCheckpointBlobs(input: {
  readonly journal: SqliteAgentRunJournal;
  readonly join: AgentRunRecoveryJoin;
  readonly transcriptStore: SqliteTranscriptStore;
  readonly logger: AgentRunStartupLogger;
}): AgentRunStartupRecovery {
  const { journal, join, transcriptStore, logger } = input;
  const decision = recoverAgentRunCheckpointBlobReferences({
    heads: join.heads,
    reconcile: (checkpoints) => transcriptStore.reconcileAgentRunCheckpointBlobs(checkpoints),
    resetAll: () => journal.resetAll(),
  });
  if (decision.kind === "retained") return { journal, join };

  logger.warn(
    "Agent run journal recovery reset after blob reference failure",
    blobFailureForLog(decision.reconciliationError, {
      errorTag: "CoreOwnedBlobIntegrityError",
      errorMessage: "Agent run checkpoint blob reference reconciliation failed",
    }),
  );
  if (decision.kind === "disabled") {
    logger.warn(
      "Agent run journal disabled after blob reference reset failure",
      blobFailureForLog(decision.resetError, {
        errorTag: "AgentRunJournalSqliteFailure",
        errorMessage: "Agent run journal reset failed",
      }),
    );
    return disableJournal(journal);
  }
  if (decision.cleanupError) {
    logger.warn(
      "Agent run checkpoint blob reference cleanup deferred",
      blobFailureForLog(decision.cleanupError, {
        errorTag: "CoreOwnedBlobIntegrityError",
        errorMessage: "Agent run checkpoint blob reference cleanup failed",
      }),
    );
  }
  return { journal, join: emptyAgentRunRecoveryJoin() };
}

/** Decides what the previous life left to resume. Runs before the agent runner starts. */
export function loadAgentRunStartupRecovery(input: {
  readonly journal: SqliteAgentRunJournal | null;
  readonly requestDeliveryStore: CoreRequestDelivery["store"];
  readonly transcriptStore: SqliteTranscriptStore;
  readonly workflowAuthority?: Parameters<typeof joinAgentRunRecoveryHeads>[0]["workflowAuthority"];
  readonly logger: AgentRunStartupLogger;
}): AgentRunStartupRecovery {
  if (!input.journal) return { journal: null, join: emptyAgentRunRecoveryJoin() };
  const { journal, heads } = loadHeads(input.journal, input.logger);
  if (!journal) return { journal: null, join: emptyAgentRunRecoveryJoin() };

  const join = joinAgentRunRecoveryHeads({
    heads,
    requestDeliveryStore: input.requestDeliveryStore,
    journal,
    ...(input.workflowAuthority ? { workflowAuthority: input.workflowAuthority } : {}),
    logger: input.logger,
  });
  if (join.journalResetFailure) {
    input.logger.warn("Agent run journal disabled after startup run reset failure", {
      ...formatTaggedErrorForLog(join.journalResetFailure),
    });
    return disableJournal(journal);
  }
  return reconcileCheckpointBlobs({
    journal,
    join,
    transcriptStore: input.transcriptStore,
    logger: input.logger,
  });
}

/** Hands every accepted request to the paused runner, or ends it if its run already ended. */
export async function resumeAcceptedAgentRuns(input: {
  readonly recovery: AgentRunStartupRecovery;
  readonly runner: Pick<AgentRunner, "resumeAcceptedDelivery" | "discardPausedRecoveredDelivery">;
  readonly requestDelivery: CoreRequestDelivery["coordinator"];
  readonly requestDeliveryStore: CoreRequestDelivery["store"];
  readonly transcriptStore: SqliteTranscriptStore;
  readonly logger: AgentRunStartupLogger;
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
  // One bad record must not keep Core down; it stays accepted for the next start.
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
