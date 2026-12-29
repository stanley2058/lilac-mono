import { formatTaggedErrorForLog } from "@stanley2058/lilac-utils";
import { isPanic, type Panic } from "better-result";

import type { PreparedPublicationRecoverySummary, RequestDeliveryCoordinator } from "./coordinator";
import type {
  CoreAcceptedRequestWork,
  CorePreparedRequestEnvelope,
  CoreRequestOutputMetadata,
} from "./core-integration";
import type { RequestDeliveryPublisher } from "./types";

const RETRY_INTERVAL_MS = 5_000;
const RECHECK_PUBLISHED_AFTER_MS = 30_000;

type LogContext = Readonly<Record<string, unknown>>;

export type RequestPublicationRetry = {
  /** Starts no further publication, and waits for the current one until the deadline. */
  stop(input: { readonly deadlineMs: number }): Promise<void>;
};

/**
 * Publishes prepared requests that a refused, lost or late publication left without an entry in Redis. The
 * next pass starts an interval after the last one ended, so passes never overlap.
 */
export function startRequestPublicationRetry(input: {
  readonly coordinator: Pick<
    RequestDeliveryCoordinator<
      CorePreparedRequestEnvelope,
      CoreAcceptedRequestWork,
      CoreRequestOutputMetadata
    >,
    "recoverPreparedPublications"
  >;
  readonly publisher: RequestDeliveryPublisher<CorePreparedRequestEnvelope>;
  readonly logger: {
    info(message: string, context: LogContext): void;
    warn(message: string, context: LogContext): void;
    error(message: string, context: LogContext): void;
  };
  readonly reportFatalPanic: (panic: Panic) => void;
}): RequestPublicationRetry {
  const stopping = new AbortController();
  let current: Promise<void> = Promise.resolve();
  let failing = false;

  function report({ published, failures }: PreparedPublicationRecoverySummary): void {
    if (published > 0)
      input.logger.info("Published requests that were still waiting", { published });
    const failure = failures[0];
    // One line for each outage, not one for each pass.
    if (failure && !failing) {
      input.logger.warn("Requests wait for their publication", {
        failures: failures.length,
        errorTag: failure.name,
        errorMessage: failure.message,
      });
    }
    failing = failure !== undefined;
  }

  async function pass(): Promise<void> {
    const recovered = await input.coordinator.recoverPreparedPublications(input.publisher, {
      unpublishedOnly: true,
      recheckPublishedAfterMs: RECHECK_PUBLISHED_AFTER_MS,
      signal: stopping.signal,
    });
    recovered.match({
      ok: report,
      err: (error) =>
        input.logger.error("Request publication retry failed", formatTaggedErrorForLog(error)),
    });
  }

  async function run(): Promise<void> {
    const [settled] = await Promise.allSettled([pass()]);
    if (settled.status === "rejected") {
      if (isPanic(settled.reason)) return input.reportFatalPanic(settled.reason);
      input.logger.error("Request publication retry failed", { errorTag: "UnexpectedRejection" });
    }
    if (!stopping.signal.aborted) schedule();
  }

  let timer: ReturnType<typeof setTimeout>;
  function schedule(): void {
    timer = setTimeout(() => {
      current = run();
    }, RETRY_INTERVAL_MS);
    timer.unref?.();
  }
  schedule();

  return {
    async stop({ deadlineMs }) {
      stopping.abort();
      clearTimeout(timer);
      const deadline = Promise.withResolvers<void>();
      const waiting = setTimeout(deadline.resolve, deadlineMs);
      await Promise.race([current, deadline.promise]).finally(() => clearTimeout(waiting));
    },
  };
}
