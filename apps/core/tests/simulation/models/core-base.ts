import path from "node:path";
import type { BlobStore } from "@stanley2058/lilac-blob-storage";
import type { LilacBus } from "@stanley2058/lilac-event-bus";
import type { SqliteTranscriptStore } from "@stanley2058/lilac-transcript/transcript-store";
import type { DurableWorkflowStore } from "@stanley2058/lilac-workflow/durable-workflow-store";
import type { Logger } from "@stanley2058/simple-module-logger";
import type { Panic } from "better-result";
import type { RequestPipelineParts } from "../../../src/runtime/request-pipeline-start";
import type { RequestPipelineReleases } from "../../../src/runtime/request-pipeline-stop";
import type { Generation } from "../engine/simulation";
import type { CoreProduction, Production, WorkflowProduction } from "../production";
import { connectSimulatedBus } from "./raw-bus";
import type { SimulatedRedis } from "./redis";

export const RUNNER_SUBSCRIPTION = "agent-runner";
export const ROUTER_SUBSCRIPTION = "router";
const UUID = /[0-9a-f]{8}-[0-9a-f-]{27}/u;

export type SimulatedCore = {
  readonly generation: Generation;
  readonly bus: LilacBus;
  readonly workflows: DurableWorkflowStore;
  /** Stops it as production does, also in the middle of its start. */
  readonly stop: (fatalError?: Error, hardDeadlineAtMs?: number) => Promise<void>;
};

type DeliveryOptions = Parameters<CoreProduction["bus"]["createCoreEventBusDeliveryOptions"]>[0];
type DeadLetter = Parameters<NonNullable<DeliveryOptions["settleDeadLetter"]>>[0];

/** What every life of Core has, whichever surfaces it serves: its databases, its bus, and how it starts and stops. */
export type CoreBase = ReturnType<typeof openCoreBase>;

