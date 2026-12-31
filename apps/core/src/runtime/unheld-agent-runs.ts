import { formatTaggedErrorForLog } from "@stanley2058/lilac-utils";
import {
  readDamagedCoreRequest,
  type createCoreRequestDelivery,
} from "@stanley2058/lilac-request-delivery";
import type { SqliteAgentRunJournal } from "@stanley2058/lilac-request-delivery/agent-run-journal";
import type { startBusAgentRunner } from "../surface/bridge/bus-agent-runner";
import { loadUnheldRunRecovery, resumeAcceptedAgentRuns } from "./agent-run-startup";

const LONGEST_WAIT_PASSES = 60;

type UnheldAgentRunsInput = {
  /** `null` when this Core keeps no journal. */
  readonly journal: SqliteAgentRunJournal | null;
  readonly requestDelivery: ReturnType<typeof createCoreRequestDelivery>;
  readonly runner: Pick<
    Awaited<ReturnType<typeof startBusAgentRunner>>,
    | "unheldDeliveries"
    | "resumeAcceptedDelivery"
    | "discardPausedRecoveredDelivery"
    | "endDamagedRequest"
  >;
  readonly transcriptStore: Parameters<typeof resumeAcceptedAgentRuns>[0]["transcriptStore"];
  readonly workflowAuthority?: Parameters<typeof loadUnheldRunRecovery>[0]["workflowAuthority"];
  readonly logger: Parameters<typeof resumeAcceptedAgentRuns>[0]["logger"];
};

/**
 * Ends or resumes the accepted requests that nobody works on, as a start does. A request counts only when nobody
 * held it in the pass before either, and waits longer after each time that it was taken up in vain. A request whose
 * record is damaged ends, also before it was accepted.
 */
export function createUnheldRunRecovery(input: UnheldAgentRunsInput): () => Promise<void> {
  const { logger, requestDelivery, runner } = input;
  let unheldBefore: ReadonlySet<string> = new Set();
  const waits = new Map<string, { readonly passes: number; left: number }>();

  function isDue(requestDeliveryId: string): boolean {
    const wait = waits.get(requestDeliveryId);
    if (wait) wait.left -= 1;
    return unheldBefore.has(requestDeliveryId) && (wait?.left ?? 0) <= 0;
  }

  return async function recoverUnheldRuns(): Promise<void> {
    const listed = requestDelivery.store.listAcceptedForRecovery({ limit: 1_000 });
    if (listed.isErr()) {
      logger.warn("Accepted requests could not be listed", formatTaggedErrorForLog(listed.error));
      return;
    }
    const accepted = listed.value.flatMap(({ requestDeliveryId, record }) =>
      record.match({
        ok: ({ work }) => [{ requestDeliveryId, sessionId: work.sessionId }],
        err: () => [],
      }),
    );
    const damaged = requestDelivery.store.listDamaged();
    if (damaged.isErr()) {
      logger.warn("Damaged requests could not be listed", formatTaggedErrorForLog(damaged.error));
      return;
    }
    const open = [
      ...accepted,
      ...damaged.value.map((request) => ({
        requestDeliveryId: request.requestDeliveryId,
        sessionId: readDamagedCoreRequest(request)?.headers.session_id ?? "",
      })),
    ];
    const known = new Set(open.map(({ requestDeliveryId }) => requestDeliveryId));
    for (const requestDeliveryId of waits.keys())
      if (!known.has(requestDeliveryId)) waits.delete(requestDeliveryId);

    const unheld = new Set(runner.unheldDeliveries(open));
    const due = new Set([...unheld].filter(isDue));
    unheldBefore = unheld;
    if (due.size === 0) return;

    const recovery = loadUnheldRunRecovery(
      { ...input, requestDeliveryStore: requestDelivery.store },
      unheld,
    );
    if (recovery.isErr()) {
      logger.warn("Agent run journal could not be read", formatTaggedErrorForLog(recovery.error));
      return;
    }
    for (const requestDeliveryId of due) {
      const passes = Math.min(
        (waits.get(requestDeliveryId)?.passes ?? 0) * 2 || 1,
        LONGEST_WAIT_PASSES,
      );
      waits.set(requestDeliveryId, { passes, left: passes });
      logger.warn("Request that nobody works on is taken up again", { requestDeliveryId });
    }
    for (const request of damaged.value) {
      if (!due.has(request.requestDeliveryId)) continue;
      const ended = await runner.endDamagedRequest(request);
      if (ended.isErr())
        logger.warn("Damaged request could not be ended", { error: ended.error.message });
    }
    const resumed = await resumeAcceptedAgentRuns({
      recovery: recovery.value,
      runner,
      requestDelivery: requestDelivery.coordinator,
      requestDeliveryStore: requestDelivery.store,
      transcriptStore: input.transcriptStore,
      logger,
      only: due,
    });
    if (resumed.isErr())
      logger.warn("Accepted requests could not be resumed", { error: resumed.error.message });
  };
}
