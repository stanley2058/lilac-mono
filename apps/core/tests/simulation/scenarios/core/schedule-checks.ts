import type { Generation } from "../../engine/simulation";
import type { RunAttempt, SimulatedSchedules, ScheduleUse } from "../../models/schedules";
import type { ScheduleRow, ScheduleRows } from "../../models/schedule-rows";
import { Deadlines } from "./deadline";
import type { RunReach } from "./schedule-reach";
import type { Check, CoreState, RunState } from "./state";

/** As `SCHEDULE_LIMITS` in schedule-domain.ts. Core looks this often for what is due. */
const LOOKS_EVERY_MS = 5_000;
const CHECK_FAILURES_BEFORE_A_RUN = 3;
/** When Core tries to hand over a run again. It then gives up, unless it is the only run of its schedule. */
const TRIES_AGAIN_AFTER_MS = [5_000, 30_000, 120_000, 600_000, 600_000, 600_000];
const LAST_RUN_IS_KEPT_MS = 7 * 24 * 60 * 60_000;
/** The case waits for a run that comes within this time. */
const WORTH_WAITING_MS = 150_000;

const IN_TIME: ReadonlySet<string> = new Set(["due", "check_failing"]);

export type ScheduleCheck = Check & {
  /** What the case waits for, although Core may have to wait for it too. */
  awaited(): readonly string[];
};

/** What the checks know of one run, whatever becomes of its schedule. */
export type Wake = {
  readonly id: string;
  readonly scheduleId: string;
  readonly name: string;
  /** When Core stored that it is to come, by its own clock. */
  readonly decidedOn: number;
  readonly seenAt: number;
  readonly attempts: RunAttempt[];
  /** The text that Core has stored for it. */
  text: string | null;
  /** How often the schedule had a new time before. */
  readonly epoch: number;
};

/** The last one in a row of failures says how long the next pause is. */
export function nextTryAfter(failures: number): number {
  const last = TRIES_AGAIN_AFTER_MS.length - 1;
  return failures === 0 ? 0 : TRIES_AGAIN_AFTER_MS[Math.min(failures - 1, last)]!;
}

type TimedRun = Pick<RunAttempt, "reason" | "expiresAt" | "dueAt" | "row">;

export function executionDeadline(run: TimedRun): number {
  if (run.reason === "expired") return Infinity;
  const expiry = run.expiresAt ?? Infinity;
  if (run.row?.timing.kind !== "at" && run.reason !== "requested") return expiry;
  return Math.min(expiry, run.dueAt + LAST_RUN_IS_KEPT_MS);
}

function deadline(run: TimedRun): number {
  // An attempted publication can outlive the receipt that would prevent a second send.
  const pending = run.row?.pending;
  const confirmBy = pending?.text
    ? (pending.retry?.startedAt ?? run.dueAt) + LAST_RUN_IS_KEPT_MS
    : Infinity;
  return Math.min(executionDeadline(run), confirmBy);
}

export function mayGiveUp(attempt: TimedRun, failures: number, now: number): boolean {
  if (now >= deadline(attempt)) return true;
  if (failures <= TRIES_AGAIN_AFTER_MS.length) return false;
  return attempt.row?.timing.kind !== "at" || !IN_TIME.has(attempt.reason);
}

/** Whether the change begins a new count of its times. */
function startsAnew({ input, refused, isDone, after }: ScheduleUse): boolean {
  if (input.action !== "update" || refused !== undefined || !isDone) return false;
  if (after?.state === "ended") return false;
  return (
    input.enabled !== undefined || input.everyMinutes !== undefined || input.expiresAt !== undefined
  );
}

/**
 * A schedule runs at each of its times and once for all that it has missed. Each run reaches a model once, with the
 * latest note, and none comes after a pause, a deletion or the last run at the expiry.
 */
