import type { ScheduleDetail, ScheduleSummary } from "@stanley2058/lilac-client-protocol";

const HOUR_MS = 3_600_000;
const now = Date.now();
const base = {
  platform: "native",
  thread: { id: "sample-thread", title: "Kitchen shopping" },
  canEdit: true,
  timezone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
} as const;

export const scheduleSamples: readonly ScheduleSummary[] = [
  {
    ...base,
    id: "sample-failing",
    title: "Blue kettle stock",
    state: "active",
    timing: { kind: "every", minutes: 60 },
    nextRunAt: now + HOUR_MS / 2,
    problem: "check",
  },
  {
    ...base,
    id: "sample-active",
    title: "Morning release summary",
    state: "active",
    timing: { kind: "cron", expression: "0 9 * * 1-5" },
    nextRunAt: now + 14 * HOUR_MS,
    lastRunAt: now - 10 * HOUR_MS,
  },
  {
    ...base,
    id: "sample-heartbeat",
    title: "Passport renewal",
    platform: "heartbeat",
    thread: undefined,
    state: "active",
    timing: { kind: "every", minutes: 1440 },
    nextRunAt: now + 20 * HOUR_MS,
  },
  {
    ...base,
    id: "sample-paused",
    title: "Weekly dependency audit",
    state: "paused",
    timing: { kind: "cron", expression: "30 10 * * 1" },
  },
  {
    ...base,
    id: "sample-ended",
    title: "Book the train",
    state: "ended",
    timing: { kind: "at", at: now - 30 * HOUR_MS },
    lastRunAt: now - 30 * HOUR_MS,
  },
];

export const scheduleDetailSample: ScheduleDetail = {
  note: "Tell me when the blue kettle is back in stock.\n\n- Stay quiet while it is sold out.",
  check: {
    command: "curl -fsS https://example.com/kettle | grep -q 'In stock'",
    lastAt: now - HOUR_MS / 2,
    failure: "Exit code 6.\ncurl: (6) Could not resolve host",
  },
};
