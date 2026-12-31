import path from "node:path";

/** The modules of Core that decide when its process ends, and the services that run beside its requests. */
export type CoreProcessModules = {
  readonly handlers: typeof import("../../src/runtime/process-handlers");
  readonly health: typeof import("../../src/tool-server/health-state");
  readonly redisPing: typeof import("../../src/runtime/redis-health-ping");
  readonly discordHealth: typeof import("@stanley2058/lilac-surface-discord/discord-runtime-health");
  readonly heartbeat: typeof import("../../src/heartbeat/heartbeat-service");
};

export async function loadCoreProcess(core: string): Promise<CoreProcessModules> {
  const module = (name: string) => import(path.join(core, "src", `${name}.ts`));
  return {
    handlers: await module("runtime/process-handlers"),
    health: await module("tool-server/health-state"),
    redisPing: await module("runtime/redis-health-ping"),
    discordHealth: await import(
      Bun.resolveSync("@stanley2058/lilac-surface-discord/discord-runtime-health", core)
    ),
    heartbeat: await module("heartbeat/heartbeat-service"),
  };
}
