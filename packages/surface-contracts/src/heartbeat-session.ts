import { captureError } from "@stanley2058/lilac-utils/error-capture";
import { isPanic, type CoreConfig } from "@stanley2058/lilac-utils";
import { Result } from "better-result";

import { matchesMagicToken } from "@stanley2058/lilac-utils/magic-token";
import { preserveToolPanic } from "@stanley2058/lilac-utils/tool-result-adapters";

export const HEARTBEAT_SESSION_ID = "__heartbeat__";
export const HEARTBEAT_OK_TOKEN = "HEARTBEAT_OK";
const HEARTBEAT_SESSION_ALIAS = "heartbeat";

export type HeartbeatQuietState = {
  inside: boolean;
  label: "inside" | "outside";
  timezone?: string;
  localTime?: string;
};

export function isHeartbeatSessionId(sessionId: string): boolean {
  return sessionId === HEARTBEAT_SESSION_ID;
}

export function isHeartbeatAckText(finalText: string): boolean {
  return matchesMagicToken(finalText, HEARTBEAT_OK_TOKEN);
}

export function resolveHeartbeatModelOverride(cfg: {
  surface?: {
    router?: {
      sessionModes?: Record<string, { model?: string } | undefined>;
    };
  };
}): string | undefined {
  const sessionModes = cfg.surface?.router?.sessionModes;
  const direct = sessionModes?.[HEARTBEAT_SESSION_ID]?.model?.trim();
  if (direct) return direct;

  const alias = sessionModes?.[HEARTBEAT_SESSION_ALIAS]?.model?.trim();
  if (alias) return alias;

  return undefined;
}

export function getHeartbeatQuietState(params: {
  nowMs: number;
  quietHours?: CoreConfig["surface"]["heartbeat"]["softQuietHours"];
}): HeartbeatQuietState {
  const quietHours = params.quietHours;
  if (!quietHours) {
    return {
      inside: false,
      label: "outside",
    };
  }

  const local = resolveLocalHourMinute(params.nowMs, quietHours.timezone);
  const start = parseHourMinute(quietHours.start);
  const end = parseHourMinute(quietHours.end);
  const current = local.hour * 60 + local.minute;

  let inside: boolean;
  if (start === end) {
    inside = true;
  } else if (start < end) {
    inside = current >= start && current < end;
  } else {
    inside = current >= start || current < end;
  }

  return {
    inside,
    label: inside ? "inside" : "outside",
    timezone: quietHours.timezone,
    localTime: `${local.hour.toString().padStart(2, "0")}:${local.minute.toString().padStart(2, "0")}`,
  };
}

export function buildOrdinaryHeartbeatOverlay(params: {
  requestId: string;
  sessionId: string;
}): string {
  return [
    "## Heartbeat Context",
    "The heartbeat is your background session. It follows up on its own and sends a message only when something needs the user.",
    "When the user replies to one of its messages, or resolves, corrects, or changes a matter it follows, update the record of that matter before you finish: its schedule (schedule tool, action 'list' with all: true), or else the heartbeat's notes, as the heartbeat skill says. Look there too when the user refers to ongoing work that is missing from your context.",
    "Where later work goes. This replaces older rules in AGENTS.md:",
    "- The schedule tool, default target: reminders, recurring tasks, and 'tell me here when X'.",
    "- The schedule tool, target 'heartbeat', with the destination in the note: 'keep an eye on X', also when its updates come here, whatever else should stay quiet or report elsewhere, and follow-ups that you found yourself.",
    "- heartbeat/WORK.md, as the heartbeat skill says: a matter that you can neither date nor poll, such as 'once I have chosen a vendor'. If a command or a look at a page can tell, it is a schedule.",
    "If the user's words leave the choice open, ask them. Before you create a schedule, look for one that covers the matter, as the tool says.",
    `This conversation is sessionId='${params.sessionId}', and this request is requestId='${params.requestId}'.`,
  ].join("\n");
}

export function buildHeartbeatSessionOverlay(params: {
  nowMs: number;
  heartbeat: CoreConfig["surface"]["heartbeat"];
}): string {
  const quietState = getHeartbeatQuietState({
    nowMs: params.nowMs,
    quietHours: params.heartbeat.softQuietHours,
  });

  const lines = [
    "## Heartbeat Quiet Hours",
    `Current local quiet-hours state: ${quietState.label}${quietState.localTime ? ` (${quietState.localTime})` : ""}${quietState.timezone ? ` tz=${quietState.timezone}` : ""}.`,
  ];

  if (quietState.inside) {
    lines.push("If inside quiet hours, do not proactively message for low-priority findings.");
    lines.push(
      "You may still update working notes, check ongoing watches, and surface urgent items.",
    );
  } else {
    lines.push("Outside quiet hours, you may proactively surface findings when warranted.");
  }

  return lines.join("\n");
}

/** Where a proactive message goes when the matter itself names no destination. */
export function formatHeartbeatOutputTarget(defaultOutputSession: string | undefined): string {
  if (!defaultOutputSession)
    return "Default destination: none is set. Do not guess one. Keep the finding in the note.";
  const slashIndex = defaultOutputSession.indexOf("/");
  const isQualified = slashIndex > 0 && slashIndex < defaultOutputSession.length - 1;
  const target = isQualified
    ? `client=${defaultOutputSession.slice(0, slashIndex)}, session=${defaultOutputSession.slice(slashIndex + 1)}`
    : `session=${defaultOutputSession}`;
  return `Default destination: ${target}. A matter's own destination comes first. If that one is unavailable, keep the finding. Do not send it elsewhere.`;
}

function parseHourMinute(value: string): number {
  const [hourRaw, minuteRaw] = value.split(":");
  return Number(hourRaw) * 60 + Number(minuteRaw);
}

function resolveLocalHourMinute(
  nowMs: number,
  timezone: string | undefined,
): { hour: number; minute: number } {
  const formatter = createQuietHoursFormatter(timezone);

  const parts = formatter.formatToParts(new Date(nowMs));
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? "0");
  const minute = Number(parts.find((part) => part.type === "minute")?.value ?? "0");
  return { hour, minute };
}

function createQuietHoursFormatter(timezone: string | undefined): Intl.DateTimeFormat {
  const created = Result.try({
    try: () =>
      new Intl.DateTimeFormat("en-GB", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
        ...(timezone ? { timeZone: timezone } : {}),
      }),
    catch: captureError,
  });
  if (created.isErr()) {
    if (isPanic(created.error.cause)) preserveToolPanic(created.error.cause);
    return new Intl.DateTimeFormat("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  }
  return created.value;
}