export function scheduleChecks(
  state: RunState & Pick<CoreState, "troubledUntil">,
  schedules: SimulatedSchedules,
  stored: ScheduleRows,
  reach: RunReach,
): ScheduleCheck {
  const { simulation, requests } = state;
  const deadlines = new Deadlines(simulation);
  const wakes = new Map<string, Wake>();
  /** By the ID of the schedule, the row before. */
  const known = new Map<string, ScheduleRow>();
  const epochs = new Map<string, number>();
  /** By wake. Acknowledged notices can later be removed by maintenance. */
  const givenUp = new Set<string>();
  let attempted = 0;
  let used = 0;
  let life: Generation | undefined;
  /** When this life of Core began to work. */
  let readyAt = 0;

  const violation = (invariant: string, operation: string, detail: string): never =>
    simulation.violation({ invariant, operation, detail });

  const wakeOf = (id: string, { id: scheduleId, name }: Pick<ScheduleRow, "id" | "name">): Wake => {
    const wake = wakes.get(id) ?? {
      id,
      scheduleId,
      name,
      decidedOn: simulation.wallOf("core"),
      seenAt: simulation.now,
      attempts: [],
      text: null,
      epoch: epochs.get(scheduleId) ?? 0,
    };
    wakes.set(id, wake);
    return wake;
  };

  /** The runs of the schedule since it last had a new time, without this one. */
  const runsBeside = ({ id, scheduleId, epoch }: Wake): readonly Wake[] =>
    [...wakes.values()].filter(
      (other) =>
        other.id !== id &&
        other.scheduleId === scheduleId &&
        other.epoch === epoch &&
        other.attempts.length > 0,
    );

  const requireTiming = ({ id, attempts, name }: Wake): void => {
    const first = schedules.readers.get(id)?.[0];
    if (!first) return;
    // An unconfirmed retry carries the text of the original publication.
    const run = attempts.find(({ text }) => first.texts.some((part) => part.includes(text)));
    if (!run || run.reason !== "due") return;
    const { text, row } = run;
    // The write that reserves delivery can take time after the prompt has been composed.
    const composedAt = row?.pending?.retry?.startedAt ?? run.startedOn;
    if (composedAt - run.dueAt <= LOOKS_EVERY_MS) return;
    const seconds = Math.floor((composedAt - run.dueAt) / 1000);
    const skipped =
      row?.timing.kind === "every" ? Math.floor(seconds / (row.timing.minutes * 60)) : 0;
    if (
      text.includes("was due at") &&
      text.includes(`${seconds} seconds late`) &&
      (!skipped || text.includes(`Skipped ${skipped} later occurrence`))
    )
      return;
    violation(
      "late-schedule-tells-the-model",
      run.reason,
      `The first model input for ${name} omits its due time, ${seconds} seconds of delay or ${skipped} skipped occurrences`,
    );
  };

  /** A paused schedule still runs when somebody asks for it after the pause. */
  const isAskedFor = ({ name, reason }: RunAttempt): boolean => {
    const own = schedules.uses.filter((use) => use.name === name && use.refused === undefined);
    const pausedAt = own.findLastIndex(({ input }) => input.enabled === false);
    return (
      reason === "requested" &&
      own.slice(pausedAt + 1).some(({ input }) => input.action === "run_now")
    );
  };

  const requireWanted = (attempt: RunAttempt): void => {
    const { name, row, wakeId, reason } = attempt;
    const isOn = row !== undefined && (row.state !== "paused" || isAskedFor(attempt));
    if (isOn && row.pending?.wakeId === wakeId) return;
    violation(
      "scheduled-run-is-wanted",
      row?.state ?? "deleted",
      `${name} is ${row?.state ?? "deleted"}, and still has a run: ${reason}`,
    );
  };

  /** Somebody may have taken an earlier attempt without an answer, so a repetition says the same. */
  const requireText = (attempt: RunAttempt, wake: Wake): void => {
    const { name, text, row } = attempt;
    const unclear = wake.attempts.findLast(
      ({ outcome }) => outcome === undefined || outcome === "failed",
    );
    const kept = unclear?.text ?? wake.text;
    if (kept !== null) {
      if (text === kept) return;
      violation(
        "scheduled-run-keeps-its-text",
        attempt.reason,
        `A repeated run of ${name} differs`,
      );
    }
    const edited = schedules.uses.findLast((use) => use.name === name && use.after)?.after;
    const { revision, note } = edited && edited.revision > row!.revision ? edited : row!;
    if (text.includes(`\nNote, revision ${revision}:\n<schedule_note>\n${note}\n</schedule_note>`))
      return;
    violation(
      "scheduled-run-has-the-latest-note",
      attempt.reason,
      `A run of ${name} does not have revision ${revision} of its note: ${note}`,
    );
  };

  /** A time that has passed while Core was away or busy has no run besides the next one. */
  const requireOwnTime = ({ name, reason, dueAt, startedOn }: RunAttempt, wake: Wake): void => {
    if (simulation.clockChanges === 0 && dueAt > startedOn)
      violation("scheduled-time-runs-once", "early", `${name} runs before its time`);
    if (!IN_TIME.has(reason)) return;
    const earlier = runsBeside(wake).findLast(({ attempts }) => IN_TIME.has(attempts[0]!.reason));
    if (!earlier || dueAt > earlier.decidedOn) return;
    violation(
      "scheduled-time-runs-once",
      reason,
      `${name} has a run for ${dueAt}, but the one before was decided only at ${earlier.decidedOn}`,
    );
  };

  const requireOneEnd = (attempt: RunAttempt, wake: Wake): void => {
    const { name, reason, expiresAt, row, startedOn } = attempt;
    const last = runsBeside(wake).find(({ attempts }) => attempts.at(-1)!.reason === "expired");
    if (last) violation("schedule-expires-once", reason, `${name} runs again after its last run`);
    const isOver = row!.state === "active" && expiresAt !== null && expiresAt <= startedOn;
    if (reason !== "expired" && isOver && wake.text === null)
      violation(
        "schedule-expires-once",
        "not told",
        `${name} is over, and its run does not say so`,
      );
    if (reason === "expired" && !(expiresAt! <= startedOn) && simulation.clockChanges === 0)
      violation("schedule-expires-once", "early", `${name} ends before its time`);
  };

  /** Only a check that has passed starts a run, and one that keeps failing. */
  const requireCheck = ({ name, reason, row, text, hasCheck }: RunAttempt, wake: Wake): void => {
    if (!hasCheck || !IN_TIME.has(reason)) return;
    const ended = schedules.checks.filter(
      (check) => check.name === name && check.endedAt !== undefined && !check.isStopped,
    );
    const last = ended.at(-1);
    const complain = (): never =>
      violation(
        "schedule-check-decides",
        reason,
        `${name} runs (${reason}), but its last check ${last?.verdict ?? "never ended"}`,
      );
    if (reason === "due") {
      if (last?.verdict !== "passes" || !text.includes(JSON.stringify(last.output))) complain();
      return;
    }
    const isOnce = row!.timing.kind === "at" || wake.epoch > 0;
    const failed = ended.length - 1 - ended.findLastIndex(({ verdict }) => !isBroken(verdict));
    if (failed < (isOnce ? 1 : CHECK_FAILURES_BEFORE_A_RUN)) complain();
  };

  const follow = (attempt: RunAttempt): void => {
    const { wakeId, name, scheduleId } = attempt;
    const wake = wakeOf(wakeId, { id: scheduleId, name });
    if (attempt.startedOn >= deadline(attempt))
      violation(
        "schedule-expires-once",
        "late attempt",
        `${name} starts ${attempt.reason} after its deadline`,
      );
    requireWanted(attempt);
    requireText(attempt, wake);
    if (wake.attempts.length === 0) {
      requireOwnTime(attempt, wake);
      requireOneEnd(attempt, wake);
      requireCheck(attempt, wake);
    }
    wake.attempts.push(attempt);
  };

  const isAccepted = ({ id, attempts }: Wake): boolean => {
    if (attempts.some(({ outcome }) => outcome === "accepted")) return true;
    if (attempts.length === 0 || requests.get(id)?.outcome?.code === "record-damaged") return false;
    return (
      state.records.read(
        "SELECT 1 FROM request_delivery_records WHERE request_delivery_id = ? AND state IN ('accepted', 'terminal')",
        id,
      ).length > 0
    );
  };

  const isPutAway = ({ endReason, session }: ScheduleRow): boolean =>
    endReason === "conversation_closed" && reach.wasClosed(session);

  const reportedMiss = (row: ScheduleRow, id: string, dueAt: number): boolean => {
    if (givenUp.has(id)) return true;
    const [notice] = state.records.read<{ text: string; readAt: number | null }>(
      "SELECT text, read_at AS readAt FROM conversation_disruptions WHERE session_id = ? AND key = ?",
      row.session,
      `schedule:${id}`,
    );
    if (!notice) return false;
    // Acknowledging the notice erases its text but keeps the receipt for this exact wake.
    if (notice.readAt === null && !notice.text.includes(new Date(dueAt).toISOString()))
      return false;
    givenUp.add(id);
    return true;
  };

  /** A run that Core no longer has to hand over was taken, or somebody has stopped its schedule. */
  const requireDelivered = (before: ScheduleRow, after: ScheduleRow | undefined): void => {
    const id = before.pending?.wakeId;
    if (id === undefined || !after || after.pending?.wakeId === id) return;
    if (isPutAway(after)) return;
    const wake = wakes.get(id)!;
    const isPaused =
      after.state === "paused" &&
      schedules.uses.some(
        ({ input, name, refused, endedAt = Infinity }) =>
          name === before.name &&
          input.enabled === false &&
          refused === undefined &&
          endedAt >= wake.seenAt,
      );
    if (isAccepted(wake) || isPaused) return;
    const now = simulation.wallOf("core");
    const damaged = requests.get(id)?.outcome?.code === "record-damaged";
    // The expiry notice can be accepted between observations. requireLastRun verifies that delivery.
    if (
      before.pending?.text === null &&
      before.expiresAt !== null &&
      now >= before.expiresAt &&
      after.endReason === "expired" &&
      (!after.pending || after.pending.reason === "expired")
    )
      return;
    const run = { ...before.pending!, row: before, expiresAt: before.expiresAt };
    const missed = run.text === null ? "Missed" : "Missed delivery confirmation";
    if (
      (damaged || mayGiveUp(run, wake.attempts.length, now)) &&
      after.lastError?.includes(damaged ? "damaged" : missed) &&
      reportedMiss(before, id, run.dueAt)
    )
      return;
    violation(
      "scheduled-run-is-not-dropped",
      before.nextRunAt === null ? "the last run" : "a run",
      `Nobody has taken the run of ${before.name}, and Core has given up after ${wake.attempts.length} tries`,
    );
  };

  /** Nobody hears of an ended schedule again, so its last run must have told of that. */
  const requireLastRun = (row: ScheduleRow): void => {
    if (row.state !== "ended" || row.pending || isPutAway(row)) return;
    // A check that waits leaves nothing to tell.
    if (row.endReason === "completed" && row.hasCheck && row.lastOutcome === "waiting") return;
    if (row.timing.kind === "at" && row.lastError?.includes("Missed")) {
      const dueAt = row.timing.at;
      const reason = row.lastOutcome === "failed" ? "check_failing" : "due";
      const id = schedules.wakeIdOf(row.id, reason, dueAt);
      const expired =
        simulation.wallOf("core") >=
        Math.min(row.expiresAt ?? Infinity, dueAt + LAST_RUN_IS_KEPT_MS);
      if ((givenUp.has(id) || expired) && reportedMiss(row, id, dueAt)) return;
    }
    const epoch = epochs.get(row.id) ?? 0;
    const isTold = [...wakes.values()].some(
      (wake) =>
        wake.scheduleId === row.id &&
        // A new time does not take back a run that was on its way.
        wake.epoch >= epoch - 1 &&
        (isAccepted(wake) || givenUp.has(wake.id)) &&
        (row.endReason !== "expired" ||
          wake.attempts.at(-1)?.reason === "expired" ||
          // A user can remove the expiry after a one-time reminder was already reported missed.
          (row.timing.kind === "at" &&
            givenUp.has(wake.id) &&
            wake.attempts.at(-1)?.dueAt === row.timing.at)),
    );
    if (isTold) return;
    violation(
      "ended-schedule-had-its-last-run",
      String(row.endReason),
      `${row.name} has ended (${row.endReason}), and nobody was told`,
    );
  };

  const isOverdue = (row: ScheduleRow): boolean => {
    if (row.pending) return false;
    if (row.runRequestedAt !== null) return true;
    if (row.state !== "active") return false;
    const now = simulation.wallOf("core");
    return [row.nextRunAt, row.expiresAt].some((at) => at !== null && at <= now);
  };

  const requireRun = (row: ScheduleRow, core: Generation, isHandingOver: boolean): void => {
    const isChecking = schedules.checks.some(
      ({ name, generation, endedAt }) =>
        name === row.name && generation === core && endedAt === undefined,
    );
    deadlines.require(
      `${row.id} is due ${row.nextRunAt} ${row.runRequestedAt}`,
      !isOverdue(row) || isChecking || isHandingOver,
      () =>
        violation(
          "schedule-runs-on-time",
          row.runRequestedAt === null ? row.timing.kind : "requested",
          `${row.name} is due, and Core does nothing for it`,
        ),
      readyAt + LOOKS_EVERY_MS,
    );
  };

  /** Core hands one run after the other to a conversation, and a run of the heartbeat does not wait for quiet. */
  const requireHandover = (row: ScheduleRow, core: Generation, waiting: number): void => {
    const wake = row.pending ? wakes.get(row.pending.wakeId)! : undefined;
    const open = wake?.attempts.find(
      ({ generation, endedAt }) => generation === core && endedAt === undefined,
    );
    const failures = wake?.attempts.length ?? 0;
    const triedAt = wake?.attempts.at(-1)?.at ?? 0;
    const since = open ? open.at : failures === 0 ? 0 : triedAt + nextTryAfter(failures);
    const isBusyWithOther = !open && [...wakes.values()].some(isOpenIn(core));
    deadlines.require(
      `${row.id} hands over ${wake?.id} ${failures} ${open ? "now" : "later"}`,
      !wake || isBusyWithOther,
      () =>
        violation(
          "scheduled-run-is-handed-over",
          `${row.platform} ${open ? "begun" : "waiting"}`,
          `${row.name} has a run (${row.pending!.reason}), and Core does not hand it over`,
        ),
      Math.max(readyAt, state.troubledUntil, since) + waiting * LOOKS_EVERY_MS,
    );
  };

  const isOpenIn =
    (core: Generation) =>
    ({ attempts }: Wake): boolean =>
      attempts.some(({ generation, endedAt }) => generation === core && endedAt === undefined);

  const isForgotten = ({ state: at, updatedAt }: ScheduleRow): boolean =>
    at === "ended" && simulation.wallOf("core") - updatedAt >= LAST_RUN_IS_KEPT_MS;

  const requireKept = (before: ScheduleRow): void => {
    known.delete(before.id);
    const isDeleted = schedules.uses.some(
      ({ input, name }) => input.action === "delete" && name === before.name,
    );
    if (isDeleted || isForgotten(before)) return;
    violation("schedule-is-kept", before.state, `${before.name} is gone, and nobody deleted it`);
  };

  const followRows = (rows: readonly ScheduleRow[]): void => {
    for (const row of rows) {
      if (row.pending) wakeOf(row.pending.wakeId, row).text = row.pending.text;
      const before = known.get(row.id);
      if (before === row) continue;
      if (before) requireDelivered(before, row);
      known.set(row.id, row);
      requireLastRun(row);
    }
    for (const before of known.values())
      if (!rows.some(({ id }) => id === before.id)) requireKept(before);
  };

  return {
    check() {
      const { live } = state;
      if (live?.generation !== life) readyAt = simulation.now;
      life = live?.generation;
      for (const use of schedules.uses.slice(used)) {
        used += 1;
        const { id } = use.before ?? {};
        if (id !== undefined && startsAnew(use)) epochs.set(id, (epochs.get(id) ?? 0) + 1);
      }
      for (const attempt of schedules.attempts.slice(attempted)) {
        attempted += 1;
        follow(attempt);
      }
      const rows = stored.all();
      followRows(rows);
      for (const wake of wakes.values()) requireTiming(wake);
      reach.look([...wakes.values()]);
      if (!life?.alive) return;
      const core = life;
      const isHandingOver = [...wakes.values()].some(isOpenIn(core));
      const waiting = rows.filter(({ pending }) => pending).length;
      for (const row of rows) {
        requireRun(row, core, isHandingOver);
        requireHandover(row, core, waiting);
      }
      reach.requireReaders([...wakes.values()].filter(isAccepted));
    },
    awaited: () => {
      const now = simulation.wallOf("core");
      return stored.all().flatMap((row) => {
        const { name, state: at, nextRunAt, expiresAt, pending, runRequestedAt } = row;
        if (pending || runRequestedAt !== null) return [`${name} has a run that nobody has taken`];
        if (at !== "active") return [];
        const next = Math.min(nextRunAt ?? Infinity, expiresAt ?? Infinity);
        return next - now <= WORTH_WAITING_MS ? [`${name} runs at ${next}`] : [];
      });
    },
  };
}

function isBroken(verdict: string): boolean {
  return verdict === "fails" || verdict === "hangs";
}
