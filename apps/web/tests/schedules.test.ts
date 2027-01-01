import { expect, test } from "bun:test";
import type { ScheduleSummary } from "@stanley2058/lilac-client-protocol";
import { momentLabel, timingLabel } from "../src/schedule-time";
import { scheduleSections } from "../src/schedules";

const words = (timing: ScheduleSummary["timing"], timezone = "UTC") =>
  timingLabel({ timing, timezone }, "UTC").replace(/\s/gu, " ");
const cron = (expression: string, timezone?: string) =>
  words({ kind: "cron", expression }, timezone);

test("common timings read as words and others keep their expression", () => {
  expect(words({ kind: "at", at: 0 })).toBe("Once");
  expect(words({ kind: "every", minutes: 1 })).toBe("Every minute");
  expect(words({ kind: "every", minutes: 90 })).toBe("Every 90 min");
  expect(words({ kind: "every", minutes: 60 })).toBe("Every hour");
  expect(words({ kind: "every", minutes: 2880 })).toBe("Every 2 days");
  expect(cron("*/15 * * * *")).toBe("Every 15 min");
  expect(cron("5 * * * *")).toBe("Hourly at :05");
  expect(cron("0 9 * * *")).toMatch(/^Daily at 0?9:00/u);
  expect(cron("0 9 * * 1-5")).toMatch(/^Weekdays at /u);
  expect(cron("0 9 * * 1,7")).toMatch(/^Mon, Sun at /u);
  expect(cron("0 9 1 * *")).toMatch(/^Monthly on day 1 at /u);
  for (const expression of [
    "*/17 * * * *",
    "*/40 * * * *",
    "0 9 1 * 1",
    "0 9-17 * * *",
    "0 9 * 6 *",
    "0 9 * * MON",
    "0 0 9 * * *",
  ])
    expect(cron(expression)).toBe(expression);
});

test("a cron time names its zone only when it differs from the viewer's", () => {
  expect(cron("0 9 * * *")).not.toContain("(");
  expect(cron("0 9 * * *", "Asia/Taipei")).toEndWith("(Asia/Taipei)");
});

test("moments near now use a day word", () => {
  const now = new Date(2026, 5, 10, 12).getTime();
  const at = (day: number) => momentLabel(new Date(2026, 5, day, 9).getTime(), now);
  expect(at(10)).toMatch(/^0?9:00/u);
  expect(at(11)).toStartWith("tomorrow ");
  expect(at(9)).toStartWith("yesterday ");
  expect(at(14)).toStartWith("Sun ");
  expect(at(17)).toStartWith("Jun 17");
});

const schedule = (id: string, change: Partial<ScheduleSummary>): ScheduleSummary => ({
  id,
  title: id,
  platform: "native",
  thread: { id: "a", title: "Kitchen" },
  canEdit: true,
  state: "active",
  timing: { kind: "every", minutes: 60 },
  timezone: "UTC",
  ...change,
});

test("sections put failing schedules first and hide empty ones", () => {
  const all = [
    schedule("paused", { state: "paused", problem: "check" }),
    schedule("missed", { state: "ended", problem: "run", thread: { id: "c", title: "Trips" } }),
    schedule("done", { state: "ended", thread: { id: "c", title: "Trips" } }),
    schedule("later", { nextRunAt: 20 }),
    schedule("sooner", { nextRunAt: 10 }),
    schedule("failing", { problem: "run", thread: { id: "b", title: "Work" } }),
  ];
  const ids = (filter?: Parameters<typeof scheduleSections>[1]) =>
    scheduleSections(all, filter).map(({ id, schedules }) => [id, ...schedules.map((s) => s.id)]);
  expect(ids()).toEqual([
    ["attention", "missed", "failing"],
    ["active", "sooner", "later"],
    ["paused", "paused"],
    ["ended", "done"],
  ]);
  expect(ids({ threadId: "b" })).toEqual([["attention", "failing"]]);
  expect(ids({ query: "kitchen" }).flat()).not.toContain("failing");
  expect(ids({ query: "LATER" })).toEqual([["active", "later"]]);
  const watch = schedule("watch", { platform: "heartbeat", thread: undefined });
  expect(scheduleSections([...all, watch], { query: "heartbeat" })[0]?.schedules).toEqual([watch]);
  expect(scheduleSections([watch], { threadId: "a" })).toEqual([]);
});
