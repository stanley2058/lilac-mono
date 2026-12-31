import type { BlobStore } from "@stanley2058/lilac-blob-storage";
import type { createCoreRequestDelivery } from "@stanley2058/lilac-request-delivery";
import type { SqliteTranscriptStore } from "@stanley2058/lilac-transcript/transcript-store";
import { formatTaggedErrorForLog, isPanic } from "@stanley2058/lilac-utils";
import { projectRuntimeError } from "@stanley2058/lilac-utils/runtime-error-format";
import type { DurableWorkflowStore } from "@stanley2058/lilac-workflow/durable-workflow-store";
import { maintainWorkflowArtifactPublications } from "@stanley2058/lilac-workflow/workflow-artifact-store";
import type { RequestPipeline } from "./request-pipeline";

const CORE_REQUEST_DELIVERY_MAINTENANCE_INTERVAL_MS = 60_000;
/**
 * Redis delivers what waited through a pause of Core within this time. Only its record or receipt tells that an event
 * was handled before the pause, however long that was.
 */
const REDELIVERY_AFTER_PAUSE_MS = 5 * 60_000;

export type RequestDeliveryMaintenance = {
  /** Starts no further pass, and waits for the current one. */
  stop(): Promise<void>;
};

/** A stop closes the stores while a pass can still be due, so every pass asks for them again. */
export type RequestDeliveryMaintenanceStores = {
  readonly blobStore: () => BlobStore | null;
  readonly transcriptStore: () => SqliteTranscriptStore | null;
  readonly workflowStore: () => DurableWorkflowStore | null;
};

type MaintenanceInput = {
  readonly pipeline: Pick<RequestPipeline, "native" | "resources" | "liveParents">;
  readonly stores: RequestDeliveryMaintenanceStores;
  readonly requestDelivery: Pick<
    ReturnType<typeof createCoreRequestDelivery>["coordinator"],
    "maintain"
  >;
  readonly recoverUnheldRuns: () => Promise<void>;
  readonly sweepRequestedSecrets?: () => Promise<void>;
  readonly maintainMcpFiles?: () => Promise<void>;
  readonly logger: {
    warn(message: string, context?: Readonly<Record<string, unknown>>): void;
    error(message: string, context?: Readonly<Record<string, unknown>>): void;
  };
  readonly reportFatalError: (error: Error) => void;
};

