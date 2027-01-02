import path from "node:path";
import type {
  RunScheduleCheck,
  SchedulePort,
} from "@stanley2058/lilac-workflow/schedules/schedule-service";
import type { CoreExtension, ExtendCore } from "./core-extension";

export const SCHEDULE_DB = "schedules.db";

/**
 * The schedules of production, one service for each life of Core. What a case has of them shares it, as the heartbeat
 * shares it with the schedules of conversations.
 */
export function createCoreSchedules(
  {
    production: { process },
    pipeline,
    requests,
    directory,
    closing,
    fatal,
  }: Pick<
    Parameters<ExtendCore>[0],
    "production" | "pipeline" | "requests" | "directory" | "closing" | "fatal"
  >,
  options: {
    readonly runCheck?: RunScheduleCheck;
    /** Puts something between the service and the surfaces. */
    readonly wrap?: (port: SchedulePort) => SchedulePort;
  } = {},
): CoreExtension {
  if (pipeline.schedules) return {};
  const { SqliteScheduleStore, ScheduleService, createSchedulePort, runScheduleCheck } =
    process.schedules;
  const { runCheck = runScheduleCheck, wrap = (port) => port } = options;
  const store = new SqliteScheduleStore({ dbPath: path.join(directory, SCHEDULE_DB) });
  pipeline.schedules = new ScheduleService({ store, runCheck, reportPanic: fatal });
  return {
    releases: { "scheduleStore.close": closing(store) },
    parts: {
      schedulePort: () =>
        wrap(
          createSchedulePort({
            requests,
            runner: () => pipeline.agentRunner ?? null,
            isBashDisabled: () => false,
            safetyMode: () => "trusted",
            native: () => pipeline.native,
            discord: () => pipeline.router,
            heartbeat: () => pipeline.heartbeat,
          }),
        ),
    },
  };
}
