import {
  createLogger,
  formatTaggedErrorForLog,
  getCoreConfig,
  isPanic,
  opaqueErrorMessage,
} from "@stanley2058/lilac-utils";
import { Panic, Result, TaggedError, type Result as ResultType } from "better-result";

import { createConversationThreadEmbeddingAdapterResolver } from "./thread-embedding";
import { createSerialJobQueue } from "./thread-job-queue";
import {
  decodeThreadSummarizationParentMessage,
  type ThreadSummarizationHydrationResponse,
  type ThreadSummarizationWorkerMessage,
  type ThreadSummarizationWorkerRequest,
} from "./thread-summarization-worker-protocol";
import {
  ConversationThreadOperationFailed,
  ConversationThreadService,
  type ConversationThreadAttachmentHydrator,
} from "./thread-service";
import { ConversationThreadStore, describeThreadStoreFailure } from "./thread-store";
import {
  DEFAULT_SUMMARIZATION_WORKER_MAX_ISOLATE_BYTES,
  startWorkerMemoryWatchdog,
} from "./worker-memory-watchdog";
import { createDiscordEntityMapper } from "@stanley2058/lilac-discord-store/entity-mapper";
import { DiscordSurfaceStore } from "@stanley2058/lilac-discord-store/discord-surface-store";

const logger = createLogger({ module: "conversation-thread-worker-isolate" });
logger.debug("conversation thread summarization worker isolate booted");

export type ThreadSummarizationWorkerCleanup = {
  readonly label: "thread-store" | "surface-store";
  readonly close: () => void;
};

export type ThreadSummarizationWorkerCleanupFailure =
  | {
      readonly cleanup: ThreadSummarizationWorkerCleanup;
      readonly kind: "ordinary";
      readonly message: string;
    }
  | {
      readonly cleanup: ThreadSummarizationWorkerCleanup;
      readonly kind: "panic";
      readonly panic: Panic;
    };

export class ThreadSummarizationWorkerOperationFailed extends TaggedError(
  "ThreadSummarizationWorkerOperationFailed",
)<{ readonly message: string }> {}

export function captureThreadSummarizationWorkerOperationFailure<Cause>(
  cause: Cause,
): ThreadSummarizationWorkerOperationFailed | Panic {
  if (isPanic(cause)) return cause;
  if (ThreadSummarizationWorkerOperationFailed.is(cause)) return cause;
  const message = cause instanceof Error ? describeThreadStoreFailure(cause) : undefined;
  if (message) return new ThreadSummarizationWorkerOperationFailed({ message });
  return new Panic({
    message: "Conversation thread summarization worker defect",
    cause,
  });
}

export function captureThreadSummarizationWorkerCleanupFailure<Cause>(
  cause: Cause,
): ThreadSummarizationWorkerOperationFailed | Panic {
  if (isPanic(cause)) return cause;
  return new ThreadSummarizationWorkerOperationFailed({
    message: `Conversation thread summarization worker cleanup failed: ${opaqueErrorMessage(cause, "unknown cause")}`,
  });
}

export async function runThreadSummarizationWorkerOperation(params: {
  readonly run: () => Promise<void>;
  readonly cleanups: readonly ThreadSummarizationWorkerCleanup[];
  readonly onCleanupFailure: (failure: ThreadSummarizationWorkerCleanupFailure) => void;
}): Promise<ResultType<void, ThreadSummarizationWorkerOperationFailed>> {
  const [operationSettled] = await Promise.allSettled([params.run()]);
  const operationFailure =
    operationSettled.status === "rejected"
      ? captureThreadSummarizationWorkerOperationFailure(operationSettled.reason)
      : null;
  const operationPanic = operationFailure && Panic.is(operationFailure) ? operationFailure : null;
  const operationError = operationFailure && !Panic.is(operationFailure) ? operationFailure : null;
  let cleanupPanic: Panic | null = null;

  for (const cleanup of params.cleanups) {
    const [cleanupSettled] = await Promise.allSettled([Promise.resolve().then(cleanup.close)]);
    if (cleanupSettled.status === "fulfilled") continue;
    const failure = captureThreadSummarizationWorkerCleanupFailure(cleanupSettled.reason);
    if (Panic.is(failure)) {
      cleanupPanic ??= failure;
      params.onCleanupFailure({ cleanup, kind: "panic", panic: failure });
    } else {
      params.onCleanupFailure({ cleanup, kind: "ordinary", message: failure.message });
    }
  }

  if (operationPanic) throw operationPanic;
  if (cleanupPanic) throw cleanupPanic;
  if (operationError) return Result.err(operationError);
  return Result.ok(undefined);
}

function respond(response: ThreadSummarizationWorkerMessage): void {
  postMessage(response);
}

const pendingHydrations = new Map<
  string,
  {
    refs: Parameters<ConversationThreadAttachmentHydrator>[0]["refs"];
    resolve: (response: ThreadSummarizationHydrationResponse) => void;
  }
>();

