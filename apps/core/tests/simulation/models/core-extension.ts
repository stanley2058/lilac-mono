import type { ToolSet } from "ai";
import type { BlobStore } from "@stanley2058/lilac-blob-storage";
import type { LilacBus } from "@stanley2058/lilac-event-bus";
import type { createCoreRequestDelivery } from "@stanley2058/lilac-request-delivery";
import type { DiscordSearchStore } from "@stanley2058/lilac-discord-store/discord-search-store";
import type { DiscordAdapter } from "@stanley2058/lilac-surface-discord/discord-adapter";
import type { SqliteTranscriptStore } from "@stanley2058/lilac-transcript/transcript-store";
import type { CoreConfig } from "@stanley2058/lilac-utils";
import type { DurableWorkflowStore } from "@stanley2058/lilac-workflow/durable-workflow-store";
import type { WorkflowRevision } from "@stanley2058/lilac-workflow/workflow-domain";
import type { ScheduleService } from "@stanley2058/lilac-workflow/schedules/schedule-service";
import type { Logger } from "@stanley2058/simple-module-logger";
import type Redis from "ioredis";
import type { RequestPipeline } from "../../../src/runtime/request-pipeline";
import type { RequestPipelineParts } from "../../../src/runtime/request-pipeline-start";
import type { RequestPipelineReleases } from "../../../src/runtime/request-pipeline-stop";
import type { startBusAgentRunner } from "../../../src/surface/bridge/bus-agent-runner";
import type { Generation } from "../engine/simulation";
import type { CoreProduction } from "../production";

type RunnerInput = Parameters<typeof startBusAgentRunner>[0];

/** What only some cases give to Core: more parts of its pipeline, and how to release what they leave open. */
export type CoreExtension = {
  /** Where the agent works, if not in the directory of Core. */
  readonly workspace?: string;
  readonly parts?: Partial<RequestPipelineParts>;
  /** What the periodic maintenance does besides. */
  readonly maintenance?: Partial<RequestPipelineParts["maintenance"]>;
  readonly releases?: Partial<RequestPipelineReleases>;
  /** The schedules as the pages of the native surface get them. */
  readonly schedules?: ScheduleService;
  /** Runs before Core opens its pipeline, as its connection to Redis does. */
  prepare?(): Promise<void>;
  /** What the runner gets in place of the simulated tools alone. */
  equip?(tools: ToolSet): Partial<RunnerInput>;
  /** The source of a workflow that is not the one of the case. */
  loadSnapshot?(revision: WorkflowRevision): Promise<string | undefined>;
};

/** Called once for each life of Core, before its pipeline starts. */
export type ExtendCore = (input: {
  readonly generation: Generation;
  readonly production: CoreProduction;
  readonly pipeline: RequestPipeline;
  /** The bus that keeps the requests that are published on it. */
  readonly bus: LilacBus;
  /** By the ID of a publication, what the trace calls its request. */
  readonly publications: Map<string, string>;
  readonly redis: Redis;
  readonly workflows: DurableWorkflowStore;
  readonly transcripts: SqliteTranscriptStore;
  readonly blobStore: BlobStore;
  readonly config: CoreConfig;
  /** Missing if somebody edits the configuration, so that Core has to look at the file. */
  readonly fixedConfig: CoreConfig | undefined;
  /** Missing in a Core without Discord. */
  readonly adapter: DiscordAdapter | undefined;
  /** The messages of Discord that it has indexed, where it has that surface. */
  readonly searchStore?: DiscordSearchStore;
  readonly coordinator: ReturnType<typeof createCoreRequestDelivery>["coordinator"];
  readonly requests: ReturnType<typeof createCoreRequestDelivery>["store"];
  readonly directory: string;
  readonly logger: Logger;
  readonly fatal: (error: Error) => void;
  /** Closes a store when Core stops, or when it crashes. */
  readonly closing: (store: { close(): void }) => () => Promise<void>;
  /** As the health report of production knows it. */
  readonly isFullyStarted: () => boolean;
  readonly isRouterHealthy: () => boolean;
}) => CoreExtension | Promise<CoreExtension>;