export function openCoreBase(input: {
  readonly generation: Generation;
  readonly production: Production;
  readonly core: CoreProduction;
  readonly workflow: WorkflowProduction;
  readonly directory: string;
  /** The names of the files. */
  readonly databases: {
    readonly requests: string;
    readonly transcripts: string;
    readonly workflows: string;
  };
  readonly blobStore: BlobStore;
  readonly redis: SimulatedRedis;
  readonly redisOutages: boolean;
  readonly logger: Logger;
  readonly fatal: (error: Error) => void;
  readonly named: (text: string) => string;
  readonly onDeaf?: (topic: string, mode: string) => void;
  readonly onDeadLetter: (record: DeadLetter) => void;
}) {
  const { generation, production, core, workflow, directory, databases, blobStore } = input;
  const { logger, fatal } = input;
  const { eventBus } = production;
  const { delivery, order } = core;
  const dbPath = path.join(directory, databases.requests);
  const pipeline = order.pipeline.createRequestPipeline();
  /** Core closes a store when it stops, and a crash closes what is still open. */
  const closing = (store: { close(): void }): (() => Promise<void>) => {
    let open = true;
    const close = (): void => {
      if (open) store.close();
      open = false;
    };
    generation.onEnd(close);
    return async () => close();
  };

  const { store, coordinator } = delivery.createCoreRequestDelivery({ dbPath, blobStore });
  const closeDelivery = closing(store);
  const journal = new core.journal.SqliteAgentRunJournal({ dbPath });
  const closeJournal = closing(journal);
  let transcripts!: SqliteTranscriptStore;
  let workflows!: DurableWorkflowStore;
  order.stores.openCoreDurableStoresInStartupOrder({
    openTranscript: () => {
      transcripts = new core.transcripts.SqliteTranscriptStore(
        path.join(directory, databases.transcripts),
        undefined,
        undefined,
        { deferStartupRecovery: true },
      );
    },
    openWorkflow: () => {
      workflows = new workflow.store.DurableWorkflowStore(
        path.join(directory, databases.workflows),
      );
    },
  });
  const closeTranscripts = closing(transcripts);
  const closeWorkflows = closing(workflows);
  order.stores.recoverCoreDurableStores({ transcriptStore: transcripts, workflowStore: workflows });

  const deadLetters = delivery.createRequestDeadLetters({
    store,
    coordinator,
    runnerSubscriptionId: RUNNER_SUBSCRIPTION,
    logger,
  });
  const eventDeadLetters = core.eventDeadLetters.createDiscordEventDeadLetters({
    routerSubscriptionId: ROUTER_SUBSCRIPTION,
  });
  /** The request of each publication, because the ID of the publication itself is random. */
  const publications = new Map<string, string>();
  const connection = connectSimulatedBus({
    generation,
    redis: input.redis,
    eventBus,
    label: (id) => (publications.get(id) ?? "another request").replace(UUID, "uuid"),
    named: input.named,
    resend: input.redisOutages || "always",
    onDeaf: input.onDeaf,
  });
  const transportBus = eventBus.createLilacBus(
    connection.bus,
    core.bus.createCoreEventBusDeliveryOptions({
      redis: connection.redis,
      deadLetterEncryptionKey: new Uint8Array(32),
      evidenceBlobStore: blobStore,
      logger,
      reportFatalError: fatal,
      postCommitObserver: delivery.createRequestDeliveryPostCommitObserver({
        observeTransportCommit: (id, streamId) => coordinator.observeTransportCommit(id, streamId),
      }),
      settleDeadLetter(record, entry) {
        input.onDeadLetter(record);
        return record.source.topic === "evt.adapter"
          ? eventDeadLetters.settle(record)
          : deadLetters.settle(record, entry);
      },
    }),
  );
  const publisher = delivery.createLilacBusRequestDeliveryPublisher(transportBus);
  const engineBus = delivery.createDurableCoreRequestBus({ transportBus, coordinator, publisher });
  const repeats = new AbortController();
  const bus = eventBus.repeatPublications(engineBus, repeats.signal);

  let stopping = false;
  let isFullyStarted = false;
  let isRouterHealthy = true;
  /** The parts that need nothing of a surface. */
  const parts = {
    requestDelivery: { coordinator, store },
    publisher,
    deadLetters,
    blobStore,
    transcriptStore: transcripts,
    workflowStore: workflows,
    journal: () => journal,
    maintenance: {
      stores: {
        blobStore: () => blobStore,
        transcriptStore: () => transcripts,
        workflowStore: () => workflows,
      },
    },
    logger,
    requestDeliveryLogger: logger,
    subscriptionId: (name: string) => name,
    isStopping: () => stopping,
    markUnhealthy() {
      isRouterHealthy = false;
      isFullyStarted = false;
    },
    reportFatalError: fatal,
    createWaits: () => new workflow.waits.WorkflowWaitResolver({ bus, store: workflows }),
    createLiveParents: () =>
      new core.liveParents.WorkflowLiveParentBridge({
        bus,
        store: workflows,
        blobStore,
        subscriptionId: "live-parents",
        unfinishedRequestIds: () => store.listUnfinishedRequestIds(),
        reportFatalError: fatal,
      }),
  };
  const releases: RequestPipelineReleases = {
    "bus.close": async () => {
      const closed = await bus.close();
      if (closed.isErr()) throw closed.error;
    },
    "agentRunJournal.close": closeJournal,
    "requestDeliveryStore.close": closeDelivery,
    "durableWorkflowStore.close": closeWorkflows,
    "transcriptStore.close": closeTranscripts,
  };

  /** `stop` of create-core-runtime.ts. A fatal error and a start that fails can both ask for it. */
  const stopWith =
    (released: RequestPipelineReleases): SimulatedCore["stop"] =>
    async (fatalError, hardDeadlineAtMs) => {
      const pass = order.stop.selectCoreRuntimeStopPass({
        fullCleanupPending: pipeline.fullCleanupPending,
        hasResidualRouter: pipeline.residualRouter !== null,
      });
      if (pass === "none") return;
      const wasFullyStarted = isFullyStarted;
      isFullyStarted = false;
      stopping = true;
      const cleanup = core.cleanup.createCoreRuntimeCleanupSupervisor(
        fatalError?.name === "Panic" ? (fatalError as Panic) : null,
      );
      await order.stop.stopRequestPipeline({
        pipeline,
        pass,
        wasFullyStarted,
        hardDeadlineAtMs:
          hardDeadlineAtMs ?? Date.now() + order.pipeline.DEFAULT_HARD_SHUTDOWN_DEADLINE_MS,
        cleanup,
        releases: released,
        endPublicationRetries: () => repeats.abort(),
        reportFatalError: fatal,
      });
      for (const { label } of cleanup.failures) generation.note(`could not stop ${label}`);
      cleanup.finish();
    };

  return {
    pipeline,
    store,
    coordinator,
    transcripts,
    workflows,
    publisher,
    redis: connection.redis,
    bus,
    /** The engine repeats its own publications. */
    engineBus,
    /** By the ID of a publication, what the trace calls its request. */
    publications,
    eventDeadLetters,
    parts,
    releases,
    closing,
    isStopping: () => stopping,
    isFullyStarted: () => isFullyStarted,
    isRouterHealthy: () => stopping || isRouterHealthy,
    /** Starts Core, and stops it if that fails. From `onCreated` on it can be stopped. */
    async start(run: {
      readonly parts: RequestPipelineParts;
      readonly releases: RequestPipelineReleases;
      readonly prepare?: () => Promise<void>;
      readonly onCreated?: (core: SimulatedCore) => void;
    }): Promise<SimulatedCore> {
      const stop = stopWith(run.releases);
      const simulated: SimulatedCore = { generation, bus, workflows, stop };
      const start = async (): Promise<void> => {
        await run.prepare?.();
        const started = await order.start.startRequestPipeline(pipeline, run.parts);
        if (started.isErr()) throw started.error.cause ?? started.error;
        isFullyStarted = isRouterHealthy;
      };
      run.onCreated?.(simulated);
      const [settled] = await Promise.allSettled([start()]);
      if (settled.status === "rejected") {
        await stop();
        throw settled.reason;
      }
      return simulated;
    },
  };
}
