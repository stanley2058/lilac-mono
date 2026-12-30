import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ScheduleService } from "@stanley2058/lilac-workflow/schedules/schedule-service";
import { SqliteScheduleStore } from "@stanley2058/lilac-workflow/schedules/schedule-store";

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

function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "lilac-schedule-tool-"));
  const store = new SqliteScheduleStore({ dbPath: path.join(dir, "schedules.db") });
  cleanups.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const service = new ScheduleService({ store, runCheck: runScheduleCheck });
  const tool = createScheduleTool({ service, cwd: dir });
  let calls = 0;
  const run = async (
    input: Parameters<NonNullable<typeof tool.execute>>[0],
    context: Record<string, unknown> = requestContext,
    toolCallId = `call-${++calls}`,
  ) => (await tool.execute!(input, { toolCallId, messages: [], context })) as any;
  return { dir, service, run };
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
    await expect(run({ action: "list" }, {})).rejects.toThrow("authenticated");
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
    const schedule = service
      .create({
        owner: {
          platform: "discord",
          sessionId: "channel",
          userId: "owner",
          originMessageId: null,
        },
        launchKey: "launch",
        title: "Watch",
        note: "Watch the page.",
        timing: { kind: "every", minutes: 15 },
      })
      .unwrap();
    const allows = (isBashDisabled: boolean, safetyMode: "trusted" | "restricted") =>
      createSchedulePort({
        isBusy: () => false,
        isBashDisabled: () => isBashDisabled,
        safetyMode: () => safetyMode,
        native: () => null,
        discord: () => null,
      }).allowsCheck(schedule);
    expect(allows(false, "trusted")).toBe(true);
    expect(allows(true, "trusted")).toBe(false);
    expect(allows(false, "restricted")).toBe(false);
  });
});
