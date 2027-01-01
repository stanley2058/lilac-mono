import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  HEARTBEAT_OWNER,
  type ScheduleOwner,
} from "@stanley2058/lilac-workflow/schedules/schedule-domain";
import { ScheduleService } from "@stanley2058/lilac-workflow/schedules/schedule-service";
import { SqliteScheduleStore } from "@stanley2058/lilac-workflow/schedules/schedule-store";
import { Result } from "better-result";

import { createBuiltinSchedulePlugin } from "../../src/plugins/builtin/schedule";
import { deferredToolSummary } from "../../src/plugins/types";
import { runScheduleCheck } from "../../src/runtime/schedule-check";
import { createSchedulePort } from "../../src/runtime/schedule-port";
import { createScheduleTool } from "../../src/tools/schedule";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const requestContext = {
  requestId: "request-1",
  requestDeliveryId: "delivery-1",
  requestClient: "native",
  sessionId: "native:thread",
  currentTurnUserId: "owner",
  safetyMode: "trusted",
} as const;

const heartbeatContext = {
  requestId: "heartbeat:1",
  requestClient: "unknown",
  sessionId: "__heartbeat__",
} as const;

function fixture({
  isHeartbeatEnabled = true,
  isHeartbeatRun = false,
  linkedDiscordIds = [] as readonly string[],
} = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "lilac-schedule-tool-"));
  const store = new SqliteScheduleStore({ dbPath: path.join(dir, "schedules.db") });
  cleanups.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const service = new ScheduleService({ store, runCheck: runScheduleCheck });
  const tool = createScheduleTool({
    service,
    cwd: dir,
    isHeartbeatEnabled,
    isHeartbeatRun,
    heartbeatOwner: {
      id: "owner",
      linkedDiscordIds: async (userId) => Result.ok(userId === "owner" ? linkedDiscordIds : []),
    },
  });
  let calls = 0;
  const run = async (
    input: Parameters<NonNullable<typeof tool.execute>>[0],
    context: Record<string, unknown> = requestContext,
    toolCallId = `call-${++calls}`,
  ) => (await tool.execute!(input, { toolCallId, messages: [], context })) as any;
  return { dir, service, run, description: tool.description };
}

const daily = {
  action: "create",
  title: "Standup",
  note: "Remind the user.\nLast seen: none",
  cron: "0 9 * * *",
  timezone: "Asia/Taipei",
} as const;

