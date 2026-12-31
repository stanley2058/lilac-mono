import { nativeThreadId } from "@stanley2058/lilac-surface-contracts/native/native-protocol";
import type { DiscordRequestRouter } from "@stanley2058/lilac-surface-discord/discord-request-router";
import type { NativeRuntime } from "@stanley2058/lilac-surface-native/runtime";
import type { SessionSafetyMode } from "@stanley2058/lilac-surface-contracts/session-policy";
import type { Schedule } from "@stanley2058/lilac-workflow/schedules/schedule-domain";
import type { SchedulePort } from "@stanley2058/lilac-workflow/schedules/schedule-service";
import { Result } from "better-result";

/** Starts each run in the conversation that created its schedule. */
export function createSchedulePort(surfaces: {
  readonly isBusy: (sessionId: string) => boolean;
  readonly isBashDisabled: () => boolean;
  readonly safetyMode: (schedule: Schedule) => SessionSafetyMode;
  readonly native: () => Pick<
    NativeRuntime,
    "deliverJobWake" | "isThreadClosed" | "canRunCommands"
  > | null;
  readonly discord: () => Pick<DiscordRequestRouter, "publishJobWake"> | null;
}): SchedulePort {
  return {
    isBusy: surfaces.isBusy,
    isClosed: ({ platform, sessionId }) =>
      platform === "native" &&
      surfaces.native()?.isThreadClosed(nativeThreadId(sessionId)) === true,
    allowsCheck: (schedule) => {
      if (surfaces.isBashDisabled()) return false;
      if (surfaces.safetyMode(schedule) === "restricted") return false;
      if (schedule.platform !== "native") return true;
      return (
        surfaces.native()?.canRunCommands({
          threadId: nativeThreadId(schedule.sessionId),
          userId: schedule.userId,
        }) === true
      );
    },
    deliver: async ({ schedule, wakeId, text }) => {
      const delivered =
        schedule.platform === "native"
          ? surfaces.native()?.deliverJobWake({
              wakeId,
              threadId: nativeThreadId(schedule.sessionId),
              userId: schedule.userId,
              text,
              scheduledRun: { title: schedule.title, note: schedule.note },
            })
          : await surfaces.discord()?.publishJobWake({
              wakeId,
              sessionId: schedule.sessionId,
              origins: [{ messageId: schedule.originMessageId, userId: schedule.userId }],
              promptText: text,
              isScheduled: true,
            });
      if (!delivered) return Result.ok("unavailable");
      return delivered.map((delivery) => (delivery === "abandon" ? "closed" : delivery));
    },
  };
}
