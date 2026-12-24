import { bashInputSchema } from "@stanley2058/lilac-coding-tools/schemas";
import { expandTilde } from "@stanley2058/lilac-fs";
import { createLogger, formatTaggedErrorForLog } from "@stanley2058/lilac-utils";
import { Result } from "better-result";
import { z } from "zod";

import { JOB_LIMITS, type JobMode, type JobOwner, type JobRecord } from "./jobs/job-domain";
import type { JobService } from "./jobs/job-service";
import {
  prepareBackgroundBashLaunch,
  type BashDetachment,
  type BashEnvironmentProvider,
  type BashToolInput,
  type BashToolOutput,
} from "./bash-impl";
import { redactSecrets } from "@stanley2058/lilac-tool-results/secret-redaction";
import {
  JobToolInputInvalid,
  JobToolUnavailable,
  jobRequestContextSchema,
  projectJob,
  settled,
  type JobLogFields,
} from "./job";
import { prepareRestrictedBackgroundLaunch, type RestrictedBashContext } from "./restricted-bash";
import { adaptToolResultToHost } from "@stanley2058/lilac-utils/tool-result-adapters";

const logger = createLogger({ module: "tool:bash-background" });

const LABEL_MAX_LENGTH = 80;

export type BackgroundJobModes = readonly [JobMode, ...JobMode[]];

/** Absent when the run cannot start jobs. */
export type BashBackgroundOptions = {
  readonly service: JobService;
  readonly modes: BackgroundJobModes;
  readonly runProfile: string;
  readonly detachAfterMs?: number;
};

export type BashBackgroundFields = {
  readonly background?: JobMode;
  readonly label?: string;
};

export const restrictedBashInputSchema = bashInputSchema.extend({
  cwd: bashInputSchema.shape.cwd.describe(
    "Working dir within the approved workspace or session /tmp (SSH unavailable in restricted mode).",
  ),
  stdinMode: bashInputSchema.shape.stdinMode.describe(
    "Compatibility field; restricted Bash starts with empty stdin (ignored for background jobs).",
  ),
  dangerouslyAllow: bashInputSchema.shape.dangerouslyAllow.describe("Unused in restricted mode."),
});

export function bashBackgroundInputSchema(
  modes: BackgroundJobModes,
  context?: { readonly restricted?: boolean },
) {
  const restricted = context?.restricted === true;
  const defaults = modes.includes("service")
    ? `${JOB_LIMITS.awaitDefaultTimeoutMs} await, ${JOB_LIMITS.serviceDefaultTimeoutMs} service`
    : `${JOB_LIMITS.awaitDefaultTimeoutMs}`;
  const base = restricted ? restrictedBashInputSchema : bashInputSchema;
  return base.extend({
    timeoutMs: bashInputSchema.shape.timeoutMs.describe(
      restricted
        ? `Wall-clock limit in ms from start (foreground cap: 180000; background default: ${defaults}; background max ${JOB_LIMITS.maxTimeoutMs}).`
        : `Wall-clock limit in ms from start (background default: ${defaults}; max ${JOB_LIMITS.maxTimeoutMs}).`,
    ),
    background: z
      .enum(modes)
      .optional()
      .describe("Start immediately as a background job (ignores 3m no-output limit)."),
    label: z
      .string()
      .min(1)
      .max(LABEL_MAX_LENGTH)
      .optional()
      .describe("Short job display name (defaults to command)."),
  });
}

function modeGuidance(mode: JobMode, isPrimary: boolean): string {
  if (mode === "await") {
    return "- await: keeps this request open for the current reply. Do independent work, then call skip_reply (or yield) for job_event.";
  }
  if (isPrimary) {
    return "- service: finishes this reply; job_event starts a later turn. Lilac tools CLI stops working once this request ends.";
  }
  return "- service: runs concurrently without holding the current turn open (no later turn).";
}

export function describeBashBackground(
  options: BashBackgroundOptions,
  context?: { readonly restricted?: boolean },
): string {
  const { modes } = options;
  const isPrimary = options.runProfile === "primary";
  const restricted = context?.restricted === true;
  const subagentGuidance = isPrimary ? [] : ["Subagent jobs stop when your run ends."];
  const recoveryTools = restricted ? "read" : "read or grep";
  return [
    restricted
      ? "Run restricted Bash (foreground: no streaming, 3m wall-clock cap; background captures output only on exit)."
      : `Run Bash locally or over SSH. Foreground commands still running after ${JOB_LIMITS.detachAfterMs / 1000}s detach into an await job (exitCode: null, job, output so far); SSH or at-limit foreground calls time out after 3m without output.`,
    "Set background for an immediate job (manage with job; completion arrives as job_event; stops at deadline or Core restart; unavailable on SSH):",
    ...modes.map((mode) => modeGuidance(mode, isPrimary)),
    ...subagentGuidance,
    `When truncated and truncation.completeOutputRetained is true, inspect truncation.artifactUri with ${recoveryTools}.`,
  ].join("\n");
}

function defaultLabel(command: string): string {
  const firstLine = redactSecrets(command).trim().split("\n")[0] ?? "";
  return firstLine.slice(0, LABEL_MAX_LENGTH) || "background command";
}

type JobRequestContext = z.output<typeof jobRequestContextSchema>;

function jobOwner(request: JobRequestContext, runProfile: string): JobOwner {
  return {
    requestId: request.requestId,
    requestDeliveryId: request.requestDeliveryId ?? null,
    sessionId: request.sessionId,
    platform: request.requestClient,
    userId: request.currentTurnUserId ?? null,
    originMessageId: request.currentTurnMessageRef?.messageId ?? null,
    runProfile,
  };
}

