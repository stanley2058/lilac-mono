import type { ScheduleSummary } from "@stanley2058/lilac-client-protocol";

const DAY_MS = 86_400_000;
/** 4 January 1970 was a Sunday, so a cron weekday is an offset from it. */
const FIRST_SUNDAY_MS = 3 * DAY_MS;

const time = (date: Date, timeZone?: string) =>
  date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", timeZone });

const cronTime = (hour: number, minute: number) =>
  time(new Date(Date.UTC(1970, 0, 1, hour, minute)), "UTC");

const weekday = (day: number) =>
  new Date(FIRST_SUNDAY_MS + (day % 7) * DAY_MS).toLocaleDateString([], {
    weekday: "short",
    timeZone: "UTC",
  });

function weekdaysLabel(field: string): string | undefined {
  if (field === "*") return "Daily";
  if (field === "1-5") return "Weekdays";
  if (!/^[0-7](,[0-7])*$/u.test(field)) return undefined;
  return field
    .split(",")
    .map((day) => weekday(Number(day)))
    .join(", ");
}

/** Common patterns in words. Any other expression shows as it is. */
function cronLabel(expression: string): string {
  const fields = expression.trim().split(/\s+/u);
  const [minute = "", hour = "", day, month, days = ""] = fields;
  if (fields.length !== 5 || month !== "*") return expression;
  const step = /^\*\/(\d+)$/u.exec(minute)?.[1];
  const everyDay = day === "*" && days === "*";
  // Any other step starts again at each hour, so its runs are not evenly spaced.
  if (everyDay && hour === "*" && step && 60 % Number(step) === 0) return everyLabel(Number(step));
  if (!/^\d+$/u.test(minute)) return expression;
  if (everyDay && hour === "*") return `Hourly at :${minute.padStart(2, "0")}`;
  if (!/^\d+$/u.test(hour)) return expression;
  const at = cronTime(Number(hour), Number(minute));
  if (day !== "*")
    return days === "*" && /^\d+$/u.test(day!) ? `Monthly on day ${day} at ${at}` : expression;
  const label = weekdaysLabel(days);
  return label ? `${label} at ${at}` : expression;
}

const units = [
  { name: "day", minutes: 1440 },
  { name: "hour", minutes: 60 },
] as const;

function everyLabel(minutes: number): string {
  const unit = units.find((candidate) => minutes % candidate.minutes === 0);
  if (!unit) return minutes === 1 ? "Every minute" : `Every ${minutes} min`;
  const count = minutes / unit.minutes;
  return count === 1 ? `Every ${unit.name}` : `Every ${count} ${unit.name}s`;
}

export function timingLabel(
  { timing, timezone }: Pick<ScheduleSummary, "timing" | "timezone">,
  localTimezone = new Intl.DateTimeFormat().resolvedOptions().timeZone,
): string {
  switch (timing.kind) {
    case "at":
      return "Once";
    case "every":
      return everyLabel(timing.minutes);
    case "cron": {
      const label = cronLabel(timing.expression);
      return timezone === localTimezone ? label : `${label} (${timezone})`;
    }
  }
}

function startOfDay(at: number): number {
  return new Date(at).setHours(0, 0, 0, 0);
}

/** A day name only within the week around now, so it is never ambiguous. */
export function momentLabel(at: number, now = Date.now()): string {
  const date = new Date(at);
  const days = Math.round((startOfDay(at) - startOfDay(now)) / DAY_MS);
  const clock = time(date);
  switch (true) {
    case days === 0:
      return clock;
    case days === 1:
      return `tomorrow ${clock}`;
    case days === -1:
      return `yesterday ${clock}`;
    case Math.abs(days) < 7:
      return `${date.toLocaleDateString([], { weekday: "short" })} ${clock}`;
    default:
      return date.toLocaleString([], {
        month: "short",
        day: "numeric",
        ...(date.getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" }),
        hour: "numeric",
        minute: "2-digit",
      });
  }
}
