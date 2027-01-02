import type { Generation } from "../../engine/simulation";
import type { RunAttempt, SimulatedSchedules, ScheduleUse } from "../../models/schedules";
import type { ScheduleRow, ScheduleRows } from "../../models/schedule-rows";
import { Deadlines } from "./deadline";
import { isRefusedForGood } from "./schedule-defects";
import type { Check, CoreState, Request } from "./state";

/** As `SCHEDULE_LIMITS` in schedule-domain.ts. Core looks this often for what is due. */
const LOOKS_EVERY_MS = 5_000;
const CHECK_FAILURES_BEFORE_A_RUN = 3;
/** When Core tries to hand over a run again. It then gives up, unless it is the only run of its schedule. */
const TRIES_AGAIN_AFTER_MS = [5_000, 30_000, 120_000, 600_000, 600_000, 600_000];
const LAST_RUN_IS_KEPT_MS = 7 * 24 * 60 * 60_000;
/** The case waits for a run that comes within this time. */
const WORTH_WAITING_MS = 150_000;

const ENDED_LATE = "target-ended";
const IN_TIME: ReadonlySet<string> = new Set(["due", "check_failing"]);

export type ScheduleCheck = Check & {
  /** What the case waits for, although Core may have to wait for it too. */
  awaited(): readonly string[];
};

