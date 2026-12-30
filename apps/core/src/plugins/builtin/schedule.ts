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

const SCHEDULE_TOOL: CoreLevel1ToolSpec = markDeferred(
  "run yourself later: reminders, recurring tasks, and watching something until it changes",
  markBoundedBuiltinOutput({
    name: "schedule",
    supportsBatch: false,
    isEnabled: ({ runtime, requestContext, runProfile }) => {
      if (runProfile !== "primary" || !runtime.schedules || !requestContext) return false;
      // A restricted session never starts turns on its own.
      if (requestContext.safetyMode === "restricted") return false;
      if (isHeartbeatSessionId(requestContext.sessionId)) return false;
      return canSchedule(requestContext.requestClient);
    },
    formatArgs: formatScheduleToolArgs,
    createTool: ({ runtime, cwd }) => {
      if (!runtime.schedules) {
        return adaptToolResultToHost(
          Result.err(new ScheduleToolUnavailable({ message: "schedules are unavailable" })),
        );
      }
      return createScheduleTool({ service: runtime.schedules, cwd });
    },
  }),
);

export function createBuiltinSchedulePlugin(): CoreToolPlugin {
  return {
    meta: { id: "builtin-schedule", name: "Built-in Schedule" },
    create: () => ({ level1: [SCHEDULE_TOOL], level2: [] }),
  };
}
