import { createLogger, formatTaggedErrorForLog } from "@stanley2058/lilac-utils";
import { isHeartbeatSessionId } from "@stanley2058/lilac-surface-contracts/heartbeat-session";
import { adaptToolResultToHost } from "@stanley2058/lilac-utils/tool-result-adapters";
import {
  canSchedule,
  describeTiming,
  formatTimeInZone,
  HEARTBEAT_OWNER,
  nextRunTime,
  SCHEDULE_LIMITS,
  ScheduleInvalid,
  systemTimeZone,
  type Schedule,
  type ScheduleOwner,
  type ScheduleTiming,
} from "@stanley2058/lilac-workflow/schedules/schedule-domain";
import type {
  ScheduleService,
  UpdateScheduleInput,
} from "@stanley2058/lilac-workflow/schedules/schedule-service";
import { tool } from "ai";
import { Result, TaggedError, type AnyTaggedError, type Result as ResultType } from "better-result";
import { z } from "zod";

const logger = createLogger({ module: "tool:schedule" });

export class ScheduleToolUnavailable extends TaggedError("ScheduleToolUnavailable")<{
  readonly message: string;
}> {}

const instantSchema = z.iso.datetime({ offset: true });

const scheduleToolInputSchema = z.strictObject({
  action: z.enum(["create", "list", "get", "update", "run_now", "delete"]),
  target: z
    .enum(["conversation", "heartbeat"])
    .optional()
    .describe(
      "create and list: this conversation (default), or your heartbeat, the background session that the user does not see. In the heartbeat itself it is always the heartbeat.",
    ),
  id: z.string().min(1).optional().describe("Schedule ID. Required except for create and list."),
  title: z.string().trim().min(1).max(SCHEDULE_LIMITS.titleLength).optional(),
  note: z
    .string()
    .min(1)
    .max(SCHEDULE_LIMITS.noteLength)
    .optional()
    .describe("Full note text. In update it replaces the note, so prefer edits."),
  edits: z
    .array(z.strictObject({ oldText: z.string().min(1), newText: z.string() }))
    .min(1)
    .optional()
    .describe("update: exact replacements in the note. Each oldText must occur once."),
  revision: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "update: the note revision you read; required with note or edits. get: an earlier revision to read.",
    ),
  cron: z.string().min(1).optional().describe("Five-field cron expression."),
  everyMinutes: z.number().int().min(1).max(SCHEDULE_LIMITS.intervalMinutes).optional(),
  at: instantSchema.optional().describe("One run. ISO 8601 with offset."),
  timezone: z
    .string()
    .min(1)
    .optional()
    .describe("IANA zone for cron. Defaults to the zone of the system."),
  check: z
    .string()
    .min(1)
    .max(SCHEDULE_LIMITS.checkLength)
    .nullable()
    .optional()
    .describe("Bash command that decides whether a due run starts. In update, null removes it."),
  expiresAt: instantSchema
    .nullable()
    .optional()
    .describe("Ends the schedule with one last run. In update, null removes it."),
  enabled: z.boolean().optional().describe("update: false pauses, true resumes."),
  all: z
    .boolean()
    .optional()
    .describe("list: include the heartbeat's schedules and the user's in other conversations."),
});
type ScheduleToolInput = z.output<typeof scheduleToolInputSchema>;

const scheduleRequestContextSchema = z.object({
  requestId: z.string().min(1),
  requestDeliveryId: z.string().min(1).optional(),
  sessionId: z.string().min(1),
  requestClient: z.string().min(1),
  currentTurnUserId: z.string().min(1).optional(),
  currentTurnMessageRef: z.object({ messageId: z.string().min(1) }).optional(),
});

function unsupportedRequest(): ScheduleToolUnavailable {
  return new ScheduleToolUnavailable({
    message: "schedule requires a Discord, native, or heartbeat request",
  });
}

type ScheduleRequest = z.output<typeof scheduleRequestContextSchema>;

/** Whose schedules a call creates or lists, and what the heartbeat must know about where it came from. */
function resolveCaller(
  request: ScheduleRequest,
  { action, target }: ScheduleToolInput,
  isHeartbeatEnabled: boolean,
): ResultType<
  { caller: ScheduleOwner; noteOrigin: string },
  ScheduleInvalid | ScheduleToolUnavailable
> {
  if (isHeartbeatSessionId(request.sessionId))
    return Result.ok({ caller: HEARTBEAT_OWNER, noteOrigin: "" });
  const { requestClient, sessionId, requestId } = request;
  if (!canSchedule(requestClient)) return Result.err(unsupportedRequest());
  if (target === "heartbeat") {
    if (action === "create" && !isHeartbeatEnabled) {
      return Result.err(
        new ScheduleInvalid({
          message:
            "The heartbeat is turned off (surface.heartbeat.enabled). Schedule it in this conversation instead.",
        }),
      );
    }
    return Result.ok({
      caller: HEARTBEAT_OWNER,
      noteOrigin: `\n\nAsked for in client=${requestClient}, session=${sessionId}, request=${requestId}.`,
    });
  }
  return Result.ok({
    caller: {
      platform: requestClient,
      sessionId,
      userId: request.currentTurnUserId ?? null,
      originMessageId: request.currentTurnMessageRef?.messageId ?? null,
    },
    noteOrigin: "",
  });
}