function jobLogContext(request: JobRequestContext, toolCallId: string): JobLogFields {
  return {
    requestId: request.requestId,
    sessionId: request.sessionId,
    requestClient: request.requestClient,
    toolCallId,
  };
}

export function createBashDetachment(input: {
  readonly args: BashToolInput & { readonly cwd: string; readonly label?: string };
  readonly options: BashBackgroundOptions;
  readonly context: unknown;
  readonly toolCallId: string;
}): BashDetachment | undefined {
  const { args, options, toolCallId } = input;
  const decoded = jobRequestContextSchema.safeParse(input.context);
  if (!decoded.success) return undefined;
  const request = decoded.data;
  const afterMs = options.detachAfterMs ?? JOB_LIMITS.detachAfterMs;
  const candidate = options.service.createCandidate();
  return {
    afterMs,
    candidate,
    adopt: (process, startedAt) => {
      const adopted = candidate.adopt({
        owner: jobOwner(request, options.runProfile),
        toolCallId,
        label: args.label ?? defaultLabel(args.command),
        redactedCommand: redactSecrets(args.command),
        cwd: expandTilde(args.cwd),
        startedAt,
        ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
        process,
      });
      return adopted
        .tapError((error) => {
          logger.warn("bash stays in the foreground", {
            ...jobLogContext(request, toolCallId),
            ...formatTaggedErrorForLog(error),
          });
        })
        .match<ReturnType<BashDetachment["adopt"]>>({
          ok: (job) => ({ report: () => reportDetached(options.service, job, afterMs) }),
          err: () => null,
        });
    },
  };
}

async function reportDetached(
  service: JobService,
  job: JobRecord,
  afterMs: number,
): Promise<BashToolOutput> {
  const read = (await service.read(job.sessionId, job.jobId, {})).match({
    ok: (value) => value,
    err: () => null,
  });
  const notices = [
    `Still running after ${Math.round(afterMs / 1000)} s, so it moved to the background as job ${job.jobId} (${job.mode}). stdout has the output of both streams so far, but the newest part can be missing while it is checked for secrets. A job_event reports when the command ends.`,
    ...(read && read.output.returnedFromByte > 0
      ? [
          `stdout starts at byte ${read.output.returnedFromByte}. Use job read with fromByte for what came before.`,
        ]
      : []),
  ];
  return {
    stdout: read?.output.output ?? "",
    stderr: notices.join("\n"),
    exitCode: null,
    job: projectJob(read?.job ?? job),
  };
}

function unsupported(message: string): never {
  return adaptToolResultToHost(Result.err(new JobToolInputInvalid({ message })));
}

export type RestrictedBackgroundTarget = {
  readonly workspaceRoot: string;
  readonly context: RestrictedBashContext;
};

export async function startBackgroundBash(input: {
  readonly args: BashToolInput & { readonly background: JobMode; readonly label?: string };
  readonly options: BashBackgroundOptions;
  readonly environmentProvider: BashEnvironmentProvider;
  readonly context: unknown;
  readonly toolCallId: string;
  readonly controlCapability?: string;
  readonly restricted?: RestrictedBackgroundTarget;
}): Promise<BashToolOutput> {
  const { args, options, toolCallId } = input;
  const decoded = jobRequestContextSchema.safeParse(input.context);
  if (!decoded.success) {
    return adaptToolResultToHost(
      Result.err(
        new JobToolUnavailable({
          message: "Background commands require an authenticated request from a supported surface",
        }),
      ),
    );
  }
  const request = decoded.data;
  if (!options.modes.includes(args.background)) {
    return unsupported(`Background mode ${args.background} is unavailable in this session`);
  }
  const label = args.label ?? defaultLabel(args.command);
  const requestFields = jobLogContext(request, toolCallId);
  logger.info("job start", {
    ...requestFields,
    mode: args.background,
    label,
    command: redactSecrets(args.command),
    cwd: args.cwd,
    timeoutMs: args.timeoutMs,
    dangerouslyAllow: args.dangerouslyAllow === true,
    restricted: input.restricted !== undefined,
  });

  const prepared = input.restricted
    ? prepareRestrictedBackgroundLaunch(args, {
        workspaceRoot: input.restricted.workspaceRoot,
        context: input.restricted.context,
        toolCallId,
      })
    : await prepareBackgroundBashLaunch(args, {
        environmentProvider: input.environmentProvider,
        context: {
          requestId: request.requestId,
          ...(request.requestDeliveryId ? { requestDeliveryId: request.requestDeliveryId } : {}),
          sessionId: request.sessionId,
          requestClient: request.requestClient,
          ...(request.currentTurnUserId ? { currentTurnUserId: request.currentTurnUserId } : {}),
        },
        toolCallId,
        ...(input.controlCapability ? { controlCapability: input.controlCapability } : {}),
        ...(options.runProfile === "primary" ? {} : { subagentProfile: options.runProfile }),
      });
  switch (prepared.kind) {
    case "blocked":
      logger.warn("job blocked", {
        ...requestFields,
        reason: prepared.output.executionError?.type,
      });
      return prepared.output;
    case "unsupported":
      return unsupported(prepared.message);
    case "ready":
      break;
    default: {
      const exhaustive: never = prepared;
      return exhaustive;
    }
  }

  const job = settled(
    "start",
    requestFields,
    await options.service.start({
      owner: jobOwner(request, options.runProfile),
      toolCallId,
      mode: args.background,
      label,
      ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
      launch: prepared.launch,
    }),
  );
  logger.info("job start done", { ...requestFields, jobId: job.jobId, status: job.status });
  return {
    stdout: `Started background job ${job.jobId} (${job.mode}). A job_event reports when it ends.`,
    stderr: "",
    exitCode: null,
    job: projectJob(job),
  };
}
