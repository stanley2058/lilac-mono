import type { SimulatedSchedules, ScheduleUse } from "../../models/schedules";
import type { ScheduleRow } from "../../models/schedule-rows";
import type { Check, CoreState } from "./state";

/** A cron expression of a case is due at least this often, so an expiry after that is later than the first run. */
const FIRST_RUN_WITHIN_MS = 120_000;

/** The note as an accepted change leaves it. */
export function changedNote(
  note: string,
  { note: text, edits = [] }: Pick<ScheduleUse["input"], "note" | "edits">,
): string {
  return edits.reduce(
    (edited, { oldText, newText }) => edited.replace(oldText, newText),
    text ?? note,
  );
}

/** Why the tool may refuse to create this. */
function mayRefuse({ input, startedOn, isHeartbeatEnabled }: ScheduleUse): boolean {
  if (input.target === "heartbeat" && !isHeartbeatEnabled) return true;
  if (input.at !== undefined && Date.parse(input.at) <= startedOn) return true;
  return !!input.expiresAt && Date.parse(input.expiresAt) <= startedOn + FIRST_RUN_WITHIN_MS;
}

/** Each call of the schedule tool does what it was asked, and nothing else, and says so. */
export function scheduleToolChecks(
  { simulation }: Pick<CoreState, "simulation">,
  schedules: SimulatedSchedules,
  /** The session that a message of a user is in. */
  sessionOf: (message: string) => string | undefined,
): Check {
  let checked = 0;

  const complain = ({ name, input, toolCallId }: ScheduleUse, what: string): never =>
    simulation.violation({
      invariant: "schedule-tool-does-what-it-says",
      operation: what,
      detail: `${toolCallId} (${input.action} ${name}): ${what}`,
    });

  const requireCreated = (use: ScheduleUse): void => {
    const { input, name, after, refused, stored, isHeartbeatEnabled } = use;
    const same = stored.filter((row) => row.name === name);
    if (same.length > 1) complain(use, "one create makes two schedules");
    if (refused !== undefined) {
      if (!mayRefuse(use)) complain(use, `a create is refused: ${refused}`);
      return;
    }
    // A create that is repeated late can find its schedule deleted, and then it is a new one.
    if (!after) return complain(use, "a create leaves nothing");
    const isForHeartbeat = input.target === "heartbeat";
    if (isForHeartbeat && !isHeartbeatEnabled) complain(use, "a heartbeat that is off takes work");
    if ((after.platform === "heartbeat") !== isForHeartbeat)
      complain(use, "a schedule is in the wrong place");
  };

  const requireList = (use: ScheduleUse): void => {
    const listed = (use.result?.schedules ?? []) as readonly { readonly id: string }[];
    const own = sessionOf(use.toolCallId);
    const expected = use.stored.filter(({ session }) => session === own);
    const isRight =
      listed.length === expected.length &&
      expected.every(({ id }) => listed.some((schedule) => schedule.id === id));
    if (!isRight) complain(use, "the list is not what Core has stored");
  };

  /** Somebody who has read an older note must not overwrite what another has written since. */
  const requireEdit = (use: ScheduleUse, before: ScheduleRow, after: ScheduleRow): void => {
    const { input, refused } = use;
    if (input.revision !== before.revision) {
      if (refused === undefined || after.note !== before.note)
        complain(use, "an edit of an old note is taken");
      return;
    }
    if (refused !== undefined) complain(use, `an edit is refused: ${refused}`);
    if (after.note !== changedNote(before.note, input)) complain(use, "an edit is not stored");
  };

  const requireUpdated = (use: ScheduleUse, before: ScheduleRow, after: ScheduleRow): void => {
    const { input, refused, startedOn } = use;
    if (input.note !== undefined || input.edits !== undefined)
      return requireEdit(use, before, after);
    if (refused !== undefined) return;
    if (input.enabled === false && (after.state !== "paused" || after.pending || after.nextRunAt))
      complain(use, "a pause leaves a run");
    const isOn = after.state === "active";
    if (input.everyMinutes !== undefined && isOn && !(after.nextRunAt! > startedOn))
      complain(use, "a new time is not in the future");
    if (input.expiresAt === null && after.expiresAt !== null) complain(use, "an expiry stays");
  };

  const requireChanged = (use: ScheduleUse): void => {
    const { input, before, after, result, refused } = use;
    if (!before) {
      if (refused === undefined) complain(use, "a schedule that is gone can be used");
      return;
    }
    if (input.action === "delete") {
      if (after || refused) complain(use, "a delete leaves the schedule");
      return;
    }
    if (!after) return complain(use, "a schedule is gone");
    switch (input.action) {
      case "update":
        return requireUpdated(use, before, after);
      case "get":
        if (result?.note !== after.note) complain(use, "the note is not what Core has stored");
        return;
      case "run_now":
        if (before.state !== "ended" && after.runRequestedAt === null)
          complain(use, "a run that was asked for is not noted");
        return;
      default:
    }
  };

  return {
    check() {
      // A call is over in the event in which it began, or its life ended in it.
      for (const use of schedules.uses.slice(checked)) {
        checked += 1;
        if (!use.isDone || use.refused === "ScheduleStoreFailed") continue;
        if (use.input.action === "create") requireCreated(use);
        else if (use.input.action === "list") requireList(use);
        else requireChanged(use);
      }
    },
  };
}
