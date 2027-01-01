import {
  formatHeartbeatOutputTarget,
  HEARTBEAT_OK_TOKEN,
} from "@stanley2058/lilac-surface-contracts/heartbeat-session";
import { resolveHeartbeatPromptPaths } from "@stanley2058/lilac-utils";
import {
  isHeartbeatDiscovery,
  type Schedule,
  type ScheduledRun,
} from "@stanley2058/lilac-workflow/schedules/schedule-domain";
import { scheduledRunLines } from "@stanley2058/lilac-workflow/schedules/schedule-prompt";

/** The files of an install can be older than this, so Core says how wakes work and the files say what to do. */
const MECHANICS = [
  "How wakes work now. This replaces older steps in HEARTBEAT.md, the notes, or the skill:",
  "- This session keeps its history between wakes. Build on it instead of reading everything again. Older parts are summarized, so a fact that must last belongs in a schedule's note or a file.",
  "- Everything with a time is a schedule of yours: create it with the schedule tool, and it wakes you here on time, with its note. Put the source, what to check, when to tell the user, where to send it, and when to stop in the note. Do not track due times in files.",
  "- The user does not see this session. To tell them something, send a message with the surface tools. Do it only when something needs them.",
  `- When you are done, reply exactly ${HEARTBEAT_OK_TOKEN}.`,
];

function discoveryLines(): readonly string[] {
  const { heartbeatFilePath, workFilePath } = resolveHeartbeatPromptPaths();
  return [
    "Heartbeat: look for work that needs a follow-up. No person sent a message.",
    `Follow ${heartbeatFilePath}. Notes without a time are in ${workFilePath}.`,
    "Your schedules run by themselves, so do not check them now.",
  ];
}

function firstWakeLines(): readonly string[] {
  const { workFilePath } = resolveHeartbeatPromptPaths();
  return [
    "",
    "No wake of this session has finished yet. Before the work above, move what older wakes tracked in files to schedules:",
    `1. If ${workFilePath} and its topic files hold no matter with a check time, skip steps 2 to 5.`,
    "2. Copy WORK.md and the topics directory to a new directory in heartbeat/archive.",
    "3. List your schedules. An earlier attempt may have created some of them.",
    "4. For each matter with a check time and no schedule, create one: the next check as its time, or a repeating time if it repeats, and the whole topic in the note, with the same destination and stopping condition. An overdue check is due a few minutes from now.",
    "5. Only after its schedule exists, remove that matter from WORK.md and delete its topic file. Leave every other matter as it is.",
    "Do not tell the user about this move unless something could not be moved.",
  ];
}

export function formatHeartbeatWakeText(input: {
  readonly schedule: Schedule;
  readonly run: ScheduledRun;
  readonly nowMs: number;
  /** Zero when nothing was seen since the start. */
  readonly lastActivityAt: number;
  readonly defaultOutputSession: string | undefined;
  readonly isFirstWake: boolean;
}): string {
  const { schedule, run, nowMs, lastActivityAt } = input;
  const time = (at: number) => new Date(at).toISOString();
  const work = isHeartbeatDiscovery(schedule)
    ? discoveryLines()
    : [
        ...scheduledRunLines(schedule, run, nowMs),
        "Do only this follow-up now. If it arrives while you work on something else, finish that work after it. If its goal is met or no longer matters, delete the schedule.",
        ...(schedule.state === "ended"
          ? ["It has no later run. To check again, give it a new time with action 'update'."]
          : []),
      ];
  return [
    ...work,
    ...(input.isFirstWake ? firstWakeLines() : []),
    "",
    `Current time: ${time(nowMs)}.`,
    `Last activity in other conversations: ${lastActivityAt > 0 ? time(lastActivityAt) : "none seen since Core started"}.`,
    formatHeartbeatOutputTarget(input.defaultOutputSession),
    "",
    ...MECHANICS,
  ].join("\n");
}