describe("schedule tool", () => {
  test("is a deferred tool for trusted primary runs on surfaces that can wake", async () => {
    const instance = await createBuiltinSchedulePlugin().create({} as never);
    const spec = instance.level1?.[0];
    if (!spec) throw new Error("schedule spec is missing");
    const context = {
      runtime: { schedules: fixture().service },
      runProfile: "primary",
      requestContext,
    } as unknown as Parameters<typeof spec.isEnabled>[0];
    const withRequest = (change: object) =>
      ({ ...context, requestContext: { ...requestContext, ...change } }) as typeof context;

    expect(deferredToolSummary(spec)).toContain("reminders");
    expect(spec.isEnabled(context)).toBe(true);
    expect(spec.isEnabled(withRequest({ requestClient: "discord" }))).toBe(true);
    expect(spec.isEnabled(withRequest({ requestClient: "github" }))).toBe(false);
    expect(spec.isEnabled(withRequest({ safetyMode: "restricted" }))).toBe(false);
    expect(
      spec.isEnabled(withRequest({ requestClient: "unknown", sessionId: "__heartbeat__" })),
    ).toBe(true);
    expect(spec.isEnabled({ ...context, runProfile: "general" })).toBe(false);
    expect(spec.isEnabled({ ...context, runtime: {} })).toBe(false);
  });

  test("returns the next run with its zone, and a replayed call creates nothing new", async () => {
    const { run } = fixture();
    const created = await run(daily, requestContext, "same-call");
    expect(created.schedule.nextRun).toMatch(/ 09:00:00 GMT\+08:00 \(Asia\/Taipei\)$/);
    const replayed = await run(daily, requestContext, "same-call");
    expect(replayed.schedule.id).toBe(created.schedule.id);
    expect((await run({ action: "list" })).schedules).toHaveLength(1);
  });

  test("edits the note against the revision that was read, and keeps the old one", async () => {
    const { run } = fixture();
    const { id } = (await run(daily)).schedule;
    const edits = [{ oldText: "Last seen: none", newText: "Last seen: 42" }];
    expect((await run({ action: "update", id, revision: 1, edits })).schedule.noteRevision).toBe(2);
    await expect(run({ action: "update", id, revision: 1, edits })).rejects.toThrow("revision 2");
    await expect(run({ action: "update", id, edits })).rejects.toThrow("requires revision");

    const current = await run({ action: "get", id });
    expect(current.note).toBe("Remind the user.\nLast seen: 42");
    expect(current.storedRevisions.toSorted()).toEqual([1, 2]);
    expect((await run({ action: "get", id, revision: 1 })).note).toBe(daily.note);
  });

  test("pauses, resumes, and deletes", async () => {
    const { run } = fixture();
    const { id } = (await run(daily)).schedule;
    const paused = await run({ action: "update", id, enabled: false });
    expect(paused.schedule.state).toBe("paused");
    expect(paused.schedule).not.toHaveProperty("nextRun");
    const resumed = await run({ action: "update", id, enabled: true });
    expect(resumed.schedule.nextRun).toContain("Asia/Taipei");
    await run({ action: "delete", id });
    expect((await run({ action: "list" })).schedules).toEqual([]);
  });

  test("requires exactly one time", async () => {
    const { run } = fixture();
    await expect(run({ ...daily, everyMinutes: 5 })).rejects.toThrow("only one of");
    await expect(run({ action: "create", title: "x", note: "x" })).rejects.toThrow("requires one");
  });

  test("gives a schedule to the heartbeat, which knows where it was asked for", async () => {
    const { run, service } = fixture();
    const watch = { ...daily, target: "heartbeat" } as const;
    const { schedule } = await run(watch);
    expect(schedule.target).toBe("heartbeat");
    expect((await run({ action: "list" })).schedules).toEqual([]);
    expect((await run({ action: "list", target: "heartbeat" })).schedules).toMatchObject([
      { id: schedule.id },
    ]);
    expect((await run({ action: "list", all: true })).schedules).toHaveLength(1);

    expect((await run({ action: "get", id: schedule.id }, heartbeatContext)).note).toBe(
      `${daily.note}\n\nAsked for in client=native, session=native:thread, request=request-1.`,
    );
    await run({ ...daily, title: "Own" }, heartbeatContext);
    expect((await run({ action: "list" }, heartbeatContext)).schedules).toHaveLength(2);
    expect(service.listAll().unwrap()).toMatchObject([
      { platform: "heartbeat", userId: null },
      { platform: "heartbeat", userId: null },
    ]);

    // Whoever talks with the user can correct or end it.
    const elsewhere = { ...requestContext, requestClient: "discord", sessionId: "channel" };
    await run({ action: "delete", id: schedule.id }, elsewhere);
    expect((await run({ action: "list" }, heartbeatContext)).schedules).toHaveLength(1);
  });

  test("shows the heartbeat what the owner's conversations already follow, without control", async () => {
    const { run } = fixture({ linkedDiscordIds: ["d-owner"] });
    const discord = { ...requestContext, requestClient: "discord" };
    const inDiscord = { ...discord, sessionId: "channel", currentTurnUserId: "d-owner" };
    const { id } = (await run({ ...daily, title: "Native" })).schedule;
    await run({ ...daily, title: "Discord" }, inDiscord);
    await run({ action: "update", id, enabled: false });
    await run({ ...daily, title: "Other" }, { ...inDiscord, currentTurnUserId: "d-other" });
    await run({ ...daily, title: "Guest" }, { ...requestContext, currentTurnUserId: "guest" });

    const listed = await run({ action: "list", all: true }, heartbeatContext);
    expect(listed.schedules).toMatchObject([
      { title: "Native", state: "paused", otherConversation: "native:thread" },
      { title: "Discord", otherConversation: "channel" },
    ]);
    expect(listed).not.toHaveProperty("incomplete");
    expect((await run({ action: "list" }, heartbeatContext)).schedules).toEqual([]);
    await expect(run({ action: "get", id }, heartbeatContext)).rejects.toThrow("No schedule");
    await expect(run({ action: "delete", id }, heartbeatContext)).rejects.toThrow("No schedule");
  });

  test("tells the heartbeat that Discord is missing, whatever others have scheduled there", async () => {
    const { run } = fixture();
    const list = () => run({ action: "list", all: true }, heartbeatContext);
    const incomplete = expect.stringContaining("are not listed");
    expect(await list()).toMatchObject({ schedules: [], incomplete });
    await run(daily, { ...requestContext, requestClient: "discord", sessionId: "channel" });
    expect(await list()).toMatchObject({ schedules: [], incomplete });
    expect(await run({ action: "list", all: true })).not.toHaveProperty("incomplete");
  });

  test("offers the heartbeat only while it is on", () => {
    expect(fixture().description).toContain("'heartbeat' is for 'keep an eye on X'");
    const { description } = fixture({ isHeartbeatEnabled: false });
    expect(description).toContain("the heartbeat is turned off");
    expect(description).not.toContain("'heartbeat' is for");
  });

  test("gives the heartbeat no rules that are for conversations", () => {
    const { description } = fixture({ isHeartbeatRun: true });
    for (const rule of ["ask them", "target", "next run time"])
      expect(description).not.toContain(rule);
    expect(description).toContain("follow what the wake message says");
  });

  test("lists for the owner that the installation started with, not a changed setting", async () => {
    const { run, service, dir } = fixture();
    await run({ ...daily, title: "Owner's" });
    await run({ ...daily, title: "Guest's" }, { ...requestContext, currentTurnUserId: "guest" });
    const changed = {
      surface: { heartbeat: { enabled: true }, native: { auth: { ownerId: "guest" } } },
    };
    const instance = await createBuiltinSchedulePlugin("owner").create({} as never);
    const spec = instance.level1![0]!;
    const tool = spec.createTool({
      cwd: dir,
      runtime: { schedules: service, config: changed },
      requestContext: heartbeatContext,
    } as unknown as Parameters<typeof spec.createTool>[0]) as ReturnType<typeof createScheduleTool>;
    const listed = (await tool.execute!(
      { action: "list", all: true },
      { toolCallId: "list", messages: [], context: heartbeatContext },
    )) as any;
    expect(listed).toMatchObject({ schedules: [{ title: "Owner's" }] });
    expect(listed.schedules).toHaveLength(1);
  });

  test("shows a run that waits for its delivery, which a deletion would lose", async () => {
    const { run, service } = fixture();
    const { id } = (await run({ ...daily, target: "heartbeat" })).schedule;
    const entries = async () =>
      (await run({ action: "list", all: true }, heartbeatContext)).schedules;
    await run({ action: "run_now", id });
    expect(await entries()).toMatchObject([{ id, runPending: true }]);
    service.start({
      deliver: async () => Result.err(new Error("busy")),
      mustWait: () => false,
      isClosed: () => false,
      allowsCheck: () => true,
    });
    await service.tick();
    await service.stop();
    expect(await entries()).toMatchObject([{ id, runPending: true }]);
  });

  test("does not give a schedule to a heartbeat that is off", async () => {
    const { run } = fixture({ isHeartbeatEnabled: false });
    await expect(run({ ...daily, target: "heartbeat" })).rejects.toThrow("turned off");
  });

  test("another person's conversation cannot reach the schedule", async () => {
    const { run } = fixture();
    const { id } = (await run(daily)).schedule;
    const elsewhere = { ...requestContext, sessionId: "native:other" };
    expect((await run({ action: "list" }, elsewhere)).schedules).toEqual([]);
    expect((await run({ action: "list", all: true }, elsewhere)).schedules).toMatchObject([
      { id, otherConversation: "native:thread" },
    ]);
    const stranger = { ...elsewhere, currentTurnUserId: "stranger" };
    await expect(run({ action: "get", id }, stranger)).rejects.toThrow("No schedule");
    await expect(run({ action: "list" }, {})).rejects.toThrow("requires a Discord");
  });
});

