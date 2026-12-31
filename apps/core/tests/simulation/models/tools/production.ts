import path from "node:path";
import type { Logger } from "@stanley2058/simple-module-logger";
import type { CoreToolPluginManager } from "../../../../src/plugins";
import type { Production } from "../../production";
import { loadGuestShell, type GuestShell } from "../runner/guest-shell";
import type { RunnerModule } from "../runner/install";

/** The built-in tools of Core and the stores that they use. */
export type ToolProduction = {
  readonly plugins: typeof import("../../../../src/plugins");
  readonly artifacts: typeof import("@stanley2058/lilac-tool-results/core-artifact-store");
  readonly jobs: typeof import("@stanley2058/lilac-execution/jobs/job-service");
  readonly jobStore: typeof import("@stanley2058/lilac-execution/jobs/job-store");
  readonly jobEvents: typeof import("@stanley2058/lilac-execution/jobs/job-events");
  readonly temporaryFiles: typeof import("@stanley2058/lilac-utils/core-temporary-files");
  readonly toolServer: typeof import("../../../../src/tool-server/create-tool-server");
  readonly requestCache: typeof import("../../../../src/tool-server/request-message-cache");
  readonly controlAuthority: typeof import("../../../../src/tool-server/request-control-authority");
  readonly coreRuntime: typeof import("../../../../src/runtime/create-core-runtime");
  readonly attachments: typeof import("../../../../src/tools/attachment-output-lifecycle");
  readonly Result: Production["Result"];
  /** Read once by production, when it loads. */
  readonly env: { dataDir: string };
  readonly runner: RunnerModule;
  readonly guestShell: GuestShell;
};

export async function loadToolProduction({ root, Result }: Production): Promise<ToolProduction> {
  const core = path.join(root, "apps/core");
  const execution = path.join(root, "packages/execution");
  const dependency = (name: string, from = core) => import(Bun.resolveSync(name, from));
  return {
    plugins: await import(path.join(core, "src/plugins/index.ts")),
    toolServer: analysed(await import(path.join(core, "src/tool-server/create-tool-server.ts"))),
    requestCache: await import(path.join(core, "src/tool-server/request-message-cache.ts")),
    controlAuthority: await import(path.join(core, "src/tool-server/request-control-authority.ts")),
    coreRuntime: await import(path.join(core, "src/runtime/create-core-runtime.ts")),
    attachments: await import(path.join(core, "src/tools/attachment-output-lifecycle.ts")),
    Result,
    artifacts: await dependency("@stanley2058/lilac-tool-results/core-artifact-store"),
    jobs: await dependency("@stanley2058/lilac-execution/jobs/job-service"),
    jobStore: await dependency("@stanley2058/lilac-execution/jobs/job-store"),
    jobEvents: await dependency("@stanley2058/lilac-execution/jobs/job-events"),
    temporaryFiles: await dependency("@stanley2058/lilac-utils/core-temporary-files"),
    env: (await dependency("@stanley2058/lilac-utils")).env,
    runner: await dependency("@stanley2058/lilac-remote-runner", execution),
    guestShell: await loadGuestShell(execution),
  };
}

let isAnalysed = false;

/**
 * Elysia keeps its analysis of the handlers for the whole process and drops it by a timer. Filled here once, and
 * without that timer, it is the same for each Core of each case.
 */
function analysed(toolServer: ToolProduction["toolServer"]): ToolProduction["toolServer"] {
  if (isAnalysed) return toolServer;
  isAnalysed = true;
  const start = globalThis.setTimeout;
  const noTimer = () => ({ unref: () => undefined });
  globalThis.setTimeout = Object.assign(noTimer, start) as unknown as typeof setTimeout;
  try {
    const { app } = toolServer.createToolServer({
      pluginManager: {} as CoreToolPluginManager,
      logger: {} as Logger,
    });
    // Otherwise the first request of a route does this.
    for (const route of app.routes) route.compile();
  } finally {
    globalThis.setTimeout = start;
  }
  return toolServer;
}