/** What the checks know of one run, whatever becomes of its schedule. */
type Wake = {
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

/** Whether Core may drop a run that it could not hand over. None makes up for the only one of a schedule. */
export function mayGiveUp(attempt: RunAttempt, failures: number): boolean {
  if (failures <= TRIES_AGAIN_AFTER_MS.length) return false;
  const { reason, row, dueAt, expiresAt, startedOn } = attempt;
  if (row?.timing.kind !== "at" || row.nextRunAt !== null || !IN_TIME.has(reason)) return true;
  return startedOn >= (expiresAt ?? dueAt + LAST_RUN_IS_KEPT_MS);
}

function isFailed({ outcome }: RunAttempt): boolean {
  return outcome === "failed" || outcome === "unavailable";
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
  state: CoreState,
  schedules: SimulatedSchedules,
  stored: ScheduleRows,
): ScheduleCheck {
  const { simulation, requests } = state;
  const deadlines = new Deadlines(simulation);
  const wakes = new Map<string, Wake>();
  /** By the ID of the schedule, the row before. */
  const known = new Map<string, ScheduleRow>();
  const epochs = new Map<string, number>();
  const seen = new Set<string>();
  const heard = new Set<string>();
  /** By wake. A one-time run is worth nothing any more after the expiry of its schedule. */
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
    requireWanted(attempt);
    requireText(attempt, wake);
    if (wake.attempts.length === 0) {
      requireOwnTime(attempt, wake);
      requireOneEnd(attempt, wake);
      requireCheck(attempt, wake);
    }
    wake.attempts.push(attempt);
  };

  const isAccepted = ({ attempts }: Wake): boolean =>
    attempts.some(({ outcome }) => outcome === "accepted");

  const failuresOf = ({ attempts }: Wake, generation: Generation | undefined): number =>
    attempts.filter((attempt) => attempt.generation === generation && isFailed(attempt)).length;

  /** A run that Core no longer has to hand over was taken, or somebody has stopped its schedule. */
  const requireDelivered = (before: ScheduleRow, after: ScheduleRow | undefined): void => {
    const id = before.pending?.wakeId;
    if (id === undefined || !after || after.pending?.wakeId === id) return;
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
    const last = wake.attempts.at(-1);
    if (last && mayGiveUp(last, failuresOf(wake, last.generation))) {
      givenUp.add(id);
      return;
    }
    violation(
      "scheduled-run-is-not-dropped",
      before.nextRunAt === null ? "the last run" : "a run",
      `Nobody has taken the run of ${before.name}, and Core has given up after ${wake.attempts.length} tries`,
    );
  };

  /** Nobody hears of an ended schedule again, so its last run must have told of that. */
  const requireLastRun = (row: ScheduleRow): void => {
    if (row.state !== "ended" || row.pending) return;
    // A check that waits leaves nothing to tell.
    if (row.endReason === "completed" && row.hasCheck && row.lastOutcome === "waiting") return;
    const epoch = epochs.get(row.id) ?? 0;
    const isTold = [...wakes.values()].some(
      (wake) =>
        wake.scheduleId === row.id &&
        // A new time does not take back a run that was on its way.
        wake.epoch >= epoch - 1 &&
        (isAccepted(wake) || givenUp.has(wake.id)) &&
        (row.endReason !== "expired" || wake.attempts.at(-1)!.reason === "expired"),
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
    const failures = wake ? failuresOf(wake, core) : 0;
    const triedAt = wake?.attempts.at(-1)?.endedAt ?? 0;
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

  /** Work that the run has to join, because the router knew of it and a model had it by then. */
  const workBeside = (wake: Wake): Request | undefined => {
    const { joins, at, generation } = wake.attempts.at(-1)!;
    if (joins === undefined) return undefined;
    const work = [...requests.values()].find(
      ({ requestId, queue, outcome }) =>
        state.chat.withIds(requestId) === joins && queue === "prompt" && !outcome,
    );
    const isBegun = state.model.calls.some(
      (call) =>
        call.deliveryId === work?.id && call.generation === generation && call.startedAt < at,
    );
    return isBegun ? work : undefined;
  };

  /** One request has the run, and only when that comes too late for the work that it was to join, one more. */
  const requireOneRequest = (request: Request): void => {
    const text = request.texts.at(-1) ?? "";
    const wake = [...wakes.values()].find(({ attempts }) =>
      attempts.some((attempt) => text.includes(attempt.text)),
    );
    if (!wake) return;
    if (!schedules.idsOf(wake.id, requests).includes(request.id))
      violation(
        "scheduled-run-comes-once",
        request.queue,
        `${request.requestId} has a run of ${wake.name} that has a request already`,
      );
    if (request.id !== wake.id || request.queue !== "prompt") return;
    const work = workBeside(wake);
    if (!work) return;
    violation(
      "scheduled-run-joins-the-work",
      request.requestId.split(":")[0]!,
      `The run of ${wake.name} has a request beside ${work.inputs.join(" ") || work.requestId}`,
    );
  };

  const hasStopped = ({ requestId }: Request): boolean =>
    state.cancelled.has(requestId) ||
    [...requests.values()].some(
      (other) =>
        other.requestId === requestId &&
        (other.outcome?.kind === "cancelled" || other.outcome?.kind === "failed"),
    );

  /** What a conversation has accepted reaches its model. */
  const requireReader = (wake: Wake): void => {
    if (heard.has(wake.id) || !isAccepted(wake)) return;
    const request = schedules
      .idsOf(wake.id, requests)
      .flatMap((id) => requests.get(id) ?? [])
      .at(-1);
    const outcome = request?.outcome;
    const isLeft = !request || outcome?.code === ENDED_LATE;
    deadlines.require(
      `${wake.id} has a request ${request?.id}`,
      !isLeft || hasStopped(request!),
      () =>
        violation(
          "scheduled-run-reaches-a-model",
          request ? "late" : "lost",
          `Nothing carries the run of ${wake.name} any more`,
        ),
    );
    if (!outcome || isLeft) return;
    heard.add(wake.id);
    if (outcome.kind !== "completed" || hasStopped(request)) return;
    if (schedules.readers.get(wake.id)?.some(({ complete }) => complete)) return;
    violation(
      "scheduled-run-reaches-a-model",
      outcome.code ?? "completed",
      `The request with the run of ${wake.name} is completed, but no model has read it`,
    );
  };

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
      for (const request of requests.values()) {
        if (seen.has(request.id)) continue;
        seen.add(request.id);
        requireOneRequest(request);
      }
      if (!life?.alive) return;
      const core = life;
      const isHandingOver = [...wakes.values()].some(isOpenIn(core));
      const waiting = rows.filter(({ pending }) => pending).length;
      for (const row of rows) {
        requireRun(row, core, isHandingOver);
        requireHandover(row, core, waiting);
      }
      for (const wake of wakes.values()) requireReader(wake);
    },
    awaited: () => {
      const now = simulation.wallOf("core");
      return stored.all().flatMap((row) => {
        const { name, state: at, nextRunAt, expiresAt, pending, runRequestedAt } = row;
        const request = pending && requests.get(pending.wakeId);
        if (request && isRefusedForGood(request)) return [];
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
