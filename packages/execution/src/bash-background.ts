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

export function bashBackgroundInputSchema(modes: BackgroundJobModes) {
  return bashInputSchema.extend({
    timeoutMs: bashInputSchema.shape.timeoutMs.describe(
      `Optional time limit in ms, counted from the start of the command. It also applies after the command moves to the background, where the default is ${JOB_LIMITS.awaitDefaultTimeoutMs} ms and the maximum is ${JOB_LIMITS.maxTimeoutMs} ms.`,
    ),
    background: z
      .enum(modes)
      .optional()
      .describe(
        `Run the command as a background job instead of waiting for it. The tool description says which mode to choose. timeoutMs becomes the job's time limit, which defaults to ${JOB_LIMITS.awaitDefaultTimeoutMs} ms for await and ${JOB_LIMITS.serviceDefaultTimeoutMs} ms for service, up to ${JOB_LIMITS.maxTimeoutMs} ms. The 3-minute no-output limit does not apply.`,
      ),
    label: z
      .string()
      .min(1)
      .max(LABEL_MAX_LENGTH)
      .optional()
      .describe("Short name shown when a background job reports back. Defaults to the command."),
  });
}

const MODE_GUIDANCE: Readonly<Record<JobMode, string>> = {
  await:
    "- await: report the result in your current reply. The request stays open until the job ends. Do the work that does not need its result, then stop: call skip_reply with the reason you are waiting, or end your turn if you do not have skip_reply. The job_event resumes you in the same request, where you finish the reply. Use it for a build or test run whose result answers the request.",
  service:
    "- service: report in a later turn. Your reply finishes the request, and the job keeps running. When the job ends, its job_event starts a new turn. Use it for a dev server, and for any job you report on after replying, such as a watch on a PR or a site.",
};

export function describeBashBackground(options: BashBackgroundOptions): string {
  const { modes } = options;
  return [
    "",
    "",
    `A command that still runs after ${JOB_LIMITS.detachAfterMs / 1000} seconds moves to the background as an await job and keeps running. The result then has a null exitCode, the job, and the output so far. Do not start the command again. The 3-minute limit applies only to commands that stay in the foreground: on SSH targets, in restricted Bash, or when too many jobs run.`,
    "Set background to run the command as a job. A job_event message tells you when it ends. Use the job tool to list, read, or stop jobs.",
    "Choose the mode by when you report the job's result:",
    ...modes.map((mode) => MODE_GUIDANCE[mode]),
    "To wait for a condition, start a command that exits when it is true, for example: until curl -sf localhost:3000; do sleep 1; done.",
    "A job stops at its time limit, and it is reported lost if Core restarts, so start it again if you still need it. Background jobs cannot run on SSH targets. Restricted Bash writes a job's output only when it ends.",
    ...(modes.includes("service")
      ? [
          "Commands keep their process environment, but Lilac's tools CLI stops working in a service once its request ends.",
        ]
      : []),
    ...(options.runProfile === "primary"
      ? []
      : [
          "As a subagent, every job you start stops when your run ends, and its events go nowhere after that. Use service only for work you need while you are still running.",
        ]),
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
