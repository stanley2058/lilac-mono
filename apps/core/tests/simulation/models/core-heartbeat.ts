import path from "node:path";

import type { CoreExtension, ExtendCore } from "./core-extension";

/** "often" is every two minutes, and "yearly" is further away than a timer can wait. */
export const HEARTBEATS = { often: "*/2 * * * *", yearly: "30 12 1 7 *" } as const;
export type HeartbeatPlan = keyof typeof HEARTBEATS;

export function heartbeatConfig(plan: HeartbeatPlan): object {
  return {
    enabled: true,
    cron: HEARTBEATS[plan],
    quietAfterActivityMs: 60_000,
    retryBusyMs: 20_000,
  };
}

/** The heartbeat of production, which asks the runner for a run of its own when one of its schedules is due. */
export function createCoreHeartbeat({
  production: { process, order },
  pipeline,
  bus,
  requests,
  transcripts,
  directory,
  fixedConfig,
  closing,
  fatal,
}: Parameters<ExtendCore>[0]): CoreExtension {
  const { SqliteScheduleStore, ScheduleService, createSchedulePort, runScheduleCheck } =
    process.schedules;
  const store = new SqliteScheduleStore({ dbPath: path.join(directory, "schedules.db") });
  const schedules = new ScheduleService({ store, runCheck: runScheduleCheck, reportPanic: fatal });
  pipeline.schedules = schedules;
  return {
    releases: { "scheduleStore.close": closing(store) },
    parts: {
      schedulePort: () =>
        createSchedulePort({
          runner: () => pipeline.agentRunner ?? null,
          isBashDisabled: () => false,
          safetyMode: () => "trusted",
          native: () => pipeline.native,
          discord: () => pipeline.router,
          heartbeat: () => pipeline.heartbeat,
        }),
      async startHeartbeat(initialExternalState) {
        const started = await process.heartbeat.startHeartbeatServiceResult({
          bus,
          subscriptionId: "heartbeat",
          schedules,
          hasFinishedWake: () => process.heartbeat.hasFinishedHeartbeatWake(transcripts),
          initialExternalState,
          hasUnfinishedRequest: (requestId) => requests.hasUnfinishedRequest(requestId),
          reportFatalError: fatal,
          ...(fixedConfig ? { config: fixedConfig } : {}),
        });
        return started.mapError(
          (cause) => new order.start.RequestPipelineStartFailed({ cause, message: cause.message }),
        );
      },
    },
  };
}
