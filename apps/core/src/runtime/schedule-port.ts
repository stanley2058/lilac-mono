import type { createCoreRequestDelivery } from "@stanley2058/lilac-request-delivery";
import { nativeThreadId } from "@stanley2058/lilac-surface-contracts/native/native-protocol";
import type { DiscordRequestRouter } from "@stanley2058/lilac-surface-discord/discord-request-router";
import type { NativeRuntime } from "@stanley2058/lilac-surface-native/runtime";
import type { SessionSafetyMode } from "@stanley2058/lilac-surface-contracts/session-policy";
import {
  isHeartbeatDiscovery,
  type Schedule,
} from "@stanley2058/lilac-workflow/schedules/schedule-domain";
import type {
  ScheduleDelivery,
  SchedulePort,
} from "@stanley2058/lilac-workflow/schedules/schedule-service";
import { Result, type Result as ResultType } from "better-result";

import type { HeartbeatService } from "../heartbeat/heartbeat-service";

function conversationDelivery(
  delivered: ResultType<"accepted" | "unavailable" | "closed" | "abandon", Error> | undefined,
): ResultType<ScheduleDelivery, Error> {
  if (!delivered) return Result.ok("unavailable");
  return delivered.map((delivery) => (delivery === "abandon" ? "closed" : delivery));
}

/** Gives each run to the conversation that created its schedule, or to the heartbeat. */
export function createSchedulePort(surfaces: {
  readonly requests?: Pick<
    ReturnType<typeof createCoreRequestDelivery>["store"],
    "state" | "load" | "answers"
  >;
  readonly runner: () => { readonly isSessionBusy: (sessionId: string) => boolean } | null;
  readonly isBashDisabled: () => boolean;
  readonly safetyMode: (schedule: Schedule) => SessionSafetyMode;
  readonly native: () => Pick<
    NativeRuntime,
    "deliverJobWake" | "hasJobWake" | "isThreadClosed" | "canRunCommands"
  > | null;
  readonly discord: () => Pick<DiscordRequestRouter, "publishJobWake"> | null;
  readonly heartbeat: () => Omit<HeartbeatService, "stopOutcome"> | null;
}): SchedulePort {
  return {
    previousDelivery: (wakeId, schedule) => {
      if (schedule.platform === "native") {
        const receipt = surfaces.native()?.hasJobWake({
          wakeId,
          threadId: nativeThreadId(schedule.sessionId),
          userId: schedule.userId,
        });
        if (!receipt) return "unavailable";
        return receipt.match({
          ok: (known) => (known ? ("accepted" as const) : undefined),
          err: () => "unavailable" as const,
        });
      }
      const requests = surfaces.requests;
      // Recovery still needs accepted work, but a terminal outcome stands even if cleanup data is damaged.
      return requests
        ?.state(wakeId)
        .andThen((record) =>
          record.state === "accepted" ? requests.load(wakeId) : Result.ok(record),
        )
        .match({
          ok: (record) => {
            if (record.state === "prepared") return undefined;
            if (record.state === "terminal" && record.outcome.code === "record-damaged")
              return "damaged" as const;
            return "accepted" as const;
          },
          err: (error) => {
            if (error._tag === "RequestDeliveryNotFound") return undefined;
            if (error._tag === "RequestDeliveryCodecFailure") return "damaged" as const;
            return "unavailable" as const;
          },
        });
    },
    recordMissed: ({ sessionId }, wakeId, text) =>
      surfaces.requests?.answers.recordDisruption(sessionId, `schedule:${wakeId}`, text) ??
      Result.ok(undefined),
    prepare: async () => surfaces.heartbeat()?.prepare(),
    formatRun: (schedule, run, now) => {
      if (schedule.platform !== "heartbeat") return undefined;
      return surfaces.heartbeat()?.formatRun(schedule, run, now);
    },
    mustWait: (schedule) => {
      const runner = surfaces.runner();
      if (!runner) return true;
      if (schedule.platform !== "heartbeat") return false;
      if (isHeartbeatDiscovery(schedule) && runner.isSessionBusy(schedule.sessionId)) return true;
      return surfaces.heartbeat()?.mustWait(schedule) ?? true;
    },
    isClosed: ({ platform, sessionId }) =>
      platform === "native" &&
      surfaces.native()?.isThreadClosed(nativeThreadId(sessionId)) === true,
    allowsCheck: (schedule) => {
      if (surfaces.isBashDisabled()) return false;
      if (schedule.platform === "heartbeat") return true;
      if (surfaces.safetyMode(schedule) === "restricted") return false;
      if (schedule.platform !== "native") return true;
      return surfaces.native()?.canRunCommands({
        threadId: nativeThreadId(schedule.sessionId),
        userId: schedule.userId,
      });
    },
    deliver: async (run) => {
      const { schedule, wakeId, text } = run;
      switch (schedule.platform) {
        case "heartbeat":
          return (await surfaces.heartbeat()?.deliver(run)) ?? Result.ok("unavailable");
        case "native":
          return conversationDelivery(
            surfaces.native()?.deliverJobWake({
              wakeId,
              threadId: nativeThreadId(schedule.sessionId),
              userId: schedule.userId,
              text,
              scheduledWake: run.scheduledWake,
              scheduledRun: { title: schedule.title, note: schedule.note },
            }),
          );
        case "discord":
          return conversationDelivery(
            await surfaces.discord()?.publishJobWake({
              wakeId,
              sessionId: schedule.sessionId,
              origins: [{ messageId: schedule.originMessageId, userId: schedule.userId }],
              promptText: text,
              isScheduled: true,
              scheduledWake: run.scheduledWake,
            }),
          );
      }
    },
  };
}
