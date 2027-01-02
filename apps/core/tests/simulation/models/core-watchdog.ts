import type {
  ToolServerHealthCheck,
  ToolServerHealthProviderResult,
} from "../../../src/tool-server/health-state";
import type { RequestPipelineParts } from "../../../src/runtime/request-pipeline-start";
import type { CoreExtension, ExtendCore } from "./core-extension";

/** The memory of this process belongs to the simulator, and its event loop to the host. */
const NO_LIMIT = Number.POSITIVE_INFINITY;
const LAG_SAMPLE_MS = 60_000;

/**
 * The health checks with which Core decides to end itself, in the place where production has them: the tool server.
 * They are the real ones: the state with its watchdog, the ping of Redis over a connection of its own, and the
 * report of the Discord adapter. Only the list of checks is a copy, of `getRuntimeHealthReport` in
 * create-core-runtime.ts. The checks of memory and of the event loop never fail here.
 *
 * As in core-event-bus.ts, a Core that cannot reach Redis does not start.
 */
export function createCoreWatchdog(
  context: Parameters<ExtendCore>[0],
  onUnhealthy: (checks: string) => void,
  /** The tool server that the case has besides, without its health. */
  server?: RequestPipelineParts["toolServer"],
): CoreExtension {
  const { generation, production, pipeline, redis, adapter, logger, fatal } = context;
  const { isFullyStarted, isRouterHealthy } = context;
  if (!adapter) return generation.unsupported("the watchdog of a Core without Discord");
  const { health, redisPing, discordHealth } = production.process;
  const ping = redisPing.createRedisHealthPing(redis);
  const discord = discordHealth.createDiscordRuntimeHealthPort(adapter);

  const redisCheck = async (): Promise<ToolServerHealthCheck> => {
    const [pinged] = await Promise.allSettled([ping.ping()]);
    return { name: "redis.ping", ok: pinged.status === "fulfilled", impact: "live" };
  };
  const report = async (): Promise<ToolServerHealthProviderResult> => {
    const contribution = await discord.getContribution({
      now: Date.now(),
      runtimeFullyStarted: isFullyStarted(),
      includeMemoryDiagnostics: false,
    });
    return {
      checks: [
        { name: "runtime.started", ok: isFullyStarted(), impact: "ready" },
        { name: "runtime.router-subscriptions", ok: isRouterHealthy(), impact: "live" },
        ...(pipeline.surfaces ? contribution.checks : []),
        await redisCheck(),
      ],
    };
  };
  const state = health.createToolServerHealthState({
    logger,
    externalHealthProvider: report,
    runtimeDiagnosticSampler: () => ({}) as never,
    warnRssBytes: NO_LIMIT,
    maxMainIsolateBytes: NO_LIMIT,
    eventLoopLagFailMs: NO_LIMIT,
    eventLoopSampleIntervalMs: LAG_SAMPLE_MS,
    onUnhealthy({ checks }) {
      const failed = checks.filter(({ ok, impact }) => !ok && impact === "live");
      const names = failed.map(({ name }) => name).join(", ");
      generation.note(`watchdog detected ${names}`);
      onUnhealthy(names);
    },
    reportFatalDefect: fatal,
  });

  return {
    async prepare() {
      await redis.ping();
    },
    parts: {
      toolServer: {
        port: 0,
        create(surfaces) {
          const tools = server?.create(surfaces);
          return {
            async init() {
              await tools?.init();
              state.markInitialized(true);
            },
            async start(port) {
              await tools?.start(port);
              state.startMonitoring();
              state.markListening(true);
            },
            async stop() {
              state.markListening(false);
              state.markInitialized(false);
              state.stopMonitoring();
              await tools?.stop();
            },
            reload: async () => {},
            recordUnhandledRejection: (reason) => state.recordUnhandledRejection(reason),
          };
        },
      },
    },
    releases: { "redisHealthPing.close": async () => ping.close() },
  };
}
