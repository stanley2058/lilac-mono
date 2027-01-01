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
  type ScheduleUser,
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
    .describe(
      "list: this conversation, the heartbeat, and the user's other conversations together. Leave out target.",
    ),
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
            "The heartbeat is turned off (surface.heartbeat.enabled). Ask the user whether to turn it on or to run this in the conversation.",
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

const BASICS = [
  "create needs title, note, and exactly one of cron, everyMinutes, or at. everyMinutes first runs after one interval.",
  "note: each run gets it, and may get nothing else, so write self-contained instructions: the goal, what to do each run, when to tell the user, and when to stop. During later runs keep it current with update and edits: replace outdated text, record state such as the last seen value, and keep what the user decided. An edit applies from the next run.",
  "check: a Bash command that runs instead of you, so nothing-new costs no model turn. Exit 0 starts the run and passes its output to it, 1 means not yet, any other code is an error, and you are told after several in a row. It has 60 seconds and no Lilac `tools` command. Fetch first and test second, or an outage looks like 'not yet': `page=$(curl -fsS https://example.com) || exit 2; grep -q 'In stock' <<<\"$page\"`. Try the command in Bash before you schedule it. Omit check when the page needs a browser, a login, or judgment.",
  "Give a watch an expiresAt unless the user wants it to run forever.",
];

const HEARTBEAT_ON = [
  "target: 'conversation' is for reminders, recurring tasks, and 'tell me here when X': each run is a turn here that the user sees. 'heartbeat' is for 'keep an eye on X', also when its updates come here, and for whatever else should stay quiet or report elsewhere: its runs are silent, and it sends a message only when the note says that something needs the user. It does not know this conversation, so its note also needs the client and session to send to. If the user's words leave the choice open, ask them.",
  "A matter that you can neither date nor poll, such as 'once I have chosen a vendor', is not a schedule. Keep it in the heartbeat's WORK.md, as the heartbeat skill says.",
];
const HEARTBEAT_OFF = [
  "target: the heartbeat is turned off, so leave target out. This comes before what AGENTS.md and the heartbeat skill say about it. New schedules run in this conversation, where the user sees each run. If the user wants something quiet, such as 'keep an eye on X', ask whether to run it here or to turn the heartbeat on with the heartbeat skill. The heartbeat's own schedules wait until it is on, so they cover nothing now. If one matches, tell the user.",
  "A matter that you can neither date nor poll, such as 'once I have chosen a vendor', is not a schedule. It belongs in the heartbeat's WORK.md, which nothing reads until the heartbeat is on, so tell the user.",
];

/** Each reader gets only the rules that apply to it. The wake text has those for the heartbeat's existing schedules. */
function describeTool(input: {
  readonly isHeartbeatRun: boolean;
  readonly isHeartbeatEnabled: boolean;
}): string {
  if (input.isHeartbeatRun) {
    return [
      "Wake yourself again in this heartbeat session at a set time, on a repeating schedule, or when a check passes.",
      "Before create, use list with all: true, and follow what the wake message says about schedules that exist.",
      ...BASICS,
      "When the goal is met, delete the schedule, as the wake message says.",
    ].join("\n");
  }
  return [
    "Run yourself again at a set time, on a repeating schedule, or when a check passes. Use it for reminders, recurring tasks, and 'watch X until Y'. For a wait of minutes on local work, use a background Bash job instead.",
    ...(input.isHeartbeatEnabled ? HEARTBEAT_ON : HEARTBEAT_OFF),
    "Before create, use list with all: true and no target. A schedule covers a matter when it has the same purpose and destination, is for the same person, runs where this one should, and does all that this one needs. A similar title is not enough, so read its note with get when in doubt. Update an active one that covers the matter instead of creating another. If it is paused, ask whether to resume it. An ended one covers nothing. update cannot move a schedule between the conversation and the heartbeat. To move one, create the new one with all that the old note still needs, pause it if the old one is paused, and delete the old one only when it shows no runPending.",
    ...BASICS,
    "When the goal is met, delete the schedule.",
    "When you answer a user's request to create or change a schedule, tell them the next run time that this tool returns, with its zone.",
  ].join("\n");
}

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
    ...(schedule.pendingRun || schedule.runRequestedAt !== null ? { runPending: true } : {}),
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

/** Whose conversation schedules the heartbeat lists. */
async function findOwnerAccounts({
  id,
  linkedDiscordIds,
}: HeartbeatOwnerLookup): Promise<readonly ScheduleUser[]> {
  if (id === undefined) return [];
  const linked = (await linkedDiscordIds(id)).unwrapOr([]);
  return [
    { platform: "native", userId: id },
    ...linked.map((userId) => ({ platform: "discord" as const, userId })),
  ];
}

const UNLISTED_DISCORD =
  "Schedules in Discord conversations are not listed, because no Discord account of the user could be resolved. Before you create a schedule for a matter from Discord, read its conversation for a sign of one.";

function listSchedules(
  service: ScheduleService,
  caller: ScheduleOwner,
  input: { readonly everywhere: boolean; readonly users?: readonly ScheduleUser[] },
): ResultType<Record<string, unknown>, AnyTaggedError> {
  return Result.gen(function* () {
    const schedules = yield* service.list(caller, input);
    const lacksDiscord = input.users?.every(({ platform }) => platform !== "discord") ?? false;
    return Result.ok({
      now: formatTimeInZone(Date.now(), systemTimeZone()),
      schedules: schedules.map((schedule) => ({
        ...projectSchedule(schedule),
        ...(schedule.platform === "heartbeat" || schedule.sessionId === caller.sessionId
          ? {}
          : { otherConversation: schedule.sessionId }),
      })),
      ...(lacksDiscord ? { incomplete: UNLISTED_DISCORD } : {}),
    });
  });
}

function runScheduleAction(
  service: ScheduleService,
  args: ScheduleToolInput,
  call: {
    readonly caller: ScheduleOwner;
    readonly noteOrigin: string;
    readonly launchKey: string;
    readonly cwd: string;
    readonly users?: readonly ScheduleUser[];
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
      case "list":
        return listSchedules(service, caller, { everywhere: args.all === true, users: call.users });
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

/** The heartbeat acts for the native owner, who has Discord accounts only through links. */
export type HeartbeatOwnerLookup = {
  readonly id: string | undefined;
  readonly linkedDiscordIds: (
    userId: string,
  ) => Promise<ResultType<readonly string[], AnyTaggedError>>;
};

export function createScheduleTool(input: {
  readonly service: ScheduleService;
  /** Where check commands run. */
  readonly cwd: string;
  readonly isHeartbeatEnabled: boolean;
  readonly isHeartbeatRun: boolean;
  readonly heartbeatOwner: HeartbeatOwnerLookup;
}) {
  return tool({
    description: describeTool(input),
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
      const listsForOwner =
        isHeartbeatSessionId(request.sessionId) && args.action === "list" && args.all === true;
      const users = listsForOwner ? await findOwnerAccounts(input.heartbeatOwner) : undefined;
      return adaptToolResultToHost(
        resolveCaller(request, args, input.isHeartbeatEnabled)
          .andThen((caller) =>
            runScheduleAction(input.service, args, {
              ...caller,
              launchKey: `${request.requestDeliveryId ?? request.requestId}:${toolCallId}`,
              cwd: input.cwd,
              users,
            }),
          )
          .tapError((error) => {
            logger.warn("schedule failed", { ...fields, ...formatTaggedErrorForLog(error) });
          }),
      );
    },
  });
}
