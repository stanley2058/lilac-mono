import { Result, type Result as ResultType } from "better-result";
import {
  deriveSubagentIdleTimeoutMs,
  type CoreConfig,
  type createLogger,
} from "@stanley2058/lilac-utils";
import { captureError } from "@stanley2058/lilac-utils/error-capture";
import { preserveToolPanic } from "@stanley2058/lilac-utils/tool-result-adapters";
import {
  isTemporaryWorkflowStoreFailure,
  type DurableWorkflowStore,
} from "@stanley2058/lilac-workflow/durable-workflow-store";
import { subagentFollowUpRegistration } from "@stanley2058/lilac-workflow/subagent-follow-up";
import type { WorkflowSubagentDispatcher } from "@stanley2058/lilac-workflow/workflow-subagent-dispatcher";
import { parseRequestControlFromRaw } from "./raw";
import type { Enqueued } from "./session-queue";

/**
 * `failed`: no subagent reads the message, and its sender is told unless its run cannot be read. `unstored`: the store
 * refuses both for now, so the message has to be kept and tried again.
 */
export type MissedSteerOutcome = "started" | "skipped" | "failed" | "unstored";

const RETRY_DELAYS_MS = [100, 1_000] as const;

type MissedSteerInput = {
  readonly store: DurableWorkflowStore | undefined;
  readonly dispatcher: WorkflowSubagentDispatcher | undefined;
  readonly config: CoreConfig;
  readonly logger: Pick<ReturnType<typeof createLogger>, "info" | "warn" | "error">;
};

/** Sends a steer that has missed the run of its subagent to a new run in the same conversation. */
export async function continueMissedSteer(
  { store, dispatcher, config, logger }: MissedSteerInput,
  entry: Enqueued,
): Promise<MissedSteerOutcome> {
  const sender = parseRequestControlFromRaw(entry.raw).autoFollowUp;
  if (!store || !dispatcher || !sender) return "skipped";
  const requestDeliveryId = entry.requestDeliveryId ?? crypto.randomUUID();
  const context = { requestId: entry.requestId, sessionId: entry.sessionId, requestDeliveryId };
  const task = entry.storedMessages
    .flatMap((message) => {
      if (typeof message.content === "string") return [message.content];
      return message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
    })
    .join("\n\n");

  const attempt = (): Promise<ResultType<MissedSteerOutcome, Error>> =>
    Result.gen(async function* () {
      const operation = yield* store.getOperationByRequestId(entry.requestId);
      const run = operation ? yield* store.getRun(operation.runId) : null;
      const revision = run ? yield* store.getRevision(run.revisionId) : null;
      if (!run || !revision || !task.trim()) return Result.ok("failed" as const);
      const policy = yield* store.getWorkflowRequestDispatchPolicy(entry.requestId);
      const registration = subagentFollowUpRegistration({
        run,
        revision,
        policy,
        task,
        idleTimeoutMs: deriveSubagentIdleTimeoutMs(config.agent.idleTimeoutMs),
        config,
        sender,
      });
      const started = registration
        ? await Result.tryPromise({
            try: () => dispatcher.delegate(registration, { requestDeliveryId }),
            catch: captureError,
          })
        : null;
      const refusal = started?.match({
        ok: (handle) => {
          logger.info("sent a missed subagent steer as a follow-up", {
            ...context,
            followUpRunId: handle.runId,
          });
          return null;
        },
        err: ({ cause }) => {
          preserveToolPanic(cause);
          return cause.message;
        },
      });
      if (refusal === null) return Result.ok("started" as const);
      logger.error("could not send a missed subagent steer as a follow-up", {
        ...context,
        reason: refusal,
      });
      const reported = yield* dispatcher.reportUndelivered({
        endedRun: run,
        revision,
        sender,
        requestDeliveryId,
        task,
        detail: `The subagent ended before it could read this message, and it could not start again: ${task}`,
      });
      return Result.ok(reported === "continued" ? ("started" as const) : ("failed" as const));
    });

  const attemptWith = async (retries: readonly number[]): Promise<MissedSteerOutcome> => {
    const outcome = await attempt();
    return outcome.match<MissedSteerOutcome | Promise<MissedSteerOutcome>>({
      ok: (value) => value,
      err: async (error) => {
        if (!isTemporaryWorkflowStoreFailure(error)) {
          logger.error("a missed subagent steer is lost", { ...context, reason: error.message });
          return "failed";
        }
        const [delayMs, ...later] = retries;
        if (delayMs === undefined) {
          logger.warn("a missed subagent steer waits for the store", {
            ...context,
            reason: error.message,
          });
          return "unstored";
        }
        await Bun.sleep(delayMs);
        return attemptWith(later);
      },
    });
  };
  return attemptWith(RETRY_DELAYS_MS);
}
