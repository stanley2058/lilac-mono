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

/** The heartbeat service of production, which asks the runner for a run of its own on a schedule. */
export function createCoreHeartbeat({
  production: { process, order },
  bus,
  requests,
  fixedConfig,
  fatal,
}: Parameters<ExtendCore>[0]): CoreExtension {
  return {
    parts: {
      async startHeartbeat(initialExternalState) {
        const started = await process.heartbeat.startHeartbeatServiceResult({
          bus,
          subscriptionId: "heartbeat",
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