async function maintainOnce(
  input: MaintenanceInput,
  now: number,
  keepExpired: boolean,
): Promise<void> {
  const { logger, pipeline, stores } = input;
  const activeBlobStore = stores.blobStore();
  await input.recoverUnheldRuns();
  await input.sweepRequestedSecrets?.();
  const nativeMaintenance = await pipeline.native?.maintain();
  nativeMaintenance?.match({
    ok: () => undefined,
    err: (error) => logger.warn("Native surface maintenance deferred", { error: error.message }),
  });
  await input.maintainMcpFiles?.();
  const maintainedParents = await pipeline.liveParents?.maintain();
  maintainedParents?.match({
    ok: () => undefined,
    err: (error) =>
      logger.warn("Live-parent orphan reconciliation deferred", formatTaggedErrorForLog(error)),
  });
  const directSessionIds = pipeline.native?.listDirectSessionIds().match({
    ok: (ids) => ids,
    err: (error) => {
      logger.warn("Direct message transcript expiry deferred", formatTaggedErrorForLog(error));
      return [];
    },
  });
  stores.transcriptStore()?.applyRetention(Date.now(), directSessionIds);
  const transcriptStore = stores.transcriptStore();
  const workflowStore = stores.workflowStore();
  const [
    maintained,
    maintainedBlobs,
    maintainedResources,
    maintainedTranscriptBlobs,
    maintainedWorkflowArtifacts,
  ] = await Promise.all([
    input.requestDelivery.maintain({ now, keepExpired }),
    activeBlobStore ? activeBlobStore.maintain() : Promise.resolve(null),
    pipeline.resources?.maintain({ limit: 64 }) ?? Promise.resolve(null),
    activeBlobStore && transcriptStore
      ? transcriptStore.maintainCoreOwnedBlobs({
          blobStore: activeBlobStore,
          limit: 64,
        })
      : Promise.resolve(null),
    activeBlobStore && workflowStore
      ? maintainWorkflowArtifactPublications({
          blobStore: activeBlobStore,
          workflowStore,
          limit: 64,
        })
      : Promise.resolve(null),
  ]);
  maintained.match({
    err: (error) =>
      logger.error("Core request delivery maintenance failed", {
        ...formatTaggedErrorForLog(error),
      }),
    ok: (summary) => {
      if (summary.failures.length === 0) return;
      logger.warn(
        "Core request delivery maintenance completed with deletion failures",
        formatTaggedErrorForLog(summary.failures[0]!),
      );
    },
  });
  maintainedWorkflowArtifacts?.match({
    ok: () => undefined,
    err: (error) =>
      logger.warn(
        "Workflow artifact publication recovery deferred",
        formatTaggedErrorForLog(error),
      ),
  });
  maintainedBlobs?.match({
    err: (error) =>
      logger.error("Core blob storage maintenance failed", {
        ...formatTaggedErrorForLog(error),
      }),
    ok: () => undefined,
  });
  maintainedResources?.match({
    err: (error) =>
      logger.error("Core resource maintenance failed", {
        ...formatTaggedErrorForLog(error),
      }),
    ok: (summary) => {
      if (summary.failed === 0) return;
      logger.warn("Core resource maintenance completed with blob deletion failures", {
        failed: summary.failed,
        inspected: summary.inspected,
      });
    },
  });
  maintainedTranscriptBlobs?.match({
    err: (error) =>
      logger.error("Core transcript blob maintenance failed", {
        errorTag: error.name,
        errorMessage: error.message,
      }),
    ok: (summary) => {
      if (summary.failed === 0) return;
      logger.warn("Core transcript blob maintenance completed with deletion failures", {
        failed: summary.failed,
        inspected: summary.inspected,
      });
    },
  });
  stores
    .transcriptStore()
    ?.reclaimFreePages()
    .match({
      ok: () => undefined,
      err: (error) =>
        logger.warn("Core transcript space was not reclaimed", formatTaggedErrorForLog(error)),
    });
}

/** Cleans up once a minute. A pass that is due while the last one still runs is skipped. */
export function startRequestDeliveryMaintenance(
  input: MaintenanceInput,
): RequestDeliveryMaintenance {
  const { logger, reportFatalError } = input;
  let operation: Promise<void> | null = null;
  let tickedAt = Date.now();
  let resumedAt = tickedAt;

  function runDetached(): void {
    const now = Date.now();
    if (now - tickedAt > 2 * CORE_REQUEST_DELIVERY_MAINTENANCE_INTERVAL_MS) resumedAt = now;
    tickedAt = now;
    if (operation) return;
    const keepExpired = now - resumedAt < REDELIVERY_AFTER_PAUSE_MS;
    const cycle = Promise.resolve().then(() => maintainOnce(input, now, keepExpired));
    const supervision = Promise.allSettled([cycle]).then(([settled]) => {
      if (settled.status !== "rejected") return;
      const failure = projectRuntimeError(
        settled.reason,
        "Detached Core request delivery maintenance failed",
      );
      if (isPanic(failure)) {
        reportFatalError(failure);
        return;
      }
      logger.error("Detached Core request delivery maintenance failed");
    });
    operation = supervision;
    void supervision.then(() => {
      if (operation === supervision) operation = null;
    });
  }

  const timer = setInterval(runDetached, CORE_REQUEST_DELIVERY_MAINTENANCE_INTERVAL_MS);
  timer.unref?.();

  return {
    async stop() {
      clearInterval(timer);
      await operation;
    },
  };
}
