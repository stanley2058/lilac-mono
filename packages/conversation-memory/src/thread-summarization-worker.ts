import {
  createLogger,
  formatTaggedErrorForLog,
  getCoreConfig,
  isPanic,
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

export async function runThreadSummarizationWorkerOperation(
  run: () => Promise<void>,
): Promise<ResultType<void, ThreadSummarizationWorkerOperationFailed>> {
  const [settled] = await Promise.allSettled([run()]);
  if (settled.status === "fulfilled") return Result.ok(undefined);
  const failure = captureThreadSummarizationWorkerOperationFailure(settled.reason);
  if (Panic.is(failure)) throw failure;
  return Result.err(failure);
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
  const run = async () => {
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
  };
  const operation = await runThreadSummarizationWorkerOperation(() =>
    run().finally(() => {
      store?.close();
      surfaceStore?.close();
    }),
  );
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
