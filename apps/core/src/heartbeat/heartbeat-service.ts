import { captureError } from "@stanley2058/lilac-utils/error-capture";
import {
  lilacEventTypes,
  type CmdRequestMessageData,
  type EventDeliveryDoneError,
  type EventDeliveryStartFailed,
  type EventDeliveryStopFailed,
  type LilacBus,
} from "@stanley2058/lilac-event-bus";
import {
  createLogger,
  formatTaggedErrorForLog,
  getCoreConfig,
  isPanic,
  opaqueErrorCause,
  type CoreConfig,
} from "@stanley2058/lilac-utils";
import { Result, TaggedError, type Result as ResultType } from "better-result";
import { safeRuntimeErrorText } from "@stanley2058/lilac-utils/runtime-error-format";
import { preserveToolPanic } from "@stanley2058/lilac-utils/tool-result-adapters";

import {
  HEARTBEAT_SESSION_ID,
  isHeartbeatSessionId,
  resolveHeartbeatModelOverride,
} from "@stanley2058/lilac-surface-contracts/heartbeat-session";
import { consumerId } from "@stanley2058/lilac-event-bus/event-bus-consumer";
import { acceptPendingPublication } from "@stanley2058/lilac-event-bus/event-bus-result";
import {
  isHeartbeatDiscovery,
  ScheduleInvalid,
} from "@stanley2058/lilac-workflow/schedules/schedule-domain";
import type {
  SchedulePort,
  ScheduleService,
} from "@stanley2058/lilac-workflow/schedules/schedule-service";

import { formatHeartbeatWakeText } from "./heartbeat-wake-text";

type HeartbeatLifecycleSubscription = {
  readonly done: Promise<ResultType<void, EventDeliveryDoneError>>;
  stop(): Promise<ResultType<void, EventDeliveryStopFailed>>;
};

const DEFAULT_HEARTBEAT_CRON = "*/30 * * * *";

export class HeartbeatLifecycleEventInvalid extends TaggedError("HeartbeatLifecycleEventInvalid")<{
  readonly message: string;
}> {}

class HeartbeatConfigReloadError extends TaggedError("HeartbeatConfigReloadError")<{
  readonly cause: unknown;
  readonly message: string;
}> {}

export class HeartbeatServiceStopFailed extends TaggedError("HeartbeatServiceStopFailed")<{
  readonly cause: unknown;
  readonly message: string;
}> {}

type HeartbeatServiceStartError = HeartbeatConfigReloadError | EventDeliveryStartFailed;
type HeartbeatServiceStopError =
  | EventDeliveryStopFailed
  | EventDeliveryDoneError
  | HeartbeatServiceStopFailed;

/** Runs the heartbeat's schedules in its own session. */
export type HeartbeatService = Required<Pick<SchedulePort, "prepare" | "formatRun">> &
  Pick<SchedulePort, "mustWait" | "deliver"> & {
    stopOutcome(): Promise<
      | { readonly kind: "result"; readonly result: ResultType<void, HeartbeatServiceStopError> }
      | { readonly kind: "panic"; readonly panic: import("better-result").Panic }
    >;
  };

async function reloadHeartbeatCoreConfig(): Promise<
  ResultType<CoreConfig, HeartbeatConfigReloadError>
> {
  const captured = await Result.tryPromise({
    try: async () => {
      return Result.ok(await getCoreConfig());
    },
    catch: captureError,
  });

  if (captured.isErr()) {
    const caught = captured.error.cause;
    if (isPanic(caught)) preserveToolPanic(caught);
    return Result.err(
      new HeartbeatConfigReloadError({
        cause: opaqueErrorCause(caught, "Opaque core-config reload failure"),
        message: safeRuntimeErrorText(caught, "Core config reload failed"),
      }),
    );
  }
  return captured.value;
}