const hydrateAttachments: ConversationThreadAttachmentHydrator = async ({ refs }) => {
  const id = crypto.randomUUID();
  const response = await new Promise<ThreadSummarizationHydrationResponse>((resolve) => {
    pendingHydrations.set(id, { refs, resolve });
    respond({ type: "hydrate-discord-attachments", id, refs: [...refs] });
  });
  const pendingRefs = refs;
  if (response.results.length !== pendingRefs.length) {
    return Result.err(
      new ConversationThreadOperationFailed({
        operation: "summarize-thread",
        message: "Attachment hydration returned an unexpected result count",
      }),
    );
  }
  const hydrated: Array<{
    ref: { surface?: "discord" | "native"; channelId: string; messageId: string };
    attachments: Array<{
      id?: string;
      data?: Uint8Array;
      url: string;
      filename?: string;
      mimeType?: string;
      size?: number;
    }>;
  }> = [];
  for (let index = 0; index < response.results.length; index += 1) {
    const result = response.results[index]!;
    const expected = pendingRefs[index]!;
    if (
      (result.ref.surface ?? "discord") !== (expected.surface ?? "discord") ||
      result.ref.channelId !== expected.channelId ||
      result.ref.messageId !== expected.messageId
    ) {
      return Result.err(
        new ConversationThreadOperationFailed({
          operation: "summarize-thread",
          message: "Attachment hydration returned mismatched message references",
        }),
      );
    }
    if (!result.ok) {
      return Result.err(
        new ConversationThreadOperationFailed({
          operation: "summarize-thread",
          message: result.error,
        }),
      );
    }
    hydrated.push({ ref: result.ref, attachments: result.attachments });
  }
  return Result.ok(hydrated);
};

async function runJob(request: ThreadSummarizationWorkerRequest): Promise<void> {
  const startedAt = Date.now();
  let store: ConversationThreadStore | null = null;
  let surfaceStore: DiscordSurfaceStore | null = null;
  const operation = await runThreadSummarizationWorkerOperation({
    async run() {
      const cfg = await getCoreConfig({ forceReload: true });
      const getEmbeddingAdapter = createConversationThreadEmbeddingAdapterResolver(() =>
        getCoreConfig(),
      );

      store = new ConversationThreadStore(request.searchDbPath, {
        surfaceDbPath: request.surfaceDbPath,
        nativeDbPath: request.nativeDbPath,
        mainAgentUserNames: [cfg.surface.discord.botName],
      });
      const entityMapper = request.surfaceDbPath
        ? (() => {
            surfaceStore = new DiscordSurfaceStore(request.surfaceDbPath);
            return createDiscordEntityMapper({ cfg, store: surfaceStore });
          })()
        : undefined;
      const service = new ConversationThreadService({
        store,
        getConfig: () => getCoreConfig(),
        getEmbeddingAdapter,
        entityMapper,
        attachmentHydrator: hydrateAttachments,
      });
      const result = await service.runSummarization({ ...request.input, jobId: request.id });
      respond({ id: request.id, ok: true, result });
    },
    cleanups: [
      { label: "thread-store", close: () => store?.close() },
      { label: "surface-store", close: () => surfaceStore?.close() },
    ],
    onCleanupFailure(failure) {
      if (failure.kind === "panic") {
        logger.error("conversation thread summarization worker cleanup panicked", {
          jobId: request.id,
          cleanup: failure.cleanup.label,
          ...formatTaggedErrorForLog(failure.panic),
        });
        return;
      }
      logger.error("conversation thread summarization worker cleanup failed", {
        jobId: request.id,
        cleanup: failure.cleanup.label,
        errorMessage: failure.message,
      });
    },
  });
  operation.match({
    ok: () => () => undefined,
    err: (error) => () => {
      logger.error("conversation thread summarization worker job failed", {
        jobId: request.id,
        durationMs: Date.now() - startedAt,
        ...formatTaggedErrorForLog(error),
      });
      respond({ id: request.id, ok: false, error: error.message });
    },
  })();
}

startWorkerMemoryWatchdog({
  workerName: "thread-summarization-worker",
  maxIsolateBytes: DEFAULT_SUMMARIZATION_WORKER_MAX_ISOLATE_BYTES,
  emit: (event) => respond(event),
});

const jobQueue = createSerialJobQueue<ThreadSummarizationWorkerRequest>({ run: runJob });

self.addEventListener("message", (event: MessageEvent<unknown>) => {
  const decoded = decodeThreadSummarizationParentMessage(event.data);
  decoded.match({
    err: () => {
      respond({ id: "unknown", ok: false, error: "invalid worker request" });
    },
    ok: (request) => {
      if ("type" in request) {
        const pending = pendingHydrations.get(request.id);
        if (!pending) {
          logger.warn("conversation thread hydration response had no pending request", {
            hydrationId: request.id,
          });
          return;
        }
        pendingHydrations.delete(request.id);
        pending.resolve(request);
        return;
      }
      jobQueue.enqueue(request);
    },
  });
});
