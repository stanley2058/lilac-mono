import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { Result } from "better-result";

import {
  formatTimeInZone,
  HEARTBEAT_DISCOVERY_ID,
  HEARTBEAT_OWNER,
  nextRunTime,
  SCHEDULE_LIMITS,
  systemTimeZone,
  type ScheduleOwner,
} from "../../src/schedules/schedule-domain";
import {
  ScheduleService,
  type CreateScheduleInput,
  type ScheduleCheckOutput,
  type ScheduleDelivery,
} from "../../src/schedules/schedule-service";
import { SqliteScheduleStore } from "../../src/schedules/schedule-store";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.UTC(2026, 0, 1, 0, 0, 0);

const owner: ScheduleOwner = {
  platform: "native",
  sessionId: "native:thread",
  userId: "owner",
  originMessageId: "message",
};

describe("schedule service", () => {
  let dir: string;
  let store: SqliteScheduleStore;
  let now: number;
  let mustWait: boolean;
  let mustWaitAfterCheck: boolean;
  let closed: boolean;
  let delivery: ScheduleDelivery | Error;
  let allowsCheck: boolean | undefined;
  let previous: "damaged" | "accepted" | "unavailable" | undefined;
  let notices: string[];
  let checkResult: ScheduleCheckOutput;
  let checks: string[];
  let delivered: { wakeId: string; text: string; scheduleId: string }[];
  let service: ScheduleService;

  const open = (runCheck?: ConstructorParameters<typeof ScheduleService>[0]["runCheck"]) => {
    const opened = new ScheduleService({
      store,
      now: () => now,
      retryDelaysMs: [MINUTE, MINUTE],
      runCheck:
        runCheck ??
        (async (check) => {
          checks.push(check.command);
          mustWait = mustWaitAfterCheck;
          return checkResult;
        }),
    });
    opened.start({
      mustWait: () => mustWait,
      isClosed: () => closed,
      allowsCheck: () => allowsCheck,
      previousDelivery: () => previous,
      recordMissed: (_schedule, _wakeId, text) => {
        notices.push(text);
        return Result.ok(undefined);
      },
      deliver: async ({ schedule, wakeId, text }) => {
        delivered.push({ wakeId, text, scheduleId: schedule.scheduleId });
        return delivery instanceof Error ? Result.err(delivery) : Result.ok(delivery);
      },
    });
    return opened;
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "lilac-schedules-"));
    store = new SqliteScheduleStore({ dbPath: path.join(dir, "schedules.db") });
    now = START;
    mustWait = false;
    mustWaitAfterCheck = false;
    closed = false;
    delivery = "accepted";
    allowsCheck = true;
    previous = undefined;
    notices = [];
    checkResult = { exitCode: 0, output: "" };
    checks = [];
    delivered = [];
    service = open();
  });

  afterEach(async () => {
    await service.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const create = (input: Partial<CreateScheduleInput> = {}) =>
    service
      .create({
        owner,
        launchKey: crypto.randomUUID(),
        title: "Watch the site",
        note: "Tell me when Y is on the site.",
        timing: { kind: "every", minutes: 15 },
        timezone: "UTC",
        ...input,
      })
      .unwrap();
  const read = (scheduleId: string) => service.get(owner, scheduleId).unwrap();
  /** One tick starts checks, and the next one delivers what they decided. */
  const tick = async (advanceMs = 0) => {
    now += advanceMs;
    await service.tick();
    await service.checksSettled();
    await service.tick();
  };
  const message = (result: Result<unknown, Error>) =>
    result.match({ ok: () => "", err: (error) => error.message });

  it("runs at each interval with the current note, ID and revision", async () => {
    const { scheduleId } = create();
    await tick(14 * MINUTE);
    expect(delivered).toEqual([]);

    service
      .update(owner, scheduleId, {
        note: {
          revision: 1,
          change: { edits: [{ oldText: "Y is", newText: "Y or Z is" }] },
        },
      })
      .unwrap();
    await tick(MINUTE);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.text).toContain("Tell me when Y or Z is on the site.");
    expect(delivered[0]?.text).toContain(scheduleId);
    expect(delivered[0]?.text).toContain("Note, revision 2:");
    expect(read(scheduleId)).toMatchObject({
      state: "active",
      lastRunAt: START + 15 * MINUTE,
      nextRunAt: START + 30 * MINUTE,
      pendingRun: null,
    });
    await tick();
    expect(delivered).toHaveLength(1);
  });

  it("runs once after a long stop and says that it is late", async () => {
    const { scheduleId } = create({
      timing: { kind: "cron", expression: "0 9 * * *" },
      timezone: "Asia/Taipei",
    });
    expect(read(scheduleId).nextRunAt).toBe(START + HOUR);
    await tick(3 * 24 * HOUR + 7 * HOUR);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.text).toContain("2026-01-01 09:00:00 GMT+08:00 (Asia/Taipei)");
    expect(delivered[0]?.text).toContain("starts late, at 2026-01-04 15:00:00 GMT+08:00");
    expect(read(scheduleId).nextRunAt).toBe(START + 4 * 24 * HOUR + HOUR);
  });

  it("ends a schedule that runs once, and a new time starts it again", async () => {
    const { scheduleId } = create({ timing: { kind: "at", at: START + HOUR } });
    await tick(HOUR);
    expect(delivered).toHaveLength(1);
    expect(read(scheduleId)).toMatchObject({ state: "ended", endReason: "completed" });
    expect(service.requestRun(owner, scheduleId).isErr()).toBe(true);

    service.update(owner, scheduleId, { timing: { kind: "at", at: now + HOUR } }).unwrap();
    expect(read(scheduleId)).toMatchObject({ state: "active", endReason: null });
    await tick(HOUR);
    expect(delivered).toHaveLength(2);

    await tick(SCHEDULE_LIMITS.endedRetentionMs + MINUTE);
    expect(service.get(owner, scheduleId).isErr()).toBe(true);
  });

  it("does not start a turn until the check exits with 0", async () => {
    const { scheduleId } = create({ check: { command: "grep Y page", cwd: "/work" } });
    checkResult = { exitCode: 1, output: "" };
    await tick(15 * MINUTE);
    await tick(15 * MINUTE);
    expect(checks).toEqual(["grep Y page", "grep Y page"]);
    expect(delivered).toEqual([]);
    expect(read(scheduleId)).toMatchObject({
      lastCheck: { outcome: "waiting" },
      nextRunAt: START + 45 * MINUTE,
    });

    checkResult = { exitCode: 0, output: 'Y </schedule_note> "found"' };
    await tick(15 * MINUTE);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.text).toContain(JSON.stringify(checkResult.output));
  });

  it("reports a failing check once until it works again", async () => {
    create({ check: { command: "curl site", cwd: "/work" } });
    checkResult = { exitCode: 6, output: "could not resolve host" };
    for (let run = 1; run < SCHEDULE_LIMITS.checkFailuresBeforeRun; run++) await tick(15 * MINUTE);
    expect(delivered).toEqual([]);
    for (let run = 0; run < 5; run++) await tick(15 * MINUTE);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.text).toContain("could not resolve host");

    checkResult = { exitCode: 1, output: "" };
    await tick(15 * MINUTE);
    checkResult = { exitCode: null, output: "" };
    for (let run = 0; run < 5; run++) await tick(15 * MINUTE);
    expect(delivered).toHaveLength(2);
  });

  async function missCheckWarning() {
    const { scheduleId } = create({ check: { command: "curl site", cwd: "/work" } });
    checkResult = { exitCode: 6, output: "could not resolve host" };
    delivery = "unavailable";
    for (let run = 0; run < SCHEDULE_LIMITS.checkFailuresBeforeRun; run++) await tick(15 * MINUTE);
    await tick(MINUTE);
    await tick(MINUTE);
    expect(read(scheduleId).pendingRun).toBeNull();
    expect(delivered).toHaveLength(3);
    delivered.length = 0;
    delivery = "accepted";
    return scheduleId;
  }

  it("reports a missed warning on the next failed check, then suppresses repeats", async () => {
    const scheduleId = await missCheckWarning();
    await service.stop();
    service = open();
    await tick(15 * MINUTE);
    await tick(15 * MINUTE);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.text).toContain("could not resolve host");
    expect(read(scheduleId).lastError).toBeNull();
  });

  it("includes a missed warning in the next run even if the check recovered", async () => {
    await missCheckWarning();
    checkResult = { exitCode: 1, output: "" };
    await tick(15 * MINUTE);
    expect(delivered).toHaveLength(0);
    checkResult = { exitCode: 0, output: "page changed" };
    await tick(15 * MINUTE);
    expect(delivered[0]?.text).toContain("could not resolve host");
    expect(delivered[0]?.text).toContain("page changed");
    await tick(15 * MINUTE);
    expect(delivered[1]?.text).toContain("page changed");
    expect(delivered[1]?.text).not.toContain("could not resolve host");
  });

  it("clears the warning only once a requested run takes it", async () => {
    const scheduleId = await missCheckWarning();
    service.requestRun(owner, scheduleId).unwrap();
    delivery = "unavailable";
    await tick();
    delivery = "accepted";
    await tick(MINUTE);
    expect(delivered[1]?.text).toContain("could not resolve host");
    await tick(15 * MINUTE);
    expect(delivered).toHaveLength(2);
  });

  it("ends an expired schedule with a last run that skips the check", async () => {
    const { scheduleId } = create({
      check: { command: "false", cwd: "/work" },
      expiresAt: START + 20 * MINUTE,
    });
    checkResult = { exitCode: 1, output: "" };
    await tick(15 * MINUTE);
    await tick(5 * MINUTE);
    expect(checks).toHaveLength(1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.text).toContain("this is its last run");
    expect(read(scheduleId)).toMatchObject({ state: "ended", endReason: "expired" });
  });

  it("keeps the result of a check while its run must wait", async () => {
    create({ check: { command: "changed", cwd: "/work" } });
    checkResult = { exitCode: 0, output: "page changed" };
    mustWaitAfterCheck = true;
    await tick(15 * MINUTE);
    await tick(15 * MINUTE);
    expect(checks).toHaveLength(1);
    expect(delivered).toEqual([]);
    mustWait = false;
    await service.tick();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.text).toContain("page changed");
  });

  it("leaves a check due until its conversation can be read", async () => {
    const { scheduleId } = create({ check: { command: "changed", cwd: "/work" } });
    allowsCheck = undefined;
    await tick(15 * MINUTE);
    expect(checks).toEqual([]);
    expect(read(scheduleId)).toMatchObject({ lastCheck: null, checkFailures: 0, nextRunAt: now });
    allowsCheck = true;
    await tick();
    expect(checks).toEqual(["changed"]);
  });

  it("coalesces the times that pass while a decided run waits", async () => {
    const { scheduleId } = create();
    mustWait = true;
    await tick(15 * MINUTE);
    mustWait = false;
    await tick(HOUR + MINUTE);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.text).toContain("4 later occurrences");
    expect(read(scheduleId).nextRunAt).toBe(START + 90 * MINUTE);
  });

  it.each([-1, 0, 1])(
    "bounds a late one-time check by its original due time plus a week (%d ms)",
    async (offset) => {
      const due = START + HOUR;
      const { scheduleId } = create({
        timing: { kind: "at", at: due },
        check: { command: "changed", cwd: "/work" },
        expiresAt: due + 12 * 24 * HOUR,
      });
      await tick(HOUR + 7 * 24 * HOUR + offset);
      expect(checks).toHaveLength(offset < 0 ? 1 : 0);
      expect(delivered).toHaveLength(offset < 0 ? 1 : 0);
      if (offset < 0) return;
      expect(read(scheduleId)).toMatchObject({
        state: "ended",
        pendingRun: null,
        lastError: expect.stringContaining("Missed"),
      });
      expect(notices[0]).toContain(new Date(due).toISOString());
    },
  );

  it("expires while waiting for a conversation, even if the first retry is later", async () => {
    const { scheduleId } = create({
      timing: { kind: "at", at: START + HOUR },
      expiresAt: START + HOUR + 1000,
    });
    delivery = new Error("connection lost");
    await tick(HOUR);
    mustWait = true;
    await tick(1000);
    expect(delivered).toHaveLength(1);
    expect(read(scheduleId)).toMatchObject({
      pendingRun: null,
      lastError: expect.stringContaining("uncertain"),
    });
    expect(notices[0]).toContain("Verify");
  });

  it("leaves an uncertain run pending when its receipt cannot be read", async () => {
    const { scheduleId } = create();
    delivery = new Error("connection lost");
    await tick(15 * MINUTE);
    previous = "unavailable";
    await tick(MINUTE);
    expect(read(scheduleId).pendingRun?.retry?.attempt).toBe(1);
    previous = "accepted";
    await tick();
    expect(delivered).toHaveLength(1);
    expect(read(scheduleId).pendingRun).toBeNull();
    expect(notices).toHaveLength(0);
  });

  it("waits for an unreadable receipt after expiry without extending the delivery window", async () => {
    const at = START + HOUR;
    const { scheduleId } = create({ timing: { kind: "at", at }, expiresAt: at + 1_000 });
    delivery = new Error("acknowledgement lost");
    await tick(HOUR);
    previous = "unavailable";
    await tick(MINUTE);
    expect(read(scheduleId).pendingRun?.retry?.attempt).toBe(1);
    expect(notices).toHaveLength(0);
    previous = undefined;
    await tick();
    expect(delivered).toHaveLength(1);
    expect(read(scheduleId).pendingRun).toBeNull();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("uncertain");
  });

  it("does not republish an old uncertain run after its receipt may have expired", async () => {
    const { scheduleId } = create();
    delivery = new Error("connection lost");
    await tick(15 * MINUTE);
    await service.stop();
    const database = new Database(path.join(dir, "schedules.db"));
    database.run(
      "UPDATE schedules SET pending_run_json = json_remove(pending_run_json, '$.retry')",
    );
    database.close();
    now += 7 * 24 * HOUR;
    service = open();
    await tick();
    expect(delivered).toHaveLength(1);
    expect(notices[0]).toContain("uncertain");
    expect(read(scheduleId)).toMatchObject({
      state: "active",
      nextRunAt: now + 15 * MINUTE,
      pendingRun: null,
    });
  });

  it("reports an expiry separately from the instruction that can no longer run", async () => {
    const expiresAt = START + HOUR + MINUTE;
    const { scheduleId } = create({ timing: { kind: "at", at: START + HOUR }, expiresAt });
    await tick(expiresAt - START);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.text).toContain("Do not execute the expired instructions");
    expect(delivered[0]?.text).toContain("60 seconds late");
    expect(read(scheduleId).lastError).toContain("Missed reminder");
    expect(read(scheduleId)).toMatchObject({
      state: "ended",
      endReason: "expired",
      pendingRun: null,
    });
  });

  it("does not spend a new set of attempts after each restart", async () => {
    const { scheduleId } = create();
    delivery = "unavailable";
    await tick(15 * MINUTE);
    for (let i = 0; i < 3; i++) {
      await service.stop();
      service = open();
      await tick();
      await tick(MINUTE);
    }
    expect(delivered).toHaveLength(3);
    expect(read(scheduleId).pendingRun).toBeNull();
  });

  it.each(["damaged", "accepted"] as const)(
    "reconciles a %s delivery after a lost acknowledgement",
    async (state) => {
      const { scheduleId } = create({ timing: { kind: "at", at: START + HOUR } });
      delivery = new Error("connection lost");
      await tick(HOUR);
      previous = state;
      await service.stop();
      now += MINUTE;
      service = open();
      await tick();
      expect(delivered).toHaveLength(1);
      expect(read(scheduleId)).toMatchObject({
        pendingRun: null,
        lastError: state === "damaged" ? expect.stringContaining("damaged") : null,
      });
      expect(notices).toHaveLength(state === "damaged" ? 1 : 0);
    },
  );

  it("skips missed discovery times but preserves explicit heartbeat reminders", async () => {
    service.syncHeartbeatDiscovery("0 * * * *").unwrap();
    const { scheduleId } = create({
      owner: HEARTBEAT_OWNER,
      timing: { kind: "at", at: START + HOUR },
    });
    await tick(2 * HOUR + MINUTE);
    expect(delivered.map((run) => run.scheduleId)).toEqual([scheduleId]);
    await tick(HOUR - MINUTE);
    expect(delivered.at(-1)?.scheduleId).toBe(HEARTBEAT_DISCOVERY_ID);
  });

  it("does not revive a previously attempted discovery after restart", async () => {
    service.syncHeartbeatDiscovery("0 * * * *").unwrap();
    delivery = new Error("connection lost");
    await tick(HOUR);
    await service.stop();
    now += 3 * HOUR + MINUTE;
    service = open();
    await tick();
    expect(delivered).toHaveLength(1);
    expect(store.get(HEARTBEAT_DISCOVERY_ID).unwrap()).toMatchObject({
      pendingRun: null,
      nextRunAt: START + 5 * HOUR,
    });
  });

  it("keeps the due time of a check whose run could not start", async () => {
    const { scheduleId } = create({
      timing: { kind: "at", at: START + MINUTE },
      check: { command: "changed", cwd: "/work" },
    });
    mustWait = true;
    await tick(MINUTE);
    expect(checks).toEqual([]);
    expect(read(scheduleId)).toMatchObject({ state: "active", nextRunAt: START + MINUTE });
    mustWait = false;
    await tick();
    expect(checks).toEqual(["changed"]);
  });

  it("runs one check at a time and does not hold up other schedules", async () => {
    await service.stop();
    const release = Promise.withResolvers<ScheduleCheckOutput>();
    let started = 0;
    service = open(() => {
      started += 1;
      return release.promise;
    });
    create({ check: { command: "slow", cwd: "/work" } });
    const other = create({ title: "Other", owner: { ...owner, sessionId: "native:other" } });
    now += 15 * MINUTE;
    await service.tick();
    await service.tick();
    expect(started).toBe(1);
    expect(delivered.map((run) => run.scheduleId)).toEqual([other.scheduleId]);
    release.resolve({ exitCode: 0, output: "" });
    await service.checksSettled();
    await service.tick();
    expect(delivered).toHaveLength(2);
  });

  it("drops the result of a check that a change made outdated", async () => {
    await service.stop();
    const release = Promise.withResolvers<ScheduleCheckOutput>();
    service = open(() => release.promise);
    const { scheduleId } = create({ check: { command: "old", cwd: "/work" } });
    now += 15 * MINUTE;
    await service.tick();
    service.update(owner, scheduleId, { enabled: false }).unwrap();
    release.resolve({ exitCode: 0, output: "" });
    await service.checksSettled();
    await service.tick();
    expect(delivered).toEqual([]);
    expect(read(scheduleId)).toMatchObject({ state: "paused", nextRunAt: null });
  });

  it("runs an interrupted check again after a restart", async () => {
    await service.stop();
    service = open(
      (_check, signal) =>
        new Promise((resolve) =>
          signal.addEventListener("abort", () => resolve({ exitCode: null, output: "" })),
        ),
    );
    const { scheduleId } = create({ check: { command: "slow", cwd: "/work" } });
    now += 15 * MINUTE;
    await service.tick();
    await service.stop();
    expect(read(scheduleId)).toMatchObject({ lastCheck: null, nextRunAt: START + 15 * MINUTE });

    service = open();
    await tick();
    expect(delivered).toHaveLength(1);
  });

  it("repeats an unconfirmed delivery after a restart with the same ID and text", async () => {
    await service.stop();
    const attempts: { wakeId: string; text: string }[] = [];
    const crashing = new ScheduleService({
      store,
      now: () => now,
      runCheck: async () => checkResult,
    });
    create();
    now += 15 * MINUTE;
    const stuck = Promise.withResolvers<void>();
    const lost = Promise.withResolvers<Result<ScheduleDelivery, Error>>();
    crashing.start({
      mustWait: () => false,
      isClosed: () => false,
      allowsCheck: () => true,
      deliver: ({ wakeId, text }) => {
        attempts.push({ wakeId, text });
        stuck.resolve();
        return lost.promise;
      },
    });
    try {
      await stuck.promise;
      now += HOUR;
      service = open();
      await service.tick();
      expect(delivered[0]).toMatchObject(attempts[0]!);
    } finally {
      lost.resolve(Result.ok("accepted"));
      await crashing.stop();
    }
  });

  it("retries a conversation that cannot start a turn, then waits for the next time", async () => {
    const { scheduleId } = create({ timing: { kind: "every", minutes: 60 } });
    delivery = "unavailable";
    await tick(HOUR);
    await tick();
    expect(delivered).toHaveLength(1);
    await tick(MINUTE);
    await tick(MINUTE);
    await tick(MINUTE);
    expect(delivered).toHaveLength(3);
    expect(read(scheduleId)).toMatchObject({
      state: "active",
      pendingRun: null,
      lastError: expect.stringContaining("Missed"),
    });
    delivery = "accepted";
    await tick(HOUR);
    expect(read(scheduleId)).toMatchObject({ lastError: null });
  });

  it("keeps trying the only run of a schedule until the conversation takes it", async () => {
    const { scheduleId } = create({ timing: { kind: "at", at: START + HOUR } });
    delivery = new Error("connection lost");
    await tick(HOUR);
    for (let minute = 0; minute < 60; minute += 1) await tick(MINUTE);
    expect(delivered).toHaveLength(61);
    expect(new Set(delivered.map(({ wakeId, text }) => `${wakeId} ${text}`)).size).toBe(1);
    expect(read(scheduleId)).toMatchObject({ state: "ended", lastError: "connection lost" });
    delivery = "accepted";
    await tick(MINUTE);
    await tick(MINUTE);
    expect(delivered).toHaveLength(62);
    expect(read(scheduleId)).toMatchObject({ pendingRun: null, lastError: null });
  });

  it.each([
    { expiresAt: START + 2 * HOUR, lastTryAt: START + 2 * HOUR },
    { expiresAt: undefined, lastTryAt: START + HOUR + SCHEDULE_LIMITS.endedRetentionMs },
  ])("gives up the only run of a schedule in the end", async ({ expiresAt, lastTryAt }) => {
    const { scheduleId } = create({ timing: { kind: "at", at: START + HOUR }, expiresAt });
    delivery = "unavailable";
    await tick(HOUR);
    for (let attempt = 0; attempt < 3; attempt += 1) await tick(MINUTE);
    await tick(lastTryAt - MINUTE - now);
    expect(read(scheduleId).pendingRun).not.toBeNull();
    await tick(MINUTE);
    expect(read(scheduleId)).toMatchObject({
      pendingRun: null,
      lastError: expect.stringContaining("Missed"),
    });
  });

  it("does not make a last attempt at the expiry", async () => {
    const expiresAt = START + HOUR + 2.5 * MINUTE;
    const { scheduleId } = create({ timing: { kind: "at", at: START + HOUR }, expiresAt });
    delivery = "unavailable";
    await tick(HOUR);
    await tick(MINUTE);
    await tick(MINUTE);
    expect(delivered).toHaveLength(3);
    await tick(MINUTE / 2);
    expect(delivered).toHaveLength(3);
    expect(read(scheduleId)).toMatchObject({ pendingRun: null });
  });

  it("tries no longer than usual to tell that a one-time schedule is over", async () => {
    const expiresAt = START + 2 * HOUR;
    const { scheduleId } = create({ timing: { kind: "at", at: START + HOUR }, expiresAt });
    delivery = "unavailable";
    await tick(3 * HOUR);
    for (let minute = 0; minute < 30; minute += 1) await tick(MINUTE);
    expect(delivered).toHaveLength(3);
    expect(read(scheduleId)).toMatchObject({ endReason: "expired", pendingRun: null });
  });

  it("tries the last run of a recurring schedule no longer than the others", async () => {
    const { scheduleId } = create({
      timing: { kind: "every", minutes: 60 },
      expiresAt: START + 90 * MINUTE,
    });
    await tick(HOUR);
    await tick(MINUTE);
    delivered = [];
    delivery = "unavailable";
    await tick(29 * MINUTE);
    for (let minute = 0; minute < 30; minute += 1) await tick(MINUTE);
    expect(delivered).toHaveLength(3);
    expect(read(scheduleId)).toMatchObject({ state: "ended", pendingRun: null });
  });

  it("repeats the text of a delivery with an unknown outcome, but not of one that was refused", async () => {
    const { scheduleId } = create({ timing: { kind: "every", minutes: 60 } });
    const editNote = (revision: number, text: string) =>
      service.update(owner, scheduleId, { note: { revision, change: { text } } }).unwrap();
    delivery = "unavailable";
    await tick(HOUR);
    editNote(1, "Second note.");
    delivery = new Error("connection lost");
    await tick(MINUTE);
    editNote(2, "Third note.");
    delivery = "accepted";
    await tick(MINUTE);
    expect(delivered).toHaveLength(3);
    expect(delivered[1]?.text).toContain("Second note.");
    expect(delivered[2]).toEqual(delivered[1]!);
  });

  it("keeps the text of an unknown outcome through a later refusal", async () => {
    const { scheduleId } = create({ timing: { kind: "every", minutes: 60 } });
    delivery = new Error("connection lost");
    await tick(HOUR);
    service
      .update(owner, scheduleId, { note: { revision: 1, change: { text: "Second note." } } })
      .unwrap();
    delivery = "unavailable";
    await tick(MINUTE);
    delivery = "accepted";
    await tick(MINUTE);
    expect(delivered).toHaveLength(3);
    expect(new Set(delivered.map(({ text }) => text)).size).toBe(1);
  });

  it("keeps a one-time watch until its expiry when the check has nothing yet", async () => {
    const { scheduleId } = create({
      timing: { kind: "at", at: START + 15 * MINUTE },
      check: { command: "changed", cwd: "/work" },
      expiresAt: START + 20 * MINUTE,
    });
    checkResult = { exitCode: 1, output: "" };
    await tick(15 * MINUTE);
    expect(delivered).toEqual([]);
    expect(nextRunTime(read(scheduleId))).toBe(START + 20 * MINUTE);
    service.update(owner, scheduleId, { enabled: false }).unwrap();
    service.update(owner, scheduleId, { enabled: true }).unwrap();
    service.update(owner, scheduleId, { expiresAt: START + 30 * MINUTE }).unwrap();
    await tick(5 * MINUTE);
    expect(delivered).toEqual([]);
    expect(checks).toHaveLength(1);
    await tick(10 * MINUTE);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.text).toContain("this is its last run");
    expect(read(scheduleId)).toMatchObject({ state: "ended", endReason: "expired" });
  });

  it("turns a run that waited past the expiry into the last run", async () => {
    const { scheduleId } = create({
      check: { command: "changed", cwd: "/work" },
      expiresAt: START + 20 * MINUTE,
    });
    checkResult = { exitCode: 0, output: "page changed" };
    mustWaitAfterCheck = true;
    await tick(15 * MINUTE);
    await tick(10 * MINUTE);
    mustWait = false;
    await tick();
    await tick();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.text).toContain("this is its last run");
    expect(delivered[0]?.text).toContain("page changed");
    expect(read(scheduleId)).toMatchObject({ state: "ended", endReason: "expired" });
  });

  it("starts one run when its check passes after the expiry", async () => {
    await service.stop();
    const release = Promise.withResolvers<ScheduleCheckOutput>();
    service = open(() => release.promise);
    create({ check: { command: "slow", cwd: "/work" }, expiresAt: START + 20 * MINUTE });
    now += 15 * MINUTE;
    await service.tick();
    now += 10 * MINUTE;
    release.resolve({ exitCode: 0, output: "page changed" });
    await tick();
    await tick();
    expect(delivered).toHaveLength(1);
  });

  it("does not run the check of a conversation that can no longer run commands", async () => {
    const { scheduleId } = create({ check: { command: "changed", cwd: "/work" } });
    allowsCheck = false;
    await tick(15 * MINUTE);
    expect(checks).toEqual([]);
    expect(read(scheduleId)).toMatchObject({
      checkFailures: 1,
      lastCheck: { outcome: "failed", detail: expect.stringContaining("no longer run commands") },
    });
  });

  it("drops a requested run on a pause, and a waiting last run when its conversation closes", async () => {
    const paused = create();
    service.requestRun(owner, paused.scheduleId).unwrap();
    service.update(owner, paused.scheduleId, { enabled: false }).unwrap();
    create({ timing: { kind: "at", at: START + MINUTE } });
    mustWait = true;
    await tick(MINUTE);
    service.endSession(owner.sessionId);
    mustWait = false;
    await tick();
    expect(delivered).toEqual([]);
  });

  it("ends when the conversation is closed, without running the check", async () => {
    const { scheduleId } = create({ check: { command: "check", cwd: "/work" } });
    closed = true;
    await tick(15 * MINUTE);
    expect(checks).toEqual([]);
    expect(read(scheduleId)).toMatchObject({ state: "ended", endReason: "conversation_closed" });
  });

  it("runs on request without the check and keeps the next time", async () => {
    const { scheduleId } = create({ check: { command: "false", cwd: "/work" } });
    service.requestRun(owner, scheduleId).unwrap();
    await tick();
    expect(checks).toEqual([]);
    expect(delivered[0]?.text).toContain("asked to run it now");
    expect(read(scheduleId)).toMatchObject({
      runRequestedAt: null,
      nextRunAt: START + 15 * MINUTE,
    });
  });

  it("pauses, resumes from now, and keeps a pause through a new time", async () => {
    const { scheduleId } = create();
    service.update(owner, scheduleId, { enabled: false }).unwrap();
    await tick(HOUR);
    expect(delivered).toEqual([]);
    service.update(owner, scheduleId, { timing: { kind: "every", minutes: 5 } }).unwrap();
    expect(read(scheduleId)).toMatchObject({ state: "paused", nextRunAt: null });
    service.update(owner, scheduleId, { enabled: true }).unwrap();
    expect(read(scheduleId).nextRunAt).toBe(now + 5 * MINUTE);
  });

  it("refuses a note change that is based on an older revision or an unclear place", () => {
    const { scheduleId } = create({ note: "check A, check B" });
    const edit = (revision: number, oldText: string) =>
      service.update(owner, scheduleId, {
        note: { revision, change: { edits: [{ oldText, newText: "done" }] } },
      });
    expect(message(edit(1, "check"))).toContain("more than once");
    expect(message(edit(1, "check C"))).toContain("does not contain");
    expect(edit(1, "check A").unwrap()).toMatchObject({ note: "done, check B", noteRevision: 2 });
    expect(message(edit(1, "check B"))).toContain("at revision 2, not 1");
    expect(service.getNote(owner, scheduleId, 1).unwrap()).toBe("check A, check B");
  });

  it("keeps a limited number of note revisions", () => {
    const { scheduleId } = create();
    for (let revision = 1; revision <= 25; revision++)
      service
        .update(owner, scheduleId, { note: { revision, change: { text: `note ${revision}` } } })
        .unwrap();
    const kept = service.listNoteRevisions(owner, scheduleId).unwrap();
    expect(kept).toHaveLength(SCHEDULE_LIMITS.keptNoteRevisions);
    expect(kept[0]?.revision).toBe(26);
  });

  it("refuses times it cannot run", () => {
    const attempt = (input: Partial<CreateScheduleInput>) =>
      message(
        service.create({
          owner,
          launchKey: crypto.randomUUID(),
          title: "t",
          note: "n",
          timing: { kind: "every", minutes: 5 },
          ...input,
        }),
      );
    expect(attempt({ timing: { kind: "at", at: START } })).toContain("in the past");
    expect(attempt({ timing: { kind: "cron", expression: "* * *" } })).toContain("5 fields");
    expect(attempt({ timezone: "Nope/Bad" })).toContain("Unknown time zone");
    expect(attempt({ expiresAt: START + MINUTE })).toContain("later than the first run");
    expect(attempt({ note: " " })).toContain("cannot be empty");
    expect(attempt({})).toBe("");
  });

  it("stores a schedule and its note together or not at all", () => {
    const { scheduleId } = create();
    const database = new Database(path.join(dir, "schedules.db"));
    const rows = () => [
      database.query("SELECT * FROM schedules").all(),
      database.query("SELECT * FROM schedule_notes").all(),
    ];
    const before = rows();
    database.run(
      "CREATE TRIGGER fail_note BEFORE INSERT ON schedule_notes BEGIN SELECT RAISE(ABORT, 'x'); END",
    );
    expect(() => create()).toThrow("SQLite insert.write failed");
    expect(rows()).toEqual(before);
    database.run("DROP TRIGGER fail_note");
    database.run(
      "CREATE TRIGGER fail_state BEFORE UPDATE ON schedules BEGIN SELECT RAISE(ABORT, 'x'); END",
    );
    const note = { revision: 1, change: { text: "Another note." } };
    expect(message(service.update(owner, scheduleId, { note }))).toContain("SQLite change failed");
    expect(rows()).toEqual(before);
    database.close();
  });

  it("returns the same schedule for a replayed call and limits a conversation", () => {
    const once = { launchKey: "call", timing: { kind: "at" as const, at: START + MINUTE } };
    const first = create(once);
    now += HOUR;
    expect(create(once).scheduleId).toBe(first.scheduleId);
    for (let count = 1; count < SCHEDULE_LIMITS.perSession; count++) create();
    expect(() => create()).toThrow("already 20 schedules");
  });

  it("is reachable from its conversation and by its creator only", () => {
    const { scheduleId } = create();
    const elsewhere = { ...owner, sessionId: "native:other" };
    const get = (caller: ScheduleOwner) => service.get(caller, scheduleId).isOk();
    expect(get({ ...owner, userId: "guest" })).toBe(true);
    expect(get(elsewhere)).toBe(true);
    expect(get({ ...elsewhere, userId: "guest" })).toBe(false);
    expect(get({ ...elsewhere, platform: "discord" })).toBe(false);
    expect(service.list(elsewhere, { everywhere: false }).unwrap()).toEqual([]);
    expect(service.list(elsewhere, { everywhere: true }).unwrap()).toHaveLength(1);
  });

  it("lets every conversation reach the heartbeat's schedules, which have a larger limit", () => {
    const { scheduleId } = create({ owner: HEARTBEAT_OWNER });
    const stranger = { ...owner, sessionId: "discord:other", userId: "stranger" };
    expect(service.get(stranger, scheduleId).unwrap().title).toBe("Watch the site");
    expect(service.list(stranger, { everywhere: false }).unwrap()).toEqual([]);
    expect(service.list(stranger, { everywhere: true }).unwrap()).toHaveLength(1);
    for (let count = 1; count < SCHEDULE_LIMITS.heartbeat; count += 1)
      create({ owner: HEARTBEAT_OWNER });
    service.syncHeartbeatDiscovery("0 * * * *").unwrap();
    expect(() => create({ owner: HEARTBEAT_OWNER })).toThrow("already 60 schedules");
    service.delete(stranger, scheduleId).unwrap();
  });

  it("keeps the heartbeat's look for work at the configured time and out of every list", async () => {
    const stored = () => store.get(HEARTBEAT_DISCOVERY_ID).unwrap();
    service.syncHeartbeatDiscovery("*/30 * * * *").unwrap();
    expect(stored()).toMatchObject({ platform: "heartbeat", nextRunAt: START + 30 * MINUTE });
    await tick(10 * MINUTE);
    service.syncHeartbeatDiscovery("*/30 * * * *").unwrap();
    expect(stored()?.nextRunAt).toBe(START + 30 * MINUTE);
    service.syncHeartbeatDiscovery("0 * * * *").unwrap();
    expect(stored()?.nextRunAt).toBe(START + HOUR);
    expect(service.syncHeartbeatDiscovery("nonsense").isErr()).toBe(true);
    expect(stored()?.nextRunAt).toBe(START + HOUR);

    for (const caller of [owner, HEARTBEAT_OWNER]) {
      expect(service.list(caller, { everywhere: true }).unwrap()).toEqual([]);
      expect(message(service.delete(caller, HEARTBEAT_DISCOVERY_ID))).toContain("No schedule");
    }
    expect(service.listAll().unwrap()).toEqual([]);
    expect(service.find(HEARTBEAT_DISCOVERY_ID).unwrap()).toBeNull();

    await tick(HOUR - 10 * MINUTE);
    expect(delivered.map(({ scheduleId }) => scheduleId)).toEqual([HEARTBEAT_DISCOVERY_ID]);
    service.syncHeartbeatDiscovery(null).unwrap();
    expect(stored()).toBeNull();
    service.syncHeartbeatDiscovery(null).unwrap();
  });

  it("keeps running other schedules when a stored one is damaged", async () => {
    const damaged = create();
    create({ owner: { ...owner, sessionId: "native:other" } });
    const database = new Database(path.join(dir, "schedules.db"));
    database.run("UPDATE schedules SET timing_json = '{' WHERE schedule_id = ?", [
      damaged.scheduleId,
    ]);
    database.close();
    await tick(15 * MINUTE);
    expect(delivered).toHaveLength(1);
  });

  it("uses the zone of the process and formats half-hour offsets", () => {
    expect(create({ timezone: undefined }).timezone).toBe(systemTimeZone());
    expect(formatTimeInZone(START, "Asia/Kolkata")).toBe(
      "2026-01-01 05:30:00 GMT+05:30 (Asia/Kolkata)",
    );
  });
});
