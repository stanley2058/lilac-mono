import { isHeartbeatSessionId } from "@stanley2058/lilac-surface-contracts/heartbeat-session";
import { adaptToolResultToHost } from "@stanley2058/lilac-utils/tool-result-adapters";
import { canSchedule } from "@stanley2058/lilac-workflow/schedules/schedule-domain";
import { Result } from "better-result";

import {
  createScheduleTool,
  formatScheduleToolArgs,
  ScheduleToolUnavailable,
} from "../../tools/schedule";
import {
  markBoundedBuiltinOutput,
  markDeferred,
  type CoreLevel1ToolSpec,
  type CoreToolPlugin,
} from "../types";

const scheduleTool = (nativeOwnerId: string | undefined): CoreLevel1ToolSpec =>
  markDeferred(
    "run yourself later: reminders, recurring tasks, and watching something until it changes",
    markBoundedBuiltinOutput({
      name: "schedule",
      supportsBatch: false,
      isEnabled: ({ runtime, requestContext, runProfile }) => {
        if (runProfile !== "primary" || !runtime.schedules || !requestContext) return false;
        // A restricted session never starts turns on its own.
        if (requestContext.safetyMode === "restricted") return false;
        return (
          isHeartbeatSessionId(requestContext.sessionId) ||
          canSchedule(requestContext.requestClient)
        );
      },
      formatArgs: formatScheduleToolArgs,
      createTool: ({ runtime, cwd, requestContext }) => {
        const { schedules, nativeSearch } = runtime;
        if (!schedules || !requestContext) {
          return adaptToolResultToHost(
            Result.err(new ScheduleToolUnavailable({ message: "schedules are unavailable" })),
          );
        }
        return createScheduleTool({
          service: schedules,
          cwd,
          isHeartbeatEnabled: runtime.config?.surface.heartbeat.enabled === true,
          isHeartbeatRun: isHeartbeatSessionId(requestContext.sessionId),
          heartbeatOwner: {
            id: nativeOwnerId,
            linkedDiscordIds: async (userId) =>
              nativeSearch ? nativeSearch.linkedDiscordIds(userId) : Result.ok([]),
          },
        });
      },
    }),
  );

export function createBuiltinSchedulePlugin(nativeOwnerId?: string): CoreToolPlugin {
  return {
    meta: { id: "builtin-schedule", name: "Built-in Schedule" },
    create: () => ({ level1: [scheduleTool(nativeOwnerId)], level2: [] }),
  };
}