const DESCRIPTION = [
  "Run yourself again at a set time, on a repeating schedule, or when a check passes. Use it for reminders, recurring tasks, and 'watch X until Y'. For a wait of minutes on local work, use a background Bash job instead.",
  "create needs title, note, and exactly one of cron, everyMinutes, or at. everyMinutes first runs after one interval.",
  "note: each run gets it, and may get nothing else, so write self-contained instructions: the goal, what to do each run, when to tell the user, and when to stop. During later runs keep it current with update and edits: replace outdated text, record state such as the last seen value, and keep what the user decided. An edit applies from the next run.",
  "check: a Bash command that runs instead of you, so nothing-new costs no model turn. Exit 0 starts the run and passes its output to it, 1 means not yet, any other code is an error, and you are told after several in a row. It has 60 seconds and no Lilac `tools` command. Fetch first and test second, or an outage looks like 'not yet': `page=$(curl -fsS https://example.com) || exit 2; grep -q 'In stock' <<<\"$page\"`. Try the command in Bash before you schedule it. Omit check when the page needs a browser, a login, or judgment.",
  "target: a run in this conversation is a turn here that the user sees, which suits reminders and tasks whose result belongs here. A run in the heartbeat is silent, and it sends a message only when the note says that something needs the user. Use it to keep an eye on something quietly. It does not know this conversation, so its note also needs the client and session to send to.",
  "Give a watch an expiresAt unless the user wants it to run forever. When the goal is met, delete the schedule.",
  "Tell the user the next run time that this tool returns, with its zone.",
].join("\n");

function instant(value: string): number {
  return new Date(value).getTime();
}

function readTiming({
  cron,
  everyMinutes,
  at,
}: ScheduleToolInput): ResultType<ScheduleTiming | undefined, ScheduleInvalid> {
  const given: ScheduleTiming[] = [
    ...(cron === undefined ? [] : [{ kind: "cron" as const, expression: cron }]),
    ...(everyMinutes === undefined ? [] : [{ kind: "every" as const, minutes: everyMinutes }]),
    ...(at === undefined ? [] : [{ kind: "at" as const, at: instant(at) }]),
  ];
  if (given.length > 1) {
    return Result.err(
      new ScheduleInvalid({ message: "Give only one of cron, everyMinutes, or at" }),
    );
  }
  return Result.ok(given[0]);
}

function required<T>(
  action: string,
  field: string,
  value: T | undefined,
): ResultType<T, ScheduleInvalid> {
  if (value !== undefined) return Result.ok(value);
  return Result.err(new ScheduleInvalid({ message: `schedule ${action} requires ${field}` }));
}

function readNoteChange({
  note,
  edits,
  revision,
}: ScheduleToolInput): ResultType<UpdateScheduleInput["note"], ScheduleInvalid> {
  if (note === undefined && edits === undefined) return Result.ok(undefined);
  if (note !== undefined && edits !== undefined) {
    return Result.err(new ScheduleInvalid({ message: "Give either note or edits, not both" }));
  }
  return required("update", "revision with note or edits", revision).map((read) => ({
    revision: read,
    change: edits === undefined ? { text: note ?? "" } : { edits },
  }));
}

function projectSchedule(schedule: Schedule) {
  const time = (at: number) => formatTimeInZone(at, schedule.timezone);
  const nextRun = nextRunTime(schedule);
  return {
    id: schedule.scheduleId,
    title: schedule.title,
    state: schedule.state,
    timing: describeTiming(schedule),
    ...(schedule.platform === "heartbeat" ? { target: "heartbeat" } : {}),
    noteRevision: schedule.noteRevision,
    ...(schedule.endReason ? { endReason: schedule.endReason } : {}),
    ...(nextRun === null ? {} : { nextRun: time(nextRun) }),
    ...(schedule.expiresAt === null ? {} : { expires: time(schedule.expiresAt) }),
    ...(schedule.check ? { check: schedule.check.command } : {}),
    ...(schedule.lastRunAt === null ? {} : { lastRun: time(schedule.lastRunAt) }),
    ...(schedule.lastCheck
      ? {
          lastCheck: {
            at: time(schedule.lastCheck.at),
            outcome: schedule.lastCheck.outcome,
            ...(schedule.lastCheck.detail ? { detail: schedule.lastCheck.detail } : {}),
          },
        }
      : {}),
    ...(schedule.lastError ? { lastError: schedule.lastError } : {}),
  };
}