export async function startHeartbeatServiceResult(params: {
  bus: LilacBus;
  subscriptionId: string;
  schedules: Pick<ScheduleService, "syncHeartbeatDiscovery">;
  /** Whether a wake has finished, and so has moved the watches of an older version to schedules. */
  hasFinishedWake: () => boolean;
  config?: CoreConfig;
  initialExternalState?: {
    activeRequestIds?: readonly string[];
  };
  hasUnfinishedRequest: (requestId: string) => ResultType<boolean, Error>;
  now?: () => number;
  reportFatalError: (error: Error) => void;
}): Promise<ResultType<HeartbeatService, HeartbeatServiceStartError>> {
  const logger = createLogger({ module: "heartbeat-service" });
  const now = params.now ?? (() => Date.now());
  let cfg: CoreConfig;
  if (params.config) {
    cfg = params.config;
  } else {
    const loaded = await reloadHeartbeatCoreConfig();
    if (loaded.isErr()) return Result.err(loaded.error);
    cfg = loaded.value;
  }
  let coreConfigReloadHadError = false;
  let lastCoreConfigReloadError: string | null = null;

  const activeExternalRequestIds = new Set(params.initialExternalState?.activeRequestIds ?? []);
  const outstandingHeartbeatRequestIds = new Set<string>();
  let runningHeartbeatRequestId: string | null = null;
  let lastExternalActivityAt = 0;
  let blockedUntil = 0;
  let unusableCron: string | null = null;
  let stopped = false;

  async function reloadCoreConfigIfNeeded(): Promise<void> {
    if (params.config) return;

    const reloaded = await reloadHeartbeatCoreConfig();
    if (reloaded.isErr()) {
      const { message } = reloaded.error;
      if (!coreConfigReloadHadError || lastCoreConfigReloadError !== message) {
        logger.warn("core-config reload failed; using last known config", {
          path: "core-config.yaml",
          ...formatTaggedErrorForLog(reloaded.error),
          outcome: "retaining-last-known-config",
        });
      }

      coreConfigReloadHadError = true;
      lastCoreConfigReloadError = message;
      return;
    }
    cfg = reloaded.value;
    if (coreConfigReloadHadError) {
      logger.info("core-config reload recovered", { path: "core-config.yaml" });
    }
    coreConfigReloadHadError = false;
    lastCoreConfigReloadError = null;
  }

  function syncDiscovery(): void {
    const { enabled, cron } = cfg.surface.heartbeat;
    const expression = cron === unusableCron ? DEFAULT_HEARTBEAT_CRON : cron;
    params.schedules.syncHeartbeatDiscovery(enabled ? expression : null).tapError((error) => {
      if (!ScheduleInvalid.is(error) || expression === DEFAULT_HEARTBEAT_CRON) {
        logger.error("heartbeat schedule could not be stored", formatTaggedErrorForLog(error));
        return;
      }
      logger.warn("heartbeat cron is unusable; falling back to */30 * * * *", {
        cron,
        ...formatTaggedErrorForLog(error),
        outcome: "using-default-cron",
      });
      unusableCron = cron;
      syncDiscovery();
    });
  }

  /** The wake that can take a follow-up as input. */
  function runningWake(): string | null {
    forgetEndedRequests(outstandingHeartbeatRequestIds);
    if (!runningHeartbeatRequestId) return null;
    return outstandingHeartbeatRequestIds.has(runningHeartbeatRequestId)
      ? runningHeartbeatRequestId
      : null;
  }

  const deliver: HeartbeatService["deliver"] = async ({
    schedule,
    wakeId,
    text,
    scheduledWake,
  }) => {
    if (stopped) return Result.ok("unavailable");
    const joinedRequestId = isHeartbeatDiscovery(schedule) ? null : runningWake();
    const requestId = joinedRequestId ?? `heartbeat:${wakeId}`;
    const modelOverride = resolveHeartbeatModelOverride(cfg);
    const data: CmdRequestMessageData = {
      requestDeliveryId: wakeId,
      queue: joinedRequestId ? "steer" : "prompt",
      // The look for work must not run beside other work. A follow-up has a time to keep.
      ...(isHeartbeatDiscovery(schedule) ? { runPolicy: "idle_only_global" as const } : {}),
      origin: { kind: "heartbeat", reason: "interval" },
      ...(scheduledWake ? { raw: { scheduledWake } } : {}),
      messages: [{ role: "user", content: text }],
      ...(modelOverride ? { modelOverride } : {}),
    };
    outstandingHeartbeatRequestIds.add(requestId);
    const published = acceptPendingPublication(
      await params.bus.publish(lilacEventTypes.CmdRequestMessage, data, {
        headers: {
          request_id: requestId,
          session_id: HEARTBEAT_SESSION_ID,
          request_client: "unknown",
        },
      }),
    );
    if (published.isErr()) {
      if (!joinedRequestId) outstandingHeartbeatRequestIds.delete(requestId);
      return Result.err(new Error(published.error.message));
    }
    logger.info("heartbeat request published", {
      requestId,
      scheduleId: schedule.scheduleId,
      joinsRunningWake: joinedRequestId !== null,
    });
    return Result.ok("accepted");
  };

  /** Redis can deliver the start of a request again after its end, and can lose the end. */
  function forgetEndedRequests(requestIds: Set<string>): void {
    for (const requestId of requestIds) {
      if (!params.hasUnfinishedRequest(requestId).unwrapOr(true)) requestIds.delete(requestId);
    }
  }

  function isInUse(): boolean {
    forgetEndedRequests(activeExternalRequestIds);
    if (activeExternalRequestIds.size > 0) {
      logger.info("heartbeat wake suppressed", {
        suppression: "external_request_running",
        activeExternalRequests: activeExternalRequestIds.size,
      });
      return true;
    }
    const { quietAfterActivityMs } = cfg.surface.heartbeat;
    const ageMs = now() - lastExternalActivityAt;
    if (lastExternalActivityAt === 0 || ageMs >= quietAfterActivityMs) return false;
    logger.info("heartbeat wake suppressed", {
      suppression: "recent_external_activity",
      quietAfterActivityMs,
      ageMs,
    });
    return true;
  }

  const mustWait: HeartbeatService["mustWait"] = (schedule) => {
    if (stopped || !cfg.surface.heartbeat.enabled) return true;
    if (!isHeartbeatDiscovery(schedule)) return false;
    forgetEndedRequests(outstandingHeartbeatRequestIds);
    if (outstandingHeartbeatRequestIds.size > 0) return true;
    if (now() < blockedUntil) return true;
    if (!isInUse()) return false;
    blockedUntil = now() + cfg.surface.heartbeat.retryBusyMs;
    return true;
  };

  async function startHeartbeatLifecycleResult(): Promise<
    ResultType<HeartbeatLifecycleSubscription, EventDeliveryStartFailed>
  > {
    return params.bus.subscribeTopic(
      "evt.request",
      {
        mode: "fanout",
        subscriptionId: `${params.subscriptionId}:lifecycle`,
        consumerId: consumerId(`${params.subscriptionId}:lifecycle`),
        batch: { maxWaitMs: 1000 },
      },
      async (msg): Promise<ResultType<void, HeartbeatLifecycleEventInvalid>> => {
        if (msg.type !== lilacEventTypes.EvtRequestLifecycleChanged) {
          return Result.ok(undefined);
        }

        const requestId = msg.headers?.request_id;
        const sessionId = msg.headers?.session_id;
        if (!requestId || !sessionId) {
          const missingHeaders: Array<"request_id" | "session_id"> = [];
          if (!requestId) missingHeaders.push("request_id");
          if (!sessionId) missingHeaders.push("session_id");
          return Result.err(
            new HeartbeatLifecycleEventInvalid({
              message: `evt.request.lifecycle.changed missing required headers: ${missingHeaders.join(", ")}`,
            }),
          );
        }

        const isHeartbeat = isHeartbeatSessionId(sessionId);

        if (isHeartbeat) {
          if (msg.data.state === "running" || msg.data.state === "queued") {
            outstandingHeartbeatRequestIds.add(requestId);
          }
          if (msg.data.state === "running") runningHeartbeatRequestId = requestId;

          if (
            msg.data.state === "resolved" ||
            msg.data.state === "failed" ||
            msg.data.state === "cancelled"
          ) {
            outstandingHeartbeatRequestIds.delete(requestId);
          }

          return Result.ok(undefined);
        }

        const activityTs = msg.data.ts ?? msg.ts;
        lastExternalActivityAt = Math.max(lastExternalActivityAt, activityTs);

        if (msg.data.state === "running") {
          activeExternalRequestIds.add(requestId);
        }

        if (
          msg.data.state === "resolved" ||
          msg.data.state === "failed" ||
          msg.data.state === "cancelled"
        ) {
          activeExternalRequestIds.delete(requestId);
        }

        return Result.ok(undefined);
      },
      () => "dead-letter",
    );
  }

  const lifecycleStarted = await startHeartbeatLifecycleResult();
  if (lifecycleStarted.isErr()) return Result.err(lifecycleStarted.error);
  const activeLifecycleSub = lifecycleStarted.value;
  void activeLifecycleSub.done.then((done) => {
    if (stopped) return;
    done.match({
      ok: () => undefined,
      err: (error) => {
        logger.error(
          "Heartbeat lifecycle subscription terminated unexpectedly",
          formatTaggedErrorForLog(error),
        );
        params.reportFatalError(error);
      },
    });
  });

  async function stopHeartbeatLifecycleResult(): Promise<
    ResultType<void, EventDeliveryStopFailed | EventDeliveryDoneError>
  > {
    const lifecycleStopped = await activeLifecycleSub.stop();
    if (lifecycleStopped.isErr()) return Result.err(lifecycleStopped.error);

    const lifecycleDone = await activeLifecycleSub.done;
    if (lifecycleDone.isErr()) return Result.err(lifecycleDone.error);
    return Result.ok(undefined);
  }

  syncDiscovery();

  const stopOutcome = async (): Promise<
    | { readonly kind: "result"; readonly result: ResultType<void, HeartbeatServiceStopError> }
    | { readonly kind: "panic"; readonly panic: import("better-result").Panic }
  > => {
    if (stopped) return { kind: "result", result: Result.ok(undefined) };
    stopped = true;

    const [lifecycleStop] = await Promise.allSettled([stopHeartbeatLifecycleResult()]);
    activeExternalRequestIds.clear();
    outstandingHeartbeatRequestIds.clear();
    if (lifecycleStop.status === "rejected") {
      if (isPanic(lifecycleStop.reason)) return { kind: "panic", panic: lifecycleStop.reason };
    }
    if (lifecycleStop.status === "rejected") {
      return {
        kind: "result",
        result: Result.err(
          new HeartbeatServiceStopFailed({
            cause: opaqueErrorCause(
              lifecycleStop.reason,
              "Opaque heartbeat lifecycle stop failure",
            ),
            message: "Heartbeat lifecycle stop failed",
          }),
        ),
      };
    }
    const captured = lifecycleStop.value;
    if (captured.isErr()) return { kind: "result", result: Result.err(captured.error) };
    return { kind: "result", result: Result.ok(undefined) };
  };

  return Result.ok({
    prepare: async () => {
      if (stopped) return;
      await reloadCoreConfigIfNeeded();
      if (!stopped) syncDiscovery();
    },
    formatRun: (schedule, run, nowMs) =>
      formatHeartbeatWakeText({
        schedule,
        run,
        nowMs,
        lastActivityAt: lastExternalActivityAt,
        defaultOutputSession: cfg.surface.heartbeat.defaultOutputSession,
        isFirstWake: !params.hasFinishedWake() && runningWake() === null,
      }),
    mustWait,
    deliver,
    stopOutcome,
  });
}
