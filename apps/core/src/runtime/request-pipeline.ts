import type { ConversationThreadMaterializer } from "@stanley2058/lilac-conversation-memory/thread-materializer-worker";
import type {
  ConversationThreadSummarizationRunner,
  startConversationThreadSummarizationWorker,
} from "@stanley2058/lilac-conversation-memory/thread-worker";
import type { JobService } from "@stanley2058/lilac-execution/jobs/job-service";
import type { RequestPublicationRetry } from "@stanley2058/lilac-request-delivery";
import type { QuestionService } from "@stanley2058/lilac-request-delivery/question-service";
import type { SurfaceRuntimeRegistry } from "@stanley2058/lilac-surface-contracts/runtime-descriptor";
import type {
  DiscordRequestRouter,
  ResidualDiscordRequestRouter,
} from "@stanley2058/lilac-surface-discord/discord-request-router";
import type { NativeRuntime } from "@stanley2058/lilac-surface-native/runtime";
import type { CoreResourceService } from "@stanley2058/lilac-transcript/resource";
import type { ScheduleService } from "@stanley2058/lilac-workflow/schedules/schedule-service";
import type { WorkflowEngine } from "@stanley2058/lilac-workflow/workflow-engine";
import type { WorkflowLiveParentBridge } from "@stanley2058/lilac-workflow/workflow-live-parent-bridge";
import type { WorkflowProgressProjector } from "@stanley2058/lilac-workflow/workflow-progress-projector";
import type { WorkflowSubagentDispatcher } from "@stanley2058/lilac-workflow/workflow-subagent-dispatcher";
import type { WorkflowTriggerScheduler } from "@stanley2058/lilac-workflow/workflow-trigger-scheduler";
import type { WorkflowWaitResolver } from "@stanley2058/lilac-workflow/workflow-wait-resolver";
import type { HeartbeatService } from "../heartbeat/heartbeat-service";
import type { startBusAgentRunner } from "../surface/bridge/bus-agent-runner";
import type { RequestMessageCache } from "../tool-server/request-message-cache";
import type { RequestDeliveryMaintenance } from "./request-delivery-maintenance";
import type { CoreResidualDiscordRequestRouterDoneOutcome } from "./residual-discord-router";
import type {
  ConnectedSurfaceAdapters,
  SurfaceAdapterIngressHandles,
  SurfaceRelayHandles,
  SurfaceRequestIngressHandles,
} from "./surface-runtime-lifecycle";

export const DEFAULT_HARD_SHUTDOWN_DEADLINE_MS = 5_000;
/**
 * How a stop divides its time. Each phase is over when only this much is left until the process is forced to exit.
 * What has not ended by then is left behind, so that the databases always close. Time that a phase does not need goes
 * to the next one.
 */
export const STOP_LEAVES_MS = {
  /** A start that the stop interrupts ends the step that it is in. */
  start: 4_000,
  /** The router puts its held messages back, and then everything else that makes requests ends. */
  producers: 3_000,
  /** Runs go on, and are broken off then. Surfaces write what is left. */
  drain: 2_000,
  /** Runs that were broken off, and surfaces, have ended. */
  runs: 1_750,
  /** The runner gives up on its runs. */
  runner: 1_500,
  /** The runner, its jobs and the output have ended. */
  outputs: 1_250,
  /** Nothing is connected to a surface or to the bus. */
  connections: 750,
  /** Files and the blob store are closed. */
  storage: 350,
  /** The databases are closed. */
  databases: 50,
} as const;

export type AgentRunner = Awaited<ReturnType<typeof startBusAgentRunner>>;

type Stoppable = { stop(): Promise<void> };

export type PipelineToolServer = Stoppable & {
  init(): Promise<void>;
  start(port: number): Promise<void>;
  reload(): Promise<void>;
  recordUnhandledRejection(reason: Error): void;
};

/**
 * The running parts of Core that bring requests in, execute them and send their output. The start records each
 * part as soon as it exists, and the stop ends whatever is recorded, so a start that fails halfway needs no other
 * cleanup. A part that this process does not have stays `null`.
 */
export type RequestPipeline = {
  readonly connectedAdapters: ConnectedSurfaceAdapters;
  readonly adapterIngress: SurfaceAdapterIngressHandles;
  readonly requestIngress: SurfaceRequestIngressHandles;
  readonly relays: SurfaceRelayHandles;
  surfaces: SurfaceRuntimeRegistry | null;
  native: NativeRuntime | null;
  jobs: JobService | null;
  schedules: ScheduleService | null;
  resources: CoreResourceService | null;
  requestMessageCache: RequestMessageCache | null;
  publicationRetry: RequestPublicationRetry | null;
  maintenance: RequestDeliveryMaintenance | null;
  threadMaterializer: ConversationThreadMaterializer | null;
  summarizationRunner: ConversationThreadSummarizationRunner | null;
  summarizationWorker: ReturnType<typeof startConversationThreadSummarizationWorker> | null;
  threadWorker: Stoppable | null;
  searchIndexer: Stoppable | null;
  workflowActions: Stoppable | null;
  waits: WorkflowWaitResolver | null;
  questions: QuestionService | null;
  workflowProgress: WorkflowProgressProjector | null;
  triggers: WorkflowTriggerScheduler | null;
  liveParents: WorkflowLiveParentBridge | null;
  subagentDispatcher: WorkflowSubagentDispatcher | null;
  router: DiscordRequestRouter | null;
  routerSupervision: Promise<void> | null;
  residualRouter: ResidualDiscordRequestRouter | null;
  readonly residualRouterDoneSupervisions: Promise<CoreResidualDiscordRequestRouterDoneOutcome>[];
  toolServer: PipelineToolServer | null;
  agentRunner: AgentRunner | null;
  engine: WorkflowEngine | null;
  heartbeat: HeartbeatService | null;
  /** Settles when a start that is under way has ended, however it did. */
  starting: Promise<void> | null;
  /** The stop that is under way. */
  stopping: Promise<void> | null;
  fullCleanupPending: boolean;
};

export function createRequestPipeline(): RequestPipeline {
  return {
    connectedAdapters: new Map(),
    adapterIngress: new Map(),
    requestIngress: new Map(),
    relays: new Map(),
    surfaces: null,
    native: null,
    jobs: null,
    schedules: null,
    resources: null,
    requestMessageCache: null,
    publicationRetry: null,
    maintenance: null,
    threadMaterializer: null,
    summarizationRunner: null,
    summarizationWorker: null,
    threadWorker: null,
    searchIndexer: null,
    workflowActions: null,
    waits: null,
    questions: null,
    workflowProgress: null,
    triggers: null,
    liveParents: null,
    subagentDispatcher: null,
    router: null,
    routerSupervision: null,
    residualRouter: null,
    residualRouterDoneSupervisions: [],
    toolServer: null,
    agentRunner: null,
    engine: null,
    heartbeat: null,
    starting: null,
    stopping: null,
    fullCleanupPending: true,
  };
}