export function formatScheduleToolArgs(input: unknown): string {
  const decoded = scheduleToolInputSchema.safeParse(input);
  if (!decoded.success) return "schedule";
  return [decoded.data.action, decoded.data.title ?? decoded.data.id].filter(Boolean).join(" ");
}

function runScheduleAction(
  service: ScheduleService,
  args: ScheduleToolInput,
  call: {
    readonly caller: ScheduleOwner;
    readonly noteOrigin: string;
    readonly launchKey: string;
    readonly cwd: string;
  },
): ResultType<Record<string, unknown>, AnyTaggedError> {
  const { caller, cwd } = call;
  const { action } = args;
  return Result.gen(function* () {
    switch (action) {
      case "create": {
        const schedule = yield* service.create({
          owner: caller,
          launchKey: call.launchKey,
          title: yield* required(action, "title", args.title),
          note: `${yield* required(action, "note", args.note)}${call.noteOrigin}`,
          timing: yield* required(
            action,
            "one of cron, everyMinutes, or at",
            yield* readTiming(args),
          ),
          timezone: args.timezone,
          ...(args.check ? { check: { command: args.check, cwd } } : {}),
          ...(args.expiresAt ? { expiresAt: instant(args.expiresAt) } : {}),
        });
        return Result.ok({ schedule: projectSchedule(schedule) });
      }
      case "list": {
        const schedules = yield* service.list(caller, { everywhere: args.all === true });
        return Result.ok({
          now: formatTimeInZone(Date.now(), systemTimeZone()),
          schedules: schedules.map((schedule) => ({
            ...projectSchedule(schedule),
            ...(schedule.platform === "heartbeat" || schedule.sessionId === caller.sessionId
              ? {}
              : { otherConversation: schedule.sessionId }),
          })),
        });
      }
      case "get": {
        const id = yield* required(action, "id", args.id);
        const schedule = yield* service.get(caller, id);
        const revision = args.revision ?? schedule.noteRevision;
        const note =
          revision === schedule.noteRevision
            ? schedule.note
            : yield* service.getNote(caller, id, revision);
        const stored = yield* service.listNoteRevisions(caller, id);
        return Result.ok({
          schedule: projectSchedule(schedule),
          revision,
          note,
          storedRevisions: stored.map((entry) => entry.revision),
        });
      }
      case "update": {
        const schedule = yield* service.update(caller, yield* required(action, "id", args.id), {
          title: args.title,
          timing: yield* readTiming(args),
          timezone: args.timezone,
          note: yield* readNoteChange(args),
          enabled: args.enabled,
          ...(args.check === undefined
            ? {}
            : { check: args.check === null ? null : { command: args.check, cwd } }),
          ...(args.expiresAt === undefined
            ? {}
            : { expiresAt: args.expiresAt === null ? null : instant(args.expiresAt) }),
        });
        return Result.ok({ schedule: projectSchedule(schedule) });
      }
      case "run_now": {
        const id = yield* required(action, "id", args.id);
        const schedule = yield* service.requestRun(caller, id);
        return Result.ok({
          schedule: projectSchedule(schedule),
          message: "It runs in a few seconds, without its check.",
        });
      }
      case "delete": {
        const id = yield* required(action, "id", args.id);
        const schedule = yield* service.delete(caller, id);
        return Result.ok({ deleted: { id: schedule.scheduleId, title: schedule.title } });
      }
      default: {
        const exhaustive: never = action;
        return exhaustive;
      }
    }
  });
}

export function createScheduleTool(input: {
  readonly service: ScheduleService;
  /** Where check commands run. */
  readonly cwd: string;
  readonly isHeartbeatEnabled: boolean;
}) {
  return tool({
    description: DESCRIPTION,
    inputSchema: scheduleToolInputSchema,
    execute: async (args, { context, toolCallId }) => {
      const decoded = scheduleRequestContextSchema.safeParse(context);
      if (!decoded.success) {
        return adaptToolResultToHost(Result.err(unsupportedRequest()));
      }
      const request = decoded.data;
      const fields = {
        action: args.action,
        scheduleId: args.id,
        requestId: request.requestId,
        sessionId: request.sessionId,
        toolCallId,
      };
      logger.info("schedule", fields);
      return adaptToolResultToHost(
        resolveCaller(request, args, input.isHeartbeatEnabled)
          .andThen((caller) =>
            runScheduleAction(input.service, args, {
              ...caller,
              launchKey: `${request.requestDeliveryId ?? request.requestId}:${toolCallId}`,
              cwd: input.cwd,
            }),
          )
          .tapError((error) => {
            logger.warn("schedule failed", { ...fields, ...formatTaggedErrorForLog(error) });
          }),
      );
    },
  });
}
