import { OUTPUT_STREAM_TTL_SECONDS } from "@stanley2058/lilac-event-bus";
import { NativeStoreFailure } from "@stanley2058/lilac-native-store/errors";
import {
  RequestDeliveryCodecFailure,
  RequestDeliveryConflict,
  RequestDeliveryInvalidTransition,
  RequestDeliveryNotFound,
  type RequestDeliveryTerminalOutcome,
} from "@stanley2058/lilac-request-delivery";
import type { AgentRunJournal } from "@stanley2058/lilac-request-delivery/agent-run-journal";
import { formatBridgeTaggedErrorForLog } from "@stanley2058/lilac-surface-contracts/bridge-log";
import type { createLogger } from "@stanley2058/lilac-utils";
import { RetryBudget, type RetryClock } from "@stanley2058/lilac-utils/retry-temporary";
import { Result, type Result as ResultType } from "better-result";
import type { BusAgentRunnerRequestDelivery } from "../bus-agent-runner";
import type { AgentRunnerRetainedRequestDelivery } from "./session-queue";

/** All that has to be stored before a request counts as ended. */
export type RequestEnd = {
  readonly requestId: string;
  readonly sessionId: string;
  readonly requestDeliveryId?: string;
  readonly outcome: RequestDeliveryTerminalOutcome;
  /** The input that the request had taken. It is read while the end is stored, because a cancel can still join a run. */
  readonly retained?: Iterable<AgentRunnerRetainedRequestDelivery>;
  readonly finalReplayDeadline?: number;
  readonly settleNative?: () => Promise<ResultType<void, Error>>;
  /** Runs once, after the attempt that stores the end. */
  readonly onStored?: () => void;
};

/** Another attempt gives the same answer: the request has ended already, or its record cannot be read. */
export function isRefusedEnd(error: Error): boolean {
  if (NativeStoreFailure.is(error)) return error.code !== "sqlite";
  return (
    RequestDeliveryConflict.is(error) ||
    RequestDeliveryNotFound.is(error) ||
    RequestDeliveryInvalidTransition.is(error) ||
    RequestDeliveryCodecFailure.is(error)
  );
}

/** The one place that ends requests. It repeats what the stores do not take, for as long as the runner lives. */
export function createRequestEnds(context: {
  readonly requestDelivery: Pick<BusAgentRunnerRequestDelivery, "terminalize"> | undefined;
  readonly journal: () => Pick<AgentRunJournal, "removeReconciled"> | null;
  /** Stores what the relay needs to come back to the answer. */
  readonly storeAnswerRun: (requestId: string) => ResultType<void, Error>;
  readonly releaseRunCheckpointBlobs: (input: {
    readonly requestDeliveryId: string;
    readonly requestId: string;
    readonly sessionId: string;
  }) => void;
  readonly onRequestSettled?: (requestDeliveryId: string) => void;
  readonly supervise: (operation: Promise<void>) => void;
  readonly logger: ReturnType<typeof createLogger>;
  readonly clock?: RetryClock;
}) {
  const { logger } = context;
  const unstored = new Set<RequestEnd>();
  const repetition = new RetryBudget(context.clock, Number.POSITIVE_INFINITY);

  async function endDelivery(
    end: RequestEnd,
    requestDeliveryId: string,
    outcome: RequestDeliveryTerminalOutcome,
  ): Promise<ResultType<void, Error>> {
    const { requestDelivery } = context;
    if (!requestDelivery) return Result.ok(undefined);
    const write = (finalReplayDeadline: number | undefined) =>
      requestDelivery.terminalize({
        requestDeliveryId,
        outcome,
        transportCommitRequired: true,
        ...(finalReplayDeadline === undefined ? {} : { finalReplayDeadline }),
      });
    const written = await write(end.finalReplayDeadline);
    // The store also refuses to end a request that has attachments and no deadline, for example because it
    // failed before its answer. Redis can still have events that name them.
    const mayNeedDeadline =
      end.finalReplayDeadline === undefined &&
      written.match({ ok: () => false, err: (error) => RequestDeliveryConflict.is(error) });
    const ended = mayNeedDeadline
      ? await write(Date.now() + OUTPUT_STREAM_TTL_SECONDS * 1_000)
      : written;
    return ended.map(() => undefined);
  }

  /** A write that the store refuses for good counts as done, so that the others follow. */
  function orRefused(
    end: RequestEnd,
    requestDeliveryId: string | undefined,
    written: ResultType<void, Error>,
  ): ResultType<void, Error> {
    return written.match<ResultType<void, Error>>({
      ok: () => Result.ok(undefined),
      err: (error) => {
        if (!isRefusedEnd(error)) return Result.err(error);
        logger.warn(
          "request was already ended",
          formatBridgeTaggedErrorForLog(error, {
            requestId: end.requestId,
            sessionId: end.sessionId,
            requestDeliveryId,
          }),
        );
        return Result.ok(undefined);
      },
    });
  }

  /** Tries each write once, and stops at the first that fails. Repeating a stored one changes nothing. */
  async function store(end: RequestEnd): Promise<ResultType<void, Error>> {
    const { requestDeliveryId, requestId, sessionId } = end;
    return Result.gen(async function* () {
      yield* context.storeAnswerRun(requestId);
      for (const delivery of deliveriesOf(end)) {
        const id = delivery.requestDeliveryId;
        yield* orRefused(end, id, await endDelivery(end, id, delivery.outcome));
      }
      if (requestDeliveryId) {
        const journal = context.journal();
        if (journal) yield* journal.removeReconciled(requestDeliveryId);
        if (journal) context.releaseRunCheckpointBlobs({ requestDeliveryId, requestId, sessionId });
      }
      if (end.settleNative) yield* orRefused(end, requestDeliveryId, await end.settleNative());
      return Result.ok(undefined);
    });
  }

  async function attempt(end: RequestEnd): Promise<boolean> {
    const stored = await store(end);
    return stored.match({
      ok: () => {
        unstored.delete(end);
        end.onStored?.();
        return true;
      },
      err: (error) => {
        logger.error(
          "request end could not be stored",
          formatBridgeTaggedErrorForLog(error, {
            requestId: end.requestId,
            sessionId: end.sessionId,
            requestDeliveryId: end.requestDeliveryId,
          }),
        );
        return false;
      },
    });
  }

  async function repeat(end: RequestEnd): Promise<void> {
    const budget = repetition.fork();
    while (await budget.wait(0)) {
      if (await attempt(end)) return;
    }
  }

  return {
    store,
    /**
     * Resolves after the first attempt and tells whether it stored the end, so that the session goes on. The request is
     * held until its end is stored.
     */
    async end(end: RequestEnd): Promise<boolean> {
      unstored.add(end);
      const isStored = await attempt(end);
      for (const { requestDeliveryId } of deliveriesOf(end))
        context.onRequestSettled?.(requestDeliveryId);
      if (!isStored) context.supervise(repeat(end));
      return isStored;
    },
    holds: (requestDeliveryId: string): boolean =>
      [...unstored].some((end) =>
        [...deliveriesOf(end)].some((delivery) => delivery.requestDeliveryId === requestDeliveryId),
      ),
    /** The next start ends what is left. */
    stopRepeating: (): void => repetition.cancel(),
  };
}

function* deliveriesOf(end: RequestEnd): Generator<AgentRunnerRetainedRequestDelivery> {
  const { requestDeliveryId, outcome, retained } = end;
  if (requestDeliveryId) yield { requestDeliveryId, outcome };
  if (retained) yield* retained;
}
