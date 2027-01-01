import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Result } from "better-result";
import { NativeStore } from "@stanley2058/lilac-native-store/store";
import { nativeSessionId } from "@stanley2058/lilac-surface-contracts/native/native-protocol";
import {
  HEARTBEAT_DISCOVERY_ID,
  HEARTBEAT_OWNER,
} from "@stanley2058/lilac-workflow/schedules/schedule-domain";
import {
  ScheduleService,
  type CreateScheduleInput,
} from "@stanley2058/lilac-workflow/schedules/schedule-service";
import { SqliteScheduleStore } from "@stanley2058/lilac-workflow/schedules/schedule-store";
import { externalThreadId } from "../src/search-external";
import { NativeSchedules } from "../src/schedules";

const START = Date.UTC(2026, 0, 1);
const CHANNEL = "123456789012345678";

let store: NativeStore;
let scheduleStore: SqliteScheduleStore;
let schedules: ScheduleService;
let service: NativeSchedules;
let stopFollowing: () => void;
let checkExitCode: number;
let checkCount: number;
let now: number;

beforeEach(() => {
  store = new NativeStore(new Database(":memory:"));
  store.initialize().unwrap();
  for (const [id, role] of [
    ["owner", "owner"],
    ["alice", "participant"],
    ["bob", "participant"],
  ] as const)
    store.upsertUser({ id, providerId: id, displayName: id, role, toolMode: "full" }).unwrap();
  scheduleStore = new SqliteScheduleStore({ dbPath: ":memory:" });
  checkExitCode = 1;
  checkCount = 0;
  now = START;
  schedules = new ScheduleService({
    store: scheduleStore,
    now: () => now,
    runCheck: async () => {
      checkCount += 1;
      return { exitCode: checkExitCode, output: "no such host" };
    },
  });
  service = createService();
  stopFollowing = service.followActive();
});

afterEach(async () => {
  stopFollowing();
  await schedules.stop();
  scheduleStore.close();
  store.close();
});

function createService() {
  return new NativeSchedules({
    native: store,
    schedules,
    discordTitles: async () => new Map([[CHANNEL, "ops"]]),
    warn: (_message, error) => {
      throw error;
    },
  });
}

const thread = (userId: string) =>
  store.createThread(userId, { commandId: crypto.randomUUID(), title: `${userId}'s` }).unwrap().id;

const schedule = (
  owner: { platform: "native" | "discord"; sessionId: string; userId: string },
  change: Partial<CreateScheduleInput> = {},
) =>
  schedules
    .create({
      owner: { ...owner, originMessageId: null },
      launchKey: crypto.randomUUID(),
      title: owner.sessionId,
      note: "Look at the queue.",
      timing: { kind: "every", minutes: 60 },
      timezone: "UTC",
      ...change,
    })
    .unwrap().scheduleId;

const nativeSchedule = (threadId: string, userId: string, change?: Partial<CreateScheduleInput>) =>
  schedule({ platform: "native", sessionId: nativeSessionId(threadId), userId }, change);
const discordSchedule = () =>
  schedule({ platform: "discord", sessionId: CHANNEL, userId: "discord-user" });

const listed = async (actor: string) =>
  (await service.list(actor)).unwrap().items.map((item) => item.id);

test("people see the schedules of threads they can read, and only the owner sees Discord ones", async () => {
  const mine = nativeSchedule(thread("alice"), "alice");
  const theirs = nativeSchedule(thread("bob"), "bob");
  const discord = discordSchedule();

  expect(await listed("alice")).toEqual([mine]);
  expect(await listed("bob")).toEqual([theirs]);
  const items = (await service.list("owner")).unwrap().items;
  expect(items.find((item) => item.id === discord)).toMatchObject({
    platform: "discord",
    thread: { id: externalThreadId("discord", CHANNEL), title: "ops" },
    canEdit: true,
  });
});

test("only the owner sees and changes the heartbeat's schedules", async () => {
  const id = schedules
    .create({
      owner: HEARTBEAT_OWNER,
      launchKey: "watch",
      title: "Passport",
      note: "Check the office.",
      timing: { kind: "every", minutes: 60 },
    })
    .unwrap().scheduleId;
  schedules.syncHeartbeatDiscovery("*/30 * * * *").unwrap();

  expect(await listed("alice")).toEqual([]);
  const { items } = (await service.list("owner")).unwrap();
  expect(items).toMatchObject([{ id, platform: "heartbeat", canEdit: true }]);
  expect(items[0]).not.toHaveProperty("thread");
  (await service.update("owner", { scheduleId: id, enabled: false })).unwrap();
  expect(schedules.find(id).unwrap()?.state).toBe("paused");
  for (const scheduleId of [id, HEARTBEAT_DISCOVERY_ID]) {
    const actor = scheduleId === id ? "alice" : "owner";
    expect((await service.delete(actor, scheduleId)).isErr()).toBe(true);
  }
});