describe("schedule checks", () => {
  const check = (command: string, signal = new AbortController().signal) =>
    runScheduleCheck({ command, cwd: fixture().dir }, signal);

  test("returns the exit code and output of the command", async () => {
    expect(await check("echo in stock")).toEqual({ exitCode: 0, output: "in stock\n" });
    expect((await check("grep -q x <<<y")).exitCode).toBe(1);
    expect((await check("exit 2")).exitCode).toBe(2);
  });

  test("has no exit code when it was blocked or stopped", async () => {
    const blocked = await check("rm -rf /");
    expect(blocked.exitCode).toBeNull();
    expect(blocked.output).toContain("Bash safety blocked it");
    expect((await check("sleep 60", AbortSignal.abort())).exitCode).toBeNull();
  });

  test("bounds long output", async () => {
    const { exitCode, output } = await check("head -c 200000 /dev/zero | tr '\\0' x");
    expect(exitCode).toBe(0);
    expect(output.length).toBeLessThan(20_000);
  });

  test("need a session that may run commands and an enabled Bash tool", () => {
    const { service } = fixture();
    const scheduleOf = (owner: ScheduleOwner) =>
      service
        .create({
          owner,
          launchKey: owner.sessionId,
          title: "Watch",
          note: "Watch the page.",
          timing: { kind: "every", minutes: 15 },
        })
        .unwrap();
    const schedule = scheduleOf({
      platform: "discord",
      sessionId: "channel",
      userId: "owner",
      originMessageId: null,
    });
    const heartbeat = scheduleOf(HEARTBEAT_OWNER);
    const allows = (
      isBashDisabled: boolean,
      safetyMode: "trusted" | "restricted",
      checked = schedule,
    ) =>
      createSchedulePort({
        runner: () => ({ isSessionBusy: () => false }),
        isBashDisabled: () => isBashDisabled,
        safetyMode: () => safetyMode,
        native: () => null,
        discord: () => null,
        heartbeat: () => null,
      }).allowsCheck(checked);
    expect(allows(false, "trusted")).toBe(true);
    expect(allows(true, "trusted")).toBe(false);
    expect(allows(false, "restricted")).toBe(false);
    expect(allows(false, "restricted", heartbeat)).toBe(true);
    expect(allows(true, "trusted", heartbeat)).toBe(false);
  });
});
