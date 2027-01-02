import { existsSync } from "node:fs";
import { cp, mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
// First, because discord.js keeps what it finds when it loads.
import { interceptRequests } from "./models/discord/host-modules";
import { STATE_ROOT } from "./campaign/state";
import { whileLogging } from "./engine/globals";
import { loadCorePipeline, type CorePipeline } from "./core-pipeline";
import { loadCoreProcess, type CoreProcessModules } from "./core-process";

/** The code under test. Another revision may keep the same modules elsewhere. */
export type Production = {
  readonly root: string;
  readonly eventBus: typeof import("@stanley2058/lilac-event-bus");
  readonly requestDelivery: typeof import("@stanley2058/lilac-request-delivery");
  /** Its bus accepts results of its own copy of this package only. */
  readonly Result: typeof import("better-result").Result;
};

/** For a process of its own. What production logs must not reach the terminal or the log server of the developer. */
export function silenceProduction(level = "fatal"): void {
  process.env.LOG_LEVEL = level;
  delete process.env.LILAC_LOG_OPENOBSERVE_BASE_URL;
}

const followedLoggers = new WeakSet<object>();

/** A logger looks at the clock for the lines that it writes, but not for those below its level. */
async function followLogger(root: string): Promise<void> {
  const file = Bun.resolveSync(
    "@stanley2058/simple-module-logger",
    path.join(root, "packages/utils"),
  );
  const { Logger }: typeof import("@stanley2058/simple-module-logger") = await import(file);
  if (followedLoggers.has(Logger)) return;
  followedLoggers.add(Logger);
  const { log } = Logger.prototype;
  Logger.prototype.log = function (this: InstanceType<typeof Logger>, ...line) {
    whileLogging(() => log.apply(this, line));
  };
}

export const REPOSITORY = path.resolve(import.meta.dir, "../../../..");

const REQUEST_DELIVERY = [
  "packages/request-delivery/src/index.ts",
  "apps/core/src/surface/bridge/request-delivery/index.ts",
];

export async function loadProduction(root = REPOSITORY): Promise<Production> {
  const requestDelivery = REQUEST_DELIVERY.map((file) => path.join(root, file)).find(existsSync);
  if (!requestDelivery) throw new Error(`${root} has no request delivery module`);
  await followLogger(root);
  return {
    root,
    eventBus: await import(path.join(root, "packages/event-bus/index.ts")),
    requestDelivery: await import(requestDelivery),
    Result: (await import(Bun.resolveSync("better-result", path.join(root, "packages/event-bus"))))
      .Result,
  };
}

export type WorkflowProduction = {
  readonly store: typeof import("@stanley2058/lilac-workflow/durable-workflow-store");
  readonly engine: typeof import("@stanley2058/lilac-workflow/workflow-engine");
  readonly triggers: typeof import("@stanley2058/lilac-workflow/workflow-trigger-scheduler");
  readonly waits: typeof import("@stanley2058/lilac-workflow/workflow-wait-resolver");
  readonly cancel: typeof import("@stanley2058/lilac-workflow/workflow-run-cancel");
  readonly definition: typeof import("@stanley2058/lilac-workflow/workflow-definition");
  readonly domain: typeof import("@stanley2058/lilac-workflow/workflow-domain");
  /** What the engine starts to run a workflow. */
  readonly sandboxChild: string;
};

export async function loadWorkflowProduction({ root }: Production): Promise<WorkflowProduction> {
  const directory = ["packages/workflow/src", "apps/core/src/workflow"]
    .map((candidate) => path.join(root, candidate))
    .find((candidate) => existsSync(path.join(candidate, "workflow-engine.ts")));
  if (!directory) throw new Error(`${root} has no workflow engine`);
  return {
    store: await import(path.join(directory, "durable-workflow-store.ts")),
    engine: await import(path.join(directory, "workflow-engine.ts")),
    triggers: await import(path.join(directory, "workflow-trigger-scheduler.ts")),
    waits: await import(path.join(directory, "workflow-wait-resolver.ts")),
    cancel: await import(path.join(directory, "workflow-run-cancel.ts")),
    definition: await import(path.join(directory, "workflow-definition.ts")),
    domain: await import(path.join(directory, "workflow-domain.ts")),
    sandboxChild: path.join(directory, "workflow-sandbox-child.js"),
  };
}

export type WorkflowToolProduction = {
  /** How users and agents reach the workflows of Core. */
  readonly tool: typeof import("../../src/tool-server/tools/programmatic-workflow");
  readonly artifacts: typeof import("@stanley2058/lilac-workflow/workflow-artifact-store");
};

export async function loadWorkflowTool({ root }: Production): Promise<WorkflowToolProduction> {
  const core = path.join(root, "apps/core");
  return {
    tool: await import(path.join(core, "src/tool-server/tools/programmatic-workflow.ts")),
    artifacts: await import(
      Bun.resolveSync("@stanley2058/lilac-workflow/workflow-artifact-store", core)
    ),
  };
}

export type CoreProduction = {
  readonly order: CorePipeline;
  readonly process: CoreProcessModules;
  readonly delivery: typeof import("@stanley2058/lilac-request-delivery");
  readonly journal: typeof import("@stanley2058/lilac-request-delivery/agent-run-journal");
  readonly transcripts: typeof import("@stanley2058/lilac-transcript/transcript-store");
  readonly resources: typeof import("@stanley2058/lilac-transcript/resource");
  readonly resourceOrigin: typeof import("@stanley2058/lilac-surface-discord/discord-resource-origin");
  readonly liveParents: typeof import("@stanley2058/lilac-workflow/workflow-live-parent-bridge");
  readonly surfaces: typeof import("@stanley2058/lilac-surface-contracts/runtime-descriptor");
  readonly guard: typeof import("@stanley2058/lilac-surface-contracts/produced-ref-guard");
  readonly answers: typeof import("@stanley2058/lilac-surface-contracts/answer-messages");
  readonly discord: typeof import("@stanley2058/lilac-surface-discord/discord-runtime-descriptor");
  readonly adapter: typeof import("@stanley2058/lilac-surface-discord/discord-adapter");
  readonly indexer: typeof import("@stanley2058/lilac-surface-discord/discord-search-indexer");
  readonly searchStore: typeof import("@stanley2058/lilac-discord-store/discord-search-store");
  readonly router: typeof import("@stanley2058/lilac-surface-discord/discord-request-router");
  readonly publish: typeof import("@stanley2058/lilac-surface-discord/discord-request-router/publish");
  readonly eventDeadLetters: typeof import("@stanley2058/lilac-surface-discord/discord-request-router/dead-letters");
  readonly subagentView: typeof import("@stanley2058/lilac-surface-native/subagents");
  readonly suppression: typeof import("@stanley2058/lilac-workflow/workflow-router-suppression");
  readonly agent: typeof import("@stanley2058/lilac-agent");
  readonly config: typeof import("@stanley2058/lilac-utils");
  readonly runner: typeof import("../../src/surface/bridge/bus-agent-runner");
  readonly ingress: typeof import("../../src/surface/bridge/publish-to-bus");
  readonly relay: typeof import("../../src/surface/bridge/subscribe-from-bus");
  readonly attachment: typeof import("../../src/tool-server/tools/attachment");
  readonly toolPaths: typeof import("@stanley2058/lilac-fs/attachment-utils");
  readonly startup: typeof import("../../src/runtime/agent-run-startup");
  readonly bus: typeof import("../../src/runtime/core-event-bus");
  readonly cleanup: typeof import("../../src/runtime/core-runtime-cleanup");
};

export async function loadCoreProduction({ root }: Production): Promise<CoreProduction> {
  const core = path.join(root, "apps/core");
  const startup = path.join(core, "src/runtime/agent-run-startup.ts");
  if (!existsSync(startup)) throw new Error(`${root} does not share the recovery of agent runs`);
  const dependency = (name: string) => import(Bun.resolveSync(name, core));
  interceptRequests(await dependency("discord.js"));
  return {
    order: await loadCorePipeline(root),
    process: await loadCoreProcess(core),
    delivery: await dependency("@stanley2058/lilac-request-delivery"),
    journal: await dependency("@stanley2058/lilac-request-delivery/agent-run-journal"),
    transcripts: await dependency("@stanley2058/lilac-transcript/transcript-store"),
    resources: await dependency("@stanley2058/lilac-transcript/resource"),
    resourceOrigin: await dependency("@stanley2058/lilac-surface-discord/discord-resource-origin"),
    liveParents: await dependency("@stanley2058/lilac-workflow/workflow-live-parent-bridge"),
    surfaces: await dependency("@stanley2058/lilac-surface-contracts/runtime-descriptor"),
    guard: await dependency("@stanley2058/lilac-surface-contracts/produced-ref-guard"),
    answers: await dependency("@stanley2058/lilac-surface-contracts/answer-messages"),
    discord: await dependency("@stanley2058/lilac-surface-discord/discord-runtime-descriptor"),
    adapter: await dependency("@stanley2058/lilac-surface-discord/discord-adapter"),
    indexer: await dependency("@stanley2058/lilac-surface-discord/discord-search-indexer"),
    searchStore: await dependency("@stanley2058/lilac-discord-store/discord-search-store"),
    router: await dependency("@stanley2058/lilac-surface-discord/discord-request-router"),
    publish: await dependency("@stanley2058/lilac-surface-discord/discord-request-router/publish"),
    eventDeadLetters: await dependency(
      "@stanley2058/lilac-surface-discord/discord-request-router/dead-letters",
    ),
    subagentView: await dependency("@stanley2058/lilac-surface-native/subagents"),
    suppression: await dependency("@stanley2058/lilac-workflow/workflow-router-suppression"),
    agent: await dependency("@stanley2058/lilac-agent"),
    config: await dependency("@stanley2058/lilac-utils"),
    runner: await import(path.join(core, "src/surface/bridge/bus-agent-runner.ts")),
    ingress: await import(path.join(core, "src/surface/bridge/publish-to-bus.ts")),
    relay: await import(path.join(core, "src/surface/bridge/subscribe-from-bus.ts")),
    attachment: await import(path.join(core, "src/tool-server/tools/attachment.ts")),
    toolPaths: await dependency("@stanley2058/lilac-fs/attachment-utils"),
    startup: await import(startup),
    bus: await import(path.join(core, "src/runtime/core-event-bus.ts")),
    cleanup: await import(path.join(core, "src/runtime/core-runtime-cleanup.ts")),
  };
}

/** Names the build in reports. A checkout from `git archive` has its revision as its directory name. */
export async function revisionOf(root: string): Promise<string> {
  const name = path.basename(root);
  if (/^[0-9a-f]{40}$/u.test(name)) return name;
  const head = await Bun.$`git -C ${root} rev-parse HEAD`.text();
  const changes = await Bun.$`git -C ${root} status --porcelain -- apps packages`.text();
  return changes ? `${head.trim()}+changes` : head.trim();
}

const REVISIONS = path.join(STATE_ROOT, "revisions");
/** Built from Rust. The checkout has it whenever its tests have run. */
const WORKFLOW_PARSERS = [
  "packages/workflow/native/workflow-parser",
  "apps/core/native/workflow-parser",
];

/** Installs what a copy of the repository needs besides its own files. */
async function complete(directory: string): Promise<void> {
  await Bun.$`bun install --frozen-lockfile --ignore-scripts`.cwd(directory).quiet();
  const parser = WORKFLOW_PARSERS.find((candidate) => existsSync(path.join(directory, candidate)));
  if (!parser) return;
  const built = path.join(REPOSITORY, WORKFLOW_PARSERS[0]!, "dist");
  await cp(built, path.join(directory, parser, "dist"), { recursive: true });
}

/** Fills a directory with a commit and its dependencies. */
export async function copyCommit(commit: string, directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  await Bun.$`git -C ${REPOSITORY} archive ${commit} | tar -x -C ${directory}`.quiet();
  await complete(directory);
}

/** Fills a directory with this checkout as it is, without what git ignores, and its dependencies. */
export async function copyCheckout(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  const listed = await Bun.$`git ls-files -z --cached --others --exclude-standard`
    .cwd(REPOSITORY)
    .text();
  const files = listed
    .split("\0")
    .filter((file) => file && existsSync(path.join(REPOSITORY, file)));
  const list = new Response(files.join("\0"));
  await Bun.$`tar -c --null -T - < ${list} | tar -x -C ${directory}`.cwd(REPOSITORY).quiet();
  await complete(directory);
}

/** A copy of a commit with its dependencies, which later work in this checkout does not change. */
export async function snapshot(revision: string): Promise<string> {
  const commit = (
    await Bun.$`git -C ${REPOSITORY} rev-parse ${`${revision}^{commit}`}`.text()
  ).trim();
  const directory = path.join(REVISIONS, commit);
  if (existsSync(directory)) return directory;
  const partial = `${directory}.${process.pid}`;
  await rm(partial, { recursive: true, force: true });
  await copyCommit(commit, partial);
  await rename(partial, directory);
  return directory;
}