test("a schedule that is hidden or missing fails alike for every call", async () => {
  const hidden = nativeSchedule(thread("bob"), "bob");
  const discord = discordSchedule();
  for (const scheduleId of [hidden, discord, "missing"]) {
    const calls = [
      await service.get("alice", scheduleId),
      await service.update("alice", { scheduleId, enabled: false }),
      await service.run("alice", scheduleId),
      await service.delete("alice", scheduleId),
    ];
    for (const call of calls)
      expect(call.isErr() ? call.error : undefined).toMatchObject({
        code: "not-found",
        message: "Schedule not found",
      });
  }
  expect(schedules.find(hidden).unwrap()?.state).toBe("active");
});

test("a reader without edit access cannot change a schedule", async () => {
  const threadId = thread("alice");
  const scheduleId = nativeSchedule(threadId, "alice");
  store.shareThread("owner", { threadId, userId: "bob", grant: "read" }).unwrap();

  expect((await service.list("bob")).unwrap().items).toMatchObject([{ canEdit: false }]);
  const call = await service.delete("bob", scheduleId);
  expect(call.isErr() ? call.error : undefined).toMatchObject({ code: "forbidden" });
  expect(await listed("bob")).toEqual([scheduleId]);
});

test("the detail adds the note and the check, and a failed check is a problem", async () => {
  const scheduleId = nativeSchedule(thread("alice"), "alice", {
    check: { command: "curl example.com", cwd: "/" },
  });
  schedules.start({
    mustWait: () => false,
    isClosed: () => false,
    allowsCheck: () => true,
    deliver: async () => {
      throw new Error("A failed check must not start a run");
    },
  });
  await schedules.tick();
  checkExitCode = 2;
  now += 61 * 60_000;
  await schedules.tick();
  await schedules.checksSettled();

  const [item] = (await service.list("alice")).unwrap().items;
  expect(item).toMatchObject({ problem: "check" });
  expect(item).not.toHaveProperty("note");
  expect((await service.get("alice", scheduleId)).unwrap()).toMatchObject({
    note: "Look at the queue.",
    check: {
      command: "curl example.com",
      lastAt: now,
      failure: expect.stringContaining("no such host"),
    },
  });
});

test("run, pause, resume and delete act on the schedule", async () => {
  const scheduleId = nativeSchedule(thread("alice"), "alice");
  const item = async () => (await service.list("alice")).unwrap().items[0];
  (await service.run("alice", scheduleId)).unwrap();
  expect(await item()).toMatchObject({ starting: true });
  (await service.update("alice", { scheduleId, enabled: false })).unwrap();
  expect(await item()).toMatchObject({ state: "paused" });
  expect(await item()).not.toHaveProperty("nextRunAt");
  expect(await item()).not.toHaveProperty("starting");
  (await service.update("alice", { scheduleId, enabled: true })).unwrap();
  expect(await item()).toMatchObject({ state: "active", nextRunAt: START + 60 * 60_000 });
  (await service.delete("alice", scheduleId)).unwrap();
  expect(await listed("alice")).toEqual([]);
});

test("the thread flag follows active schedules and survives a restart", async () => {
  const threadId = thread("alice");
  const flag = () => store.getThread("alice", threadId).unwrap().hasActiveSchedule;
  expect(flag()).toBeUndefined();
  const scheduleId = nativeSchedule(threadId, "alice");
  expect(flag()).toBe(true);
  (await service.update("alice", { scheduleId, enabled: false })).unwrap();
  expect(flag()).toBeUndefined();
  (await service.update("alice", { scheduleId, enabled: true })).unwrap();
  expect(flag()).toBe(true);

  stopFollowing();
  store.setScheduleActive(threadId, false);
  stopFollowing = createService().followActive();
  expect(flag()).toBe(true);
  (await service.delete("alice", scheduleId)).unwrap();
  expect(flag()).toBeUndefined();
});

test("closing a thread ends its schedules at once and leaves the others", async () => {
  const threadId = thread("alice");
  const closed = nativeSchedule(threadId, "alice");
  const other = nativeSchedule(thread("alice"), "alice");
  service.endThread(threadId);
  expect(schedules.find(closed).unwrap()).toMatchObject({
    state: "ended",
    endReason: "conversation_closed",
  });
  expect(schedules.find(other).unwrap()?.state).toBe("active");
  expect(store.getThread("alice", threadId).unwrap().hasActiveSchedule).toBeUndefined();
});

test("the next run is the expiry when it comes first, and a failed check stays marked until its run", async () => {
  const owner = thread("alice");
  const watch = { check: { command: "check", cwd: "/" } };
  nativeSchedule(owner, "alice", { ...watch, expiresAt: START + 90 * 60_000 });
  now = START + 59 * 60_000;
  const busy = nativeSchedule(owner, "alice", {
    ...watch,
    timing: { kind: "at", at: now + 60_000 },
  });
  schedules.start({
    mustWait: () => checkCount === 2,
    isClosed: () => false,
    allowsCheck: () => true,
    deliver: async () => Result.ok("accepted"),
  });
  // Starting begins a tick, and a call during it would join it.
  await schedules.tick();
  checkExitCode = 2;
  now += 60_000;
  await schedules.tick();
  await schedules.checksSettled();

  const items = (await service.list("alice")).unwrap().items;
  expect(items.find((item) => item.id !== busy)?.nextRunAt).toBe(START + 90 * 60_000);
  expect(items.find((item) => item.id === busy)).toMatchObject({
    state: "ended",
    starting: true,
    problem: "check",
  });
});
