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
  "- A matter that you can date or poll is a schedule of yours: create it with the schedule tool, and it wakes you here on time, with its note. Put who asked for it (the user or you), the source, what to check, when to tell the user, where to send it, and when to stop in the note. Put other matters in WORK.md, and do not add due times to files.",
  "- Before you create a schedule, use action 'list' with all: true. One of yours covers the matter when it has the same purpose and destination, is for the same person, and does all that the matter needs, or can after an update. Update it if it is active, and create nothing if it is paused. Also create nothing when an active or paused one of a conversation (otherConversation) has the same purpose, and either you found the matter yourself or it reports where the user wants it, which is the default destination if they named none. You cannot read or change those of conversations, so read the conversation if the entry leaves it unclear.",
  "- Before you follow a new matter, look in heartbeat/archive. One that the user stopped stays stopped until they ask for it again.",
  "- Before you delete a schedule of yours, look at its entry and note. Keep it while it shows runPending or its note has a finding that was not sent, and whenever you are in doubt.",
  "- The user does not see this session. To tell them something, send a message with the surface tools. Do it only when something needs them.",
  `- When you are done, reply exactly ${HEARTBEAT_OK_TOKEN}.`,
];

function discoveryLines(): readonly string[] {
  const { heartbeatFilePath, workFilePath } = resolveHeartbeatPromptPaths();
  return [
    "Heartbeat: look for work that needs a follow-up. No person sent a message.",
    `Follow ${heartbeatFilePath}. Notes without a time are in ${workFilePath}.`,
    "First tidy your active schedules. They are also your inbox, because conversations put work there. Use the schedule tool, action 'list' with all: true, and read the notes of yours with get. Delete one of yours, by the rule for deletions below, when:",
    "- another of yours has the same purpose and destination, is for the same person, and can do all that both notes ask for. Move what it lacks into its note first. Keep the one that the user asked for.",
    "- you started it yourself, and an active or paused one of a conversation (otherConversation) has the same purpose, wherever it reports.",
    "- its goal is met, or it no longer matters.",
    "If the lastCheck of one has the outcome 'failed', try its current check, if it has one, and repair it if it still fails.",
    "Leave paused and ended ones alone. An ended one can still have a run to deliver, and is removed after a week. Leave the work of each schedule to its own run.",
  ];
}

function firstWakeLines(): readonly string[] {
  const { workFilePath } = resolveHeartbeatPromptPaths();
  return [
    "",
    "No wake of this session has finished yet. Before the work above, move what older wakes tracked in files to schedules:",
    `1. If ${workFilePath} and its topic files hold no matter with a check time, skip steps 2 to 5.`,
    "2. Copy WORK.md and the topics directory to a new directory in heartbeat/archive.",
    "3. List schedules with all: true. An earlier attempt may have created some of them.",
    "4. For each matter with a check time, create a schedule, unless an active or paused one covers it: the next check as its time, or a repeating time if it repeats, and the whole topic in the note, with the same destination and stopping condition. An overdue check is due a few minutes from now.",
    "5. Remove such a matter from WORK.md and delete its topic file only when a schedule does all that it asks for, at the times it promised, and each finding that was not sent is in the note of one of yours. Leave every other matter as it is.",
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
        run.reason === "expired"
          ? "Handle only the expiry notice."
          : "Do only this follow-up now. If it arrives while you work on something else, finish that work after it. If its goal is met or no longer matters, delete the schedule, by the rule for deletions below.",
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
