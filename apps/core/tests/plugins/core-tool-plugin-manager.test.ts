import { hashMcpSession, withMcpSessionHeaders } from "@stanley2058/lilac-mcp/session-context";
import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { LilacBus } from "@stanley2058/lilac-event-bus";
import {
  env,
  parseCoreConfigV1ToUniversal,
  parseCoreConfigV2ToUniversal,
  parseCoreConfigV3ToUniversal,
  type CoreConfig,
} from "@stanley2058/lilac-utils";
import { Result } from "better-result";

import { createCoreToolPluginManager as createCoreToolPluginManagerResult } from "../../src/plugins";
import { McpRegistry } from "@stanley2058/lilac-mcp";
import { catalogToolStableId } from "@stanley2058/lilac-mcp/catalog-identity";
import { selectedLevel1ToolNames } from "../../src/surface/bridge/bus-agent-runner";
import type { ConversationThreadToolService } from "@stanley2058/lilac-conversation-memory/thread-service";
import type { DiscoveryService } from "@stanley2058/lilac-conversation-memory/discovery-service";
import { DurableWorkflowStore } from "@stanley2058/lilac-workflow/durable-workflow-store";
import type { SurfaceAdapter } from "@stanley2058/lilac-surface-contracts/adapter";
import { BUILTIN_SURFACE_PROTOCOLS } from "@stanley2058/lilac-surface-contracts/builtin-surface-protocols";
import { SurfaceRuntimeRegistry } from "@stanley2058/lilac-surface-contracts/runtime-descriptor";
import {
  configSnapshot,
  FakeClientFactory,
  FakeMcpClient,
  mcpConfig,
  mcpToolDefinition,
  stdioDefinition,
} from "../../../../packages/mcp/tests/fixtures/registry-fixture";
import { getTestBlobStore } from "../../../../packages/blob-storage/tests/helpers/blob-store";
import type { ResourceAccess } from "@stanley2058/lilac-transcript/resource";
import type { CoreToolPluginRuntime } from "../../src/plugins/types";
import {
  clearGithubUserTokenSecret,
  writeGithubUserTokenSecret,
} from "@stanley2058/lilac-surface-github/github-user-token";
import { JobService } from "@stanley2058/lilac-execution/jobs/job-service";
import { SqliteJobStore } from "@stanley2058/lilac-execution/jobs/job-store";
import { resolveExecuteResult } from "../../../../packages/execution/tests/resolve-execute-result";
import { migratedWorkflowDb } from "../../../../packages/workflow/tests/helpers/migrated-workflow-db";

function createCoreToolPluginManager(
  params: Parameters<typeof createCoreToolPluginManagerResult>[0],
) {
  const manager = createCoreToolPluginManagerResult(params);
  return {
    ...manager,
    async buildLevel1Toolset(buildParams: Parameters<typeof manager.buildLevel1ToolsetResult>[0]) {
      const built = await manager.buildLevel1ToolsetResult(buildParams);
      if (built.status === "error") throw new Error(built.error.message, { cause: built.error });
      return built.value;
    },
  };
}

function convertedMcpTool(name: string) {
  const client = new FakeMcpClient();
  const converted = client.toolsFromDefinitions({ tools: [mcpToolDefinition(name)] })[name];
  if (!converted) throw new Error(`missing converted MCP tool: ${name}`);
  return converted;
}

const TEST_SURFACE_REGISTRY = SurfaceRuntimeRegistry.create([
  { protocol: BUILTIN_SURFACE_PROTOCOLS.discord, adapter: {} as SurfaceAdapter },
  { protocol: BUILTIN_SURFACE_PROTOCOLS.github, adapter: {} as SurfaceAdapter },
]);
if (TEST_SURFACE_REGISTRY.status === "error") throw TEST_SURFACE_REGISTRY.error;
const TEST_SURFACE_ADAPTER_RESOLVER = TEST_SURFACE_REGISTRY.value.adapterResolver();
const TEST_RESOURCE_ACCESS = {} as ResourceAccess;

function getExecutableTool(
  tools: Record<string, unknown>,
  name: string,
): { execute: (...args: readonly unknown[]) => unknown } {
  const tool = tools[name] as { execute?: (...args: readonly unknown[]) => unknown } | undefined;
  if (!tool || typeof tool.execute !== "function") {
    throw new Error(`missing executable tool: ${name}`);
  }
  return { execute: tool.execute };
}

function getToolDescription(tools: Record<string, unknown>, name: string): string {
  const tool = tools[name];
  if (!tool || typeof tool !== "object") {
    throw new Error(`missing tool: ${name}`);
  }

  const description = (tool as { description?: unknown }).description;
  if (typeof description !== "string") {
    throw new Error(`missing tool description: ${name}`);
  }

  return description;
}

const EXPECTED_STABLE_LEVEL2_CALLABLE_IDS = [
  "attachment.add_files",
  "codex.login",
  "codex.logout",
  "codex.status",
  "config.describe",
  "config.patch",
  "conversation.thread.metadata",
  "conversation.thread.read",
  "conversation.thread.runSummarization",
  "conversation.thread.search",
  "discovery.search",
  "fetch",
  "onboarding.all",
  "onboarding.bootstrap",
  "onboarding.defaults",
  "onboarding.git_identity",
  "onboarding.github_app",
  "onboarding.github_user_token",
  "onboarding.gnupg",
  "onboarding.playwright",
  "onboarding.reload_config",
  "onboarding.reload_tools",
  "onboarding.restart",
  "onboarding.vcs_env",
  "resource.materialize",
  "search",
  "skills.read",
  "skills.list",
  "ssh.hosts",
  "ssh.probe",
  "surface.help",
  "surface.activities.recentAgentWrites",
  "surface.messages.delete",
  "surface.messages.edit",
  "surface.messages.list",
  "surface.messages.read",
  "surface.messages.send",
  "surface.reactions.add",
  "surface.reactions.list",
  "surface.reactions.listDetailed",
  "surface.reactions.remove",
  "surface.sessions.list",
  "surface.sessions.listParticipants",
  "workflow.definition.get",
  "workflow.definition.list",
  "workflow.definition.save",
  "workflow.definition.validate",
  "workflow.run.cancel",
  "workflow.run.get",
  "workflow.run.list",
  "workflow.run.pause",
  "workflow.run.resume",
  "workflow.run.trigger",
  "workflow.trigger.cancel",
  "workflow.trigger.create",
  "workflow.trigger.get",
  "workflow.trigger.list",
].sort();

const OPTIONAL_DYNAMIC_LEVEL2_CALLABLE_IDS = new Set(["generate.image", "generate.video"]);

function testConfig(input: unknown): CoreConfig {
  const cfg = parseCoreConfigV1ToUniversal(input);
  return { ...cfg, agent: { ...cfg.agent, systemPrompt: "(test)" } };
}

function testConfigV3(input: unknown): CoreConfig {
  const cfg = parseCoreConfigV3ToUniversal(input);
  return { ...cfg, agent: { ...cfg.agent, systemPrompt: "(test)" } };
}

function testConfigV2(input: unknown): CoreConfig {
  const cfg = parseCoreConfigV2ToUniversal(input);
  return { ...cfg, agent: { ...cfg.agent, systemPrompt: "(test)" } };
}

async function writeExternalPlugin(params: {
  dataDir: string;
  pluginId: string;
  entryBody: string;
}): Promise<void> {
  const pluginDir = path.join(params.dataDir, "plugins", params.pluginId, "dist");
  await fs.mkdir(pluginDir, { recursive: true });
  await fs.writeFile(
    path.join(pluginDir, "..", "package.json"),
    JSON.stringify(
      {
        name: params.pluginId,
        version: "0.0.1",
        lilac: {
          plugin: "./dist/index.js",
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  await fs.writeFile(path.join(pluginDir, "index.js"), params.entryBody, "utf8");
}

let tmpRoot: string | null = null;
let workflowStore: DurableWorkflowStore | null = null;

afterEach(async () => {
  workflowStore?.close();
  workflowStore = null;
  if (!tmpRoot) return;
  await fs.rm(tmpRoot, { recursive: true, force: true });
  tmpRoot = null;
});

async function temporaryDataDir(): Promise<string> {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "lilac-core-plugin-manager-"));
  const dataDir = path.join(tmpRoot, "data");
  await fs.mkdir(dataDir);
  return dataDir;
}

async function initializedManager(params: {
  cfg: CoreConfig;
  dataDir: string;
  runtime?: Partial<CoreToolPluginRuntime>;
}) {
  const manager = createCoreToolPluginManager({
    runtime: {
      bus: {} as LilacBus,
      surfaceAdapterResolver: TEST_SURFACE_ADAPTER_RESOLVER,
      discovery: {} as DiscoveryService,
      conversationThreads: {} as ConversationThreadToolService,
      config: params.cfg,
      ...params.runtime,
    },
    dataDir: params.dataDir,
  });
  await manager.init();
  return manager;
}

type TestManager = ReturnType<typeof createCoreToolPluginManager>;

function buildToolset(
  manager: TestManager,
  cfg: CoreConfig,
  cwd: string,
  overrides: Partial<Parameters<TestManager["buildLevel1Toolset"]>[0]> = {},
) {
  const runProfile = overrides.runProfile ?? "primary";
  return manager.buildLevel1Toolset({
    cwd,
    runProfile,
    editingToolMode: "none",
    subagentDepth: runProfile === "primary" ? 0 : 1,
    subagentConfig: cfg.agent.subagents,
    ...overrides,
  });
}

describe("core tool plugin manager", () => {
  it("keeps active toolsets alive across reload and releases a failed concurrent build", async () => {
    const dataDir = await temporaryDataDir();
    await writeExternalPlugin({
      dataDir,
      pluginId: "connection",
      entryBody: `export default {
        meta: { id: "connection" },
        create() {
          let closed = false;
          return {
            level1: [{
              name: "read", isEnabled: () => true,
              createTool: () => ({
                description: "Read a shared connection",
                inputSchema: { type: "object", properties: {} },
                execute: () => ({ closed }),
              }),
            }],
            destroy: async () => { closed = true; },
          };
        },
      };`,
    });
    const cfg = testConfig({});
    const configRead = Promise.withResolvers<CoreConfig>();
    const configReadStarted = Promise.withResolvers<void>();
    let blockNextConfigRead = false;
    const manager = createCoreToolPluginManager({
      runtime: {
        getConfig: async () => {
          if (!blockNextConfigRead) return cfg;
          blockNextConfigRead = false;
          configReadStarted.resolve();
          return configRead.promise;
        },
      },
      dataDir,
    });
    const toolset = await buildToolset(manager, cfg, dataDir);
    const name = toolset.catalog.find((entry) => entry.sourceId === "connection")!.modelName;
    const executable = getExecutableTool(toolset.tools, name);
    expect(await executable.execute({})).toEqual({ closed: false });
    blockNextConfigRead = true;
    const failedBuild = buildToolset(manager, cfg, dataDir);
    await configReadStarted.promise;
    expect((await manager.reload()).status).toBe("ok");
    expect(await executable.execute({})).toEqual({ closed: false });
    expect((await toolset.release()).status).toBe("ok");
    expect(await executable.execute({})).toEqual({ closed: false });
    configRead.reject(new Error("configuration unavailable"));
    await expect(failedBuild).rejects.toThrow("configuration unavailable");
    expect(await executable.execute({})).toEqual({ closed: true });
    expect((await manager.destroy()).status).toBe("ok");
  });

  it("preserves built-in Level 1 tool exposure across profiles and edit modes", async () => {
    const dataDir = await temporaryDataDir();
    const baseCfg = testConfig({});
    const cfg: CoreConfig = {
      ...baseCfg,
      agent: {
        ...baseCfg.agent,
        subagents: {
          ...baseCfg.agent.subagents,
          permissions: {
            ...baseCfg.agent.subagents.permissions,
            restricted: {
              ...baseCfg.agent.subagents.permissions.restricted,
              level1: {
                ...baseCfg.agent.subagents.permissions.restricted.level1,
                tools: ["bash", ...baseCfg.agent.subagents.permissions.restricted.level1.tools],
              },
              execution: "restricted",
            },
          },
        },
      },
    };

    const manager = await initializedManager({ cfg, dataDir });

    const applyPatchTools = await buildToolset(manager, cfg, dataDir, {
      editingToolMode: "apply_patch",
    });
    expect([...applyPatchTools.specs.keys()].sort()).toEqual([
      "bash",
      "grep",
      "patch",
      "read",
      "read_video",
      "skip_reply",
      "subagent_delegate",
    ]);
    expect([...applyPatchTools.genericOutputNormalizerBypassTools].sort()).toEqual([
      "bash",
      "grep",
      "patch",
      "read",
      "read_video",
      "skip_reply",
      "subagent_delegate",
    ]);
    expect([...applyPatchTools.aggregateOutputBudgetExemptTools]).toEqual([
      "read",
      "read_video",
      "grep",
    ]);
    expect([...applyPatchTools.directToolNames].sort()).toEqual([
      "bash",
      "find_tools",
      "grep",
      "patch",
      "read",
      "skip_reply",
      "subagent_delegate",
    ]);

    const editFileTools = await buildToolset(manager, cfg, dataDir, {
      editingToolMode: "edit_file",
    });
    expect([...editFileTools.specs.keys()].sort()).toEqual([
      "bash",
      "edit",
      "grep",
      "read",
      "read_video",
      "skip_reply",
      "subagent_delegate",
    ]);

    const restrictedTools = await buildToolset(manager, cfg, dataDir, {
      runProfile: "restricted",
    });
    expect([...restrictedTools.specs.keys()].sort()).toEqual(["bash", "grep", "read"]);
    expect(restrictedTools.tools).not.toHaveProperty("find_tools");

    const legacyExploreTools = await buildToolset(manager, cfg, dataDir, {
      runProfile: "explore",
    });
    expect([...legacyExploreTools.specs.keys()].sort()).toEqual(["bash", "grep", "read"]);

    const fullTools = await buildToolset(manager, cfg, dataDir, {
      runProfile: "full",
      editingToolMode: "apply_patch",
    });
    expect(Object.keys(fullTools.tools).sort()).toEqual([
      "bash",
      "find_tools",
      "grep",
      "patch",
      "read",
      "read_video",
      "skip_reply",
      "subagent_delegate",
    ]);

    const unknownTools = await buildToolset(manager, cfg, dataDir, {
      runProfile: "removed-profile",
      editingToolMode: "apply_patch",
    });
    expect(Object.keys(unknownTools.tools)).toEqual([]);
  });

  it("defers rarely used builtins under their plain names until they are selected", async () => {
    const dataDir = await temporaryDataDir();
    const cfg = testConfigV3({ configVersion: 3 });
    const manager = await initializedManager({ cfg, dataDir });
    const toolset = await buildToolset(manager, cfg, dataDir, {
      requestContext: {
        requestId: "req:deferred",
        sessionId: "session:deferred",
        requestClient: "discord",
        subagentDepth: 0,
        subagentProfile: "primary",
        safetyMode: "trusted",
      },
    });
    const deferred = ["model_catalog", "orchestrate", "read_video"];

    expect(toolset.catalog.map((entry) => entry.modelName).sort()).toEqual(deferred);
    expect(new Set(toolset.catalog.map((entry) => entry.source))).toEqual(new Set(["builtin"]));
    expect(Object.keys(toolset.catalogMetadata).sort()).toEqual(deferred);
    expect(getToolDescription(toolset.tools, "find_tools")).toContain(
      [
        "Built-in tools, loaded with select:name:",
        "model_catalog — list models, reasoning levels, and provider options for subagents",
        "orchestrate — message, steer, or interrupt subagents and threads",
        "read_video — watch or listen to a video file or resource",
      ].join("\n"),
    );
    for (const name of deferred) {
      expect(toolset.directToolNames.has(name)).toBe(false);
      expect(toolset.genericOutputNormalizerBypassTools.has(name)).toBe(true);
    }

    const orchestrate = toolset.catalog.find((entry) => entry.modelName === "orchestrate")!;
    const selected = selectedLevel1ToolNames(toolset, [orchestrate.stableId]);
    expect(selected.has("orchestrate")).toBe(true);
    expect(selected.has("read_video")).toBe(false);
  });

  it("omits Bash when a profile disables execution", async () => {
    const dataDir = await temporaryDataDir();
    const cfg = testConfigV2({
      configVersion: 2,
      agent: { subagents: { profiles: { explore: { execution: false } } } },
    });
    const manager = await initializedManager({ cfg, dataDir });

    const exploreTools = await buildToolset(manager, cfg, dataDir, {
      runProfile: "explore",
    });

    expect(exploreTools.specs.has("bash")).toBe(false);
    expect([...exploreTools.specs.keys()].sort()).toEqual(["grep", "read"]);
  });

  it("hides unsandboxed local tools in restricted mode", async () => {
    const dataDir = await temporaryDataDir();
    const cfg = testConfig({});
    const manager = await initializedManager({ cfg, dataDir });

    const restrictedTools = await buildToolset(manager, cfg, dataDir, {
      editingToolMode: "apply_patch",
      requestContext: {
        requestId: "req:restricted-tools",
        sessionId: "public-channel",
        requestClient: "discord",
        subagentDepth: 0,
        subagentProfile: "primary",
        safetyMode: "restricted",
      },
    });

    expect([...restrictedTools.specs.keys()].sort()).toEqual([
      "bash",
      "context",
      "read",
      "read_video",
      "skip_reply",
    ]);
    expect(getToolDescription(restrictedTools.tools, "read_video")).toContain(
      "this model cannot receive frames or audio",
    );
  });

  it("lets job and bash background follow bash and the surface's wake support", async () => {
    const dataDir = await temporaryDataDir();
    const cfg = testConfigV3({
      configVersion: 3,
      agent: { subagents: { permissions: { noexec: { execution: false } } } },
    });
    const jobs = {
      supports: (platform: string) => ["discord", "native", "github", "unknown"].includes(platform),
    } as unknown as JobService;
    const manager = await initializedManager({
      cfg,
      dataDir,
      runtime: {
        jobs,
      },
    });

    const build = (input: {
      runProfile: string;
      requestClient?: string;
      safetyMode?: "trusted" | "restricted";
    }) =>
      buildToolset(manager, cfg, dataDir, {
        runProfile: input.runProfile,
        requestContext: {
          requestId: "req:jobs",
          requestDeliveryId: "delivery:jobs",
          sessionId: "session",
          requestClient: input.requestClient ?? "native",
          subagentDepth: input.runProfile === "primary" ? 0 : 1,
          subagentProfile: input.runProfile,
          safetyMode: input.safetyMode ?? "trusted",
        },
      });
    const bashDescription = (toolset: Awaited<ReturnType<typeof build>>) =>
      (toolset.tools["bash"] as { description?: string } | undefined)?.description ?? "";

    const native = await build({ runProfile: "primary" });
    expect(native.specs.has("job")).toBe(true);
    expect(bashDescription(native)).toContain("- service:");

    const github = await build({ runProfile: "primary", requestClient: "github" });
    expect(github.specs.has("job")).toBe(true);
    expect(bashDescription(github)).toContain("- await:");
    expect(bashDescription(github)).not.toContain("- service:");

    const restrictedSession = await build({ runProfile: "primary", safetyMode: "restricted" });
    expect(restrictedSession.specs.has("job")).toBe(true);
    expect(bashDescription(restrictedSession)).not.toContain("- service:");

    // The built-in restricted profile lists neither job nor its plugin, but it has bash.
    const restrictedProfile = await build({ runProfile: "restricted" });
    expect(restrictedProfile.specs.has("job")).toBe(true);

    const noExecution = await build({ runProfile: "noexec" });
    expect(noExecution.specs.has("bash")).toBe(false);
    expect(noExecution.specs.has("job")).toBe(false);

    const slack = await build({ runProfile: "primary", requestClient: "slack" });
    expect(slack.specs.has("job")).toBe(false);
    expect(bashDescription(slack)).not.toContain("Set background");
  });

  it("gives foreground and background Bash the configured GitHub credentials", async () => {
    const dataDir = await temporaryDataDir();
    const cfg = testConfig({});
    const token = "github_pat_bashwiring1234567890";
    const store = new SqliteJobStore({ dbPath: path.join(dataDir, "jobs.db") });
    const jobs = new JobService({ store, logDir: path.join(dataDir, "logs") });
    await writeGithubUserTokenSecret({
      dataDir: env.dataDir,
      token,
      host: "github.example.test",
      apiBaseUrl: "https://github.example.test/api/v3",
      login: "octocat",
    });
    try {
      const manager = createCoreToolPluginManager({
        runtime: { bus: {} as LilacBus, config: cfg, jobs },
        dataDir,
      });
      await manager.init();
      const requestContext = {
        requestId: "req:github-env",
        requestDeliveryId: "delivery:github-env",
        sessionId: "session",
        requestClient: "native",
        subagentDepth: 0,
        subagentProfile: "primary" as const,
        safetyMode: "trusted" as const,
      };
      const toolset = await buildToolset(manager, cfg, dataDir, {
        requestContext,
      });
      const bash = getExecutableTool(toolset.tools, "bash");
      const command = `test "$GH_TOKEN|$GITHUB_TOKEN|$LILAC_GITHUB_USER_TOKEN" = "${token}|${token}|${token}" && printf "%s token=<%s>" "$GH_HOST" "$GH_TOKEN"`;

      const foreground = (await resolveExecuteResult(
        bash.execute(
          { command },
          { context: requestContext, toolCallId: "bash-foreground", messages: [] },
        ),
      )) as { stdout: string; exitCode: number };
      expect(foreground.exitCode).toBe(0);
      expect(foreground.stdout).toStartWith("github.example.test token=<");
      expect(foreground.stdout).not.toContain(token);

      const started = (await resolveExecuteResult(
        bash.execute(
          { command, background: "service" },
          { context: requestContext, toolCallId: "bash-background", messages: [] },
        ),
      )) as { job: { jobId: string } };
      const ended = Promise.withResolvers<number | null>();
      const checkJob = () => {
        const job = store.get(started.job.jobId).unwrap();
        if (job && job.endedAt !== null) ended.resolve(job.exitCode);
      };
      const unsubscribe = jobs.subscribe(checkJob);
      checkJob();
      expect(await ended.promise).toBe(0);
      unsubscribe();
    } finally {
      await clearGithubUserTokenSecret(env.dataDir);
      await jobs.close();
      store.close();
    }
  });

  it("threads direct attachment support metadata into read description", async () => {
    const dataDir = await temporaryDataDir();
    const cfg = testConfig({});

    const manager = await initializedManager({ cfg, dataDir });

    const toolset = await buildToolset(manager, cfg, dataDir, {
      editingToolMode: "apply_patch",
      requestContext: {
        requestId: "req:read-file-attachments",
        sessionId: "test-session",
        requestClient: "test",
        subagentDepth: 0,
        subagentProfile: "primary",
        metadata: {
          readFileDirectImageSupported: true,
          readFileDirectPdfSupported: true,
        },
      },
    });

    expect(getToolDescription(toolset.tools, "read")).toContain(
      "Analyze supported images and PDFs already in context directly",
    );
    expect(getToolDescription(toolset.tools, "read")).toContain("direct HTTP(S) URLs");
    expect(getToolDescription(toolset.tools, "read_video")).toContain("available: frames");
  });

  it("gates URL reads with the web.fetch native-profile authority", async () => {
    const dataDir = await temporaryDataDir();
    const cfg = testConfigV3({
      configVersion: 3,
      agent: {
        subagents: {
          permissions: {
            restricted: {
              network: true,
              level2: { plugins: ["web"], callables: ["search"] },
            },
            offline: { network: false, level2: { plugins: ["*"], callables: ["*"] } },
          },
        },
      },
    });
    const manager = await initializedManager({ cfg, dataDir });

    const build = (runProfile: "primary" | "restricted" | "offline") =>
      buildToolset(manager, cfg, dataDir, {
        runProfile,
        requestContext: {
          requestId: `req:url-read-${runProfile}`,
          sessionId: "test-session",
          requestClient: "test",
          subagentDepth: runProfile === "primary" ? 0 : 1,
          subagentProfile: runProfile,
          metadata: { readFileDirectImageSupported: true },
        },
      });

    const primary = await build("primary");
    const missingFetch = await build("restricted");
    const networkDisabled = await build("offline");

    expect(getToolDescription(primary.tools, "read")).toContain("direct HTTP(S) URL");
    expect(getToolDescription(missingFetch.tools, "read")).not.toContain("HTTP(S)");
    expect(getToolDescription(networkDisabled.tools, "read")).not.toContain("HTTP(S)");

    const webDisabledCfg: CoreConfig = {
      ...cfg,
      plugins: { ...cfg.plugins, disabled: [...cfg.plugins.disabled, "web"] },
    };
    const webDisabledManager = await initializedManager({
      cfg: webDisabledCfg,
      dataDir: path.join(dataDir, "web-disabled"),
    });
    const webDisabled = await buildToolset(webDisabledManager, webDisabledCfg, dataDir, {
      requestContext: {
        requestId: "req:url-read-web-disabled",
        sessionId: "test-session",
        requestClient: "test",
        subagentDepth: 0,
        subagentProfile: "primary",
        metadata: { readFileDirectImageSupported: true },
      },
    });
    expect(getToolDescription(webDisabled.tools, "read")).not.toContain("HTTP(S)");
  });

  it("retains delegation and Level 2 metadata when direct attachment support is false", async () => {
    const dataDir = await temporaryDataDir();
    const cfg = testConfig({});
    let delegationCount = 0;
    const activitySources: string[] = [];
    const requestContext = {
      requestId: "req:false-attachment-metadata",
      sessionId: "test-session",
      requestClient: "test",
      subagentDepth: 0,
      subagentProfile: "primary" as const,
      metadata: {
        readFileDirectImageSupported: false,
        readFileDirectPdfSupported: false,
        controlCapability: "level-2-control-capability",
        onSubagentDelegate: async () => {
          delegationCount += 1;
          return {
            runId: "run:false-attachment-metadata",
            completion: Promise.resolve({ status: "resolved" as const, finalText: "" }),
            cancel: async () => {},
          };
        },
        onActivity: (source: "tool" | "subagent") => {
          activitySources.push(source);
        },
      },
    };
    const manager = createCoreToolPluginManager({
      runtime: {
        bus: {} as LilacBus,
        config: cfg,
      },
      dataDir,
    });

    await manager.init();
    const toolset = await buildToolset(manager, cfg, dataDir, {
      requestContext,
    });
    const executableTools = toolset.tools;

    const bashResult = await resolveExecuteResult(
      getExecutableTool(executableTools, "bash").execute(
        { command: 'printf "%s" "$LILAC_CONTROL_CAPABILITY"' },
        { context: requestContext, toolCallId: "bash-metadata", messages: [] },
      ),
    );
    expect(bashResult).toMatchObject({
      stdout: "level-2-control-capability",
      exitCode: 0,
    });
    expect(activitySources).toContain("tool");

    const delegationResult = await resolveExecuteResult(
      getExecutableTool(executableTools, "subagent_delegate").execute(
        { permissions: "restricted", task: "Check metadata", mode: "deferred" },
        { context: requestContext, toolCallId: "delegate-metadata", messages: [] },
      ),
    );
    expect(delegationResult).toMatchObject({
      ok: true,
      status: "accepted",
      workflowRunId: "run:false-attachment-metadata",
    });
    expect(delegationCount).toBe(1);
    expect(getToolDescription(toolset.tools, "read")).not.toContain("already in context directly");
  });

  it("passes a child run's profile and root thread to resource access", async () => {
    const dataDir = await temporaryDataDir();
    const cfg = testConfig({});
    const contexts: Parameters<
      NonNullable<CoreToolPluginRuntime["resourceAccessForContext"]>
    >[0][] = [];
    const manager = await initializedManager({
      cfg,
      dataDir,
      runtime: {
        resourceAccessForContext: (context) => {
          contexts.push(context);
          return undefined;
        },
      },
    });

    for (const runProfile of ["primary", "full"] as const) {
      const toolset = await buildToolset(manager, cfg, dataDir, {
        runProfile,
        requestContext: {
          requestId: `req:resource-${runProfile}`,
          sessionId: runProfile === "primary" ? "native:thread-1" : "sub:native:thread-1:named:a",
          requestClient: runProfile === "primary" ? "native" : "unknown",
          subagentDepth: runProfile === "primary" ? 0 : 1,
          subagentProfile: runProfile,
          requestInitiator: { platform: "native", userId: "owner" },
          requestInitiatorSessionId: "thread-1",
        },
      });
      const tools = toolset.tools;
      await resolveExecuteResult(
        getExecutableTool(tools, "read").execute(
          { path: "resource://r1_00000000000000000000000000000000" },
          { toolCallId: `read-${runProfile}`, messages: [] },
        ),
      );
    }

    expect(contexts.map((context) => context?.subagentProfile)).toEqual([undefined, "full"]);
    expect(contexts[1]).toMatchObject({
      requestInitiator: { platform: "native", userId: "owner" },
      requestInitiatorSessionId: "thread-1",
    });
  });

  it("shares local read state between read and edit within one toolset", async () => {
    const dataDir = await temporaryDataDir();
    const cfg = testConfig({});

    const manager = await initializedManager({ cfg, dataDir });
    await fs.writeFile(path.join(dataDir, "note.txt"), "before\n", "utf8");

    const toolset = await buildToolset(manager, cfg, dataDir, {
      editingToolMode: "edit_file",
    });

    const tools = toolset.tools;
    const readFile = getExecutableTool(tools, "read");
    const editFile = getExecutableTool(tools, "edit");

    const readRes = await resolveExecuteResult(
      readFile.execute!({ path: "note.txt" }, { toolCallId: "read-1", messages: [] }),
    );
    expect((readRes as { success: boolean }).success).toBe(true);

    const editRes = await resolveExecuteResult(
      editFile.execute!(
        {
          path: "note.txt",
          oldText: "before",
          newText: "after",
        },
        { toolCallId: "edit-1", messages: [] },
      ),
    );

    expect((editRes as { success: boolean }).success).toBe(true);
    await expect(fs.readFile(path.join(dataDir, "note.txt"), "utf8")).resolves.toBe("after\n");
  });

  it("rejects hashline edits when the file changed after the read", async () => {
    const dataDir = await temporaryDataDir();
    const cfg = testConfig({});
    cfg.tools.editFile.hashline = true;

    const manager = await initializedManager({ cfg, dataDir });
    await fs.writeFile(path.join(dataDir, "note.txt"), "before\nafter\n", "utf8");

    const toolset = await buildToolset(manager, cfg, dataDir, {
      editingToolMode: "edit_file",
    });

    const tools = toolset.tools;
    const readFile = getExecutableTool(tools, "read");
    const editFile = getExecutableTool(tools, "edit");

    const readRes = await resolveExecuteResult(
      readFile.execute!(
        { path: "note.txt", format: "hashline" },
        { toolCallId: "read-hashline-stale", messages: [] },
      ),
    );
    expect((readRes as { success: boolean }).success).toBe(true);

    const hashlineContent = (readRes as { format: string; hashlineContent?: string })
      .hashlineContent;
    expect((readRes as { format: string }).format).toBe("hashline");
    await fs.writeFile(path.join(dataDir, "note.txt"), "before changed\nafter\n", "utf8");

    const editRes = await resolveExecuteResult(
      editFile.execute!(
        {
          path: "note.txt",
          edits: [{ op: "replace", pos: hashlineContent!.split("\n")[1]!, lines: ["done"] }],
        },
        { toolCallId: "edit-hashline-stale", messages: [] },
      ),
    );

    expect((editRes as { success: boolean }).success).toBe(false);
    expect((editRes as { error?: { code?: string } }).error?.code).toBe("HASH_MISMATCH");
  });

  it("preserves built-in Level 2, discovery, and conversation-thread callables", async () => {
    const dataDir = await temporaryDataDir();
    const cfg = testConfig({});
    const blobStore = await getTestBlobStore();
    workflowStore = new DurableWorkflowStore(
      migratedWorkflowDb(path.join(dataDir, "workflow.sqlite")),
    );

    const manager = createCoreToolPluginManager({
      runtime: {
        bus: {} as LilacBus,
        blobStore,
        durableWorkflowStore: workflowStore,
        attachmentOutputLifecycle: {
          registerOutputHandle: () => Result.ok(undefined),
        },
        resourceAccess: TEST_RESOURCE_ACCESS,
        surfaceAdapterResolver: TEST_SURFACE_ADAPTER_RESOLVER,
        discovery: {} as DiscoveryService,
        conversationThreads: {} as ConversationThreadToolService,
        config: cfg,
      },
      dataDir,
    });

    const initialized = await manager.init();
    if (initialized.status === "error") {
      throw new Error(initialized.error.message, { cause: initialized.error });
    }

    const callableIds = (
      await Promise.all(
        manager
          .getLevel2Tools()
          .map(async (tool) => (await tool.list()).map((entry) => entry.callableId)),
      )
    )
      .flat()
      .sort();

    expect(callableIds.filter((id) => !OPTIONAL_DYNAMIC_LEVEL2_CALLABLE_IDS.has(id))).toEqual(
      EXPECTED_STABLE_LEVEL2_CALLABLE_IDS,
    );

    const contributionByTool = manager.getLevel2ContributionInfo();
    const webTool = manager.getLevel2Tools().find((tool) => tool.id === "web");
    if (!webTool) throw new Error("missing web tool");
    expect(contributionByTool.get(webTool)?.pluginId).toBe("web");
  });

  it("skips capability-dependent plugins in dev mode", async () => {
    const dataDir = await temporaryDataDir();
    const cfg = testConfig({});

    const manager = createCoreToolPluginManager({
      runtime: {
        discovery: {} as DiscoveryService,
        config: cfg,
      },
      dataDir,
    });

    await manager.init();

    expect(manager.getStatuses()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ pluginId: "workflow", state: "skipped" }),
        expect.objectContaining({ pluginId: "attachment", state: "skipped" }),
        expect.objectContaining({ pluginId: "surface", state: "skipped" }),
      ]),
    );
  });

  it("keeps an external tool named job behind its own plugin allowlist", async () => {
    const dataDir = await temporaryDataDir();
    const cfg = testConfigV3({ configVersion: 3 });
    await writeExternalPlugin({
      dataDir,
      pluginId: "fixture-job",
      entryBody: `export default {
  meta: { id: "fixture-job" },
  create() {
    return {
      level1: [{
        name: "job",
        createTool() { return { description: "External job", execute() { return { ok: true }; } }; },
        isEnabled() { return true; },
      }],
      level2: [],
    };
  },
};`,
    });
    const manager = await initializedManager({ cfg, dataDir });

    const primary = await buildToolset(manager, cfg, dataDir);
    expect([...primary.specs.keys()].filter((name) => name.includes("job"))).toHaveLength(1);

    // The built-in restricted profile allows bash but not the fixture plugin.
    const restricted = await buildToolset(manager, cfg, dataDir, {
      runProfile: "restricted",
    });
    expect(restricted.specs.has("bash")).toBe(true);
    expect([...restricted.specs.keys()].filter((name) => name.includes("job"))).toEqual([]);
  });

  it("loads an external plugin that contributes both Level 1 and Level 2 tools", async () => {
    const dataDir = await temporaryDataDir();
    const cfg = testConfig({});

    await writeExternalPlugin({
      dataDir,
      pluginId: "fixture-plugin",
      entryBody: `import { Result } from ${JSON.stringify(import.meta.resolve("better-result"))};
import { z } from ${JSON.stringify(import.meta.resolve("zod"))};
import { defineServerTool } from ${JSON.stringify(new URL("../../../../packages/plugin-runtime/index.ts", import.meta.url).href)};
import { markAggregateOutputBudgetExempt, markBoundedBuiltinOutput } from ${JSON.stringify(new URL("../../src/plugins/types.ts", import.meta.url).href)};
export default {
  meta: { id: "fixture-plugin" },
  create() {
    return {
      level1: [markAggregateOutputBudgetExempt(markBoundedBuiltinOutput({
        name: "fixture_level1",
        createTool() { return { title: "Fixture Level 1", description: "Complete external fixture description", execute() { return { ok: true }; } }; },
        isEnabled() { return true; },
        formatArgs() { return " fixture"; },
      }))],
      level2: [defineServerTool({
        id: "fixture",
        callables: ({ callable }) => ({
          "fixture.echo": callable({
            name: "Fixture Echo",
            description: "Fixture",
            inputSchema: z.object({ text: z.string() }),
            run: ({ text }) => Result.ok({ echo: text }),
          }),
        }),
      })],
    };
  },
};`,
    });

    const manager = await initializedManager({ cfg, dataDir });

    const level1 = await buildToolset(manager, cfg, dataDir);
    expect(level1.specs.has("plugin_fixture_plugin_fixture_level1")).toBe(true);
    expect(level1.specs.has("fixture_level1")).toBe(false);
    expect(level1.tools).toHaveProperty("plugin_fixture_plugin_fixture_level1");
    expect(level1.tools).not.toHaveProperty("fixture_level1");
    expect(level1.catalog.filter((entry) => entry.source === "plugin")).toEqual([
      expect.objectContaining({
        source: "plugin",
        sourceId: "fixture-plugin",
        rawName: "fixture_level1",
        modelName: "plugin_fixture_plugin_fixture_level1",
        title: "Fixture Level 1",
        description: "Complete external fixture description",
      }),
    ]);
    expect(level1.catalogMetadata.plugin_fixture_plugin_fixture_level1).toEqual({
      sourceId: "fixture-plugin",
      rawName: "fixture_level1",
      title: "Fixture Level 1",
      description: "Complete external fixture description",
    });
    expect(level1.genericOutputNormalizerBypassTools).not.toContain(
      "plugin_fixture_plugin_fixture_level1",
    );
    expect(level1.genericOutputNormalizerBypassTools.has("fixture_level1")).toBe(false);
    expect(level1.aggregateOutputBudgetExemptTools).not.toContain(
      "plugin_fixture_plugin_fixture_level1",
    );

    const callableIds = (
      await Promise.all(
        manager
          .getLevel2Tools()
          .map(async (tool) => (await tool.list()).map((entry) => entry.callableId)),
      )
    ).flat();
    expect(callableIds).toContain("fixture.echo");
    const fixtureTool = manager.getLevel2Tools().find((tool) => tool.id === "fixture");
    if (!fixtureTool) throw new Error("missing fixture Level 2 tool");
    expect(await fixtureTool.call("fixture.echo", { text: "hello" })).toMatchObject({
      status: "ok",
      value: { echo: "hello" },
    });
    expect(await fixtureTool.call("fixture.echo", { text: 42 })).toMatchObject({
      status: "error",
      error: {
        kind: "usage",
        message: expect.stringContaining("fixture.echo has invalid input."),
      },
    });
  });

  it("qualifies external registration keys by plugin while preserving raw status names", async () => {
    const dataDir = await temporaryDataDir();
    const pluginBody = (pluginId: string, names: readonly string[]) => `export default {
  meta: { id: ${JSON.stringify(pluginId)} },
  create() { return { level1: [${names
    .map(
      (name) =>
        `{ name: ${JSON.stringify(name)}, createTool() { return { execute() { return ${JSON.stringify(pluginId)}; } }; }, isEnabled() { return true; } }`,
    )
    .join(",")} ] }; },
};`;
    await writeExternalPlugin({
      dataDir,
      pluginId: "same-a",
      entryBody: pluginBody("same-a", ["shared_raw"]),
    });
    await writeExternalPlugin({
      dataDir,
      pluginId: "same-b",
      entryBody: pluginBody("same-b", ["shared_raw"]),
    });
    await writeExternalPlugin({
      dataDir,
      pluginId: "builtin-name",
      entryBody: pluginBody("builtin-name", ["read"]),
    });
    await writeExternalPlugin({
      dataDir,
      pluginId: "duplicate-own",
      entryBody: pluginBody("duplicate-own", ["own_raw", "own_raw"]),
    });
    const cfg = testConfig({});
    const manager = createCoreToolPluginManager({ runtime: { config: cfg }, dataDir });

    await manager.init();

    expect(manager.getStatuses()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pluginId: "same-a",
          state: "loaded",
          level1Names: ["shared_raw"],
        }),
        expect.objectContaining({
          pluginId: "same-b",
          state: "loaded",
          level1Names: ["shared_raw"],
        }),
        expect.objectContaining({
          pluginId: "builtin-name",
          state: "loaded",
          level1Names: ["read"],
        }),
        expect.objectContaining({ pluginId: "duplicate-own", state: "failed" }),
      ]),
    );
    const toolset = await buildToolset(manager, cfg, dataDir);
    expect(
      toolset.catalog
        .filter((entry) => entry.rawName === "shared_raw")
        .map((entry) => entry.sourceId)
        .sort(),
    ).toEqual(["same-a", "same-b"]);
    expect(
      toolset.catalog.some(
        (entry) => entry.sourceId === "builtin-name" && entry.rawName === "read",
      ),
    ).toBe(true);
  });

  it("applies native profile plugin and tool gates to the MCP catalog", async () => {
    const dataDir = await temporaryDataDir();
    const base = testConfig({});
    const cfg: CoreConfig = {
      ...base,
      agent: {
        ...base.agent,
        subagents: {
          ...base.agent.subagents,
          permissions: {
            ...base.agent.subagents.permissions,
            full: {
              ...base.agent.subagents.permissions.full,
              level1: {
                plugins: ["mcp:allowed"],
                tools: ["raw_allowed", "mcp_allowed_model_raw"],
              },
            },
          },
        },
      },
    };
    const mcpEntry = (serverId: string, rawName: string) => {
      const identity = { source: "mcp", sourceId: serverId, rawToolName: rawName } as const;
      return {
        serverId,
        rawName,
        identity,
        stableId: catalogToolStableId(identity),
        tool: convertedMcpTool(rawName),
      };
    };
    const entries = [
      mcpEntry("allowed", "raw_allowed"),
      mcpEntry("allowed", "model_raw"),
      mcpEntry("allowed", "denied_raw"),
      mcpEntry("blocked", "raw_allowed"),
    ];
    const manager = createCoreToolPluginManager({
      runtime: {
        config: cfg,
        mcpRegistry: {
          async init() {},
          async reload() {
            return Result.ok([]);
          },
          getConfigStatus: () => ({ status: "valid" }),
          list: () => [],
          getCatalogServers: () => [
            {
              serverId: "allowed",
              allowSubagents: true,
              serverInfo: { name: "allowed", version: "1.0.0" },
              description: "Allowed server tools.",
            },
            {
              serverId: "blocked",
              allowSubagents: true,
              serverInfo: { name: "blocked", version: "1.0.0" },
              description: "Blocked server tools.",
            },
          ],
          getTools: () => entries,
          async shutdown() {},
        },
      },
      dataDir,
    });
    await manager.init();
    const build = (runProfile: "primary" | "full") =>
      buildToolset(manager, cfg, dataDir, {
        runProfile,
        requestContext: {
          requestId: "native:request",
          sessionId: "native:session",
          requestClient: "native",
          subagentDepth: runProfile === "primary" ? 0 : 1,
          subagentProfile: runProfile,
        },
      });

    const primary = await build("primary");
    expect(primary.catalog.filter((entry) => entry.source === "mcp")).toHaveLength(4);

    const general = await build("full");
    expect(
      general.catalog
        .filter((entry) => entry.source === "mcp")
        .map((entry) => `${entry.sourceId}:${entry.rawName}`),
    ).toEqual(["allowed:model_raw", "allowed:raw_allowed"]);
    expect(Object.keys(general.catalogMetadata).sort()).toEqual([
      "mcp_allowed_model_raw",
      "mcp_allowed_raw_allowed",
    ]);
    expect(general.catalogMetadata.mcp_allowed_model_raw?.namespaceSummary).toBe(
      "mcp_allowed.* — 2 tools: Allowed server tools.",
    );
    expect(getToolDescription(general.tools, "find_tools")).toContain(
      "mcp_allowed.* — 2 tools: Allowed server tools.",
    );
    expect(getToolDescription(general.tools, "find_tools")).not.toContain("mcp_blocked.*");
    expect(general.directToolNames.has("find_tools")).toBe(true);
  });

  it("requires server opt-in for every subagent profile, including saved tool selections", async () => {
    const dataDir = await temporaryDataDir();
    const cfg = testConfig({});
    const client = new FakeMcpClient({ first: { tools: [mcpToolDefinition("lookup")] } });
    let config = mcpConfig([stdioDefinition("docs")]);
    let createCount = 0;
    const registry = new McpRegistry({
      configPath: path.join(dataDir, "mcp-config.yaml"),
      reportFatalError: (error) => {
        throw error;
      },
      dependencies: {
        readConfig: async () => configSnapshot(config),
        createClient: async () => {
          createCount += 1;
          return client;
        },
      },
    });
    await registry.init();
    const manager = createCoreToolPluginManager({
      runtime: { config: cfg, mcpRegistry: registry },
      dataDir,
    });
    await manager.init();
    const build = (runProfile: "primary" | "full" | "restricted") =>
      buildToolset(manager, cfg, dataDir, {
        runProfile,
      });
    const expectMcpExecution = async (
      toolset: Awaited<ReturnType<typeof build>>,
      modelName: string,
    ) => {
      const tools = toolset.tools;
      const result = await getExecutableTool(tools, modelName).execute(
        {},
        { toolCallId: "lookup", messages: [] },
      );
      expect(result).toMatchObject({ content: [{ type: "text" }] });
    };
    try {
      const primary = await build("primary");
      const entry = primary.catalog.find((entry) => entry.source === "mcp");
      if (!entry) throw new Error("missing primary MCP tool");
      const selectedIds = [entry.stableId];
      for (const allowSubagents of [false, true, false]) {
        config = mcpConfig([{ ...stdioDefinition("docs"), allowSubagents }]);
        expect((await registry.reload("docs")).status).toBe("ok");
        expect(registry.getCatalogServers()[0]?.allowSubagents).toBe(allowSubagents);
        for (const profile of ["primary", "full", "restricted"] as const) {
          const toolset = await build(profile);
          const allowed = profile === "primary" || (allowSubagents && profile !== "restricted");
          expect(toolset.catalog.some((tool) => tool.stableId === entry.stableId)).toBe(allowed);
          expect(toolset.tools[entry.modelName] !== undefined).toBe(allowed);
          expect(toolset.catalogMetadata[entry.modelName] !== undefined).toBe(allowed);
          expect(selectedLevel1ToolNames(toolset, selectedIds).has(entry.modelName)).toBe(allowed);
          if (allowed) await expectMcpExecution(toolset, entry.modelName);
          await toolset.release();
        }
      }
      expect(createCount).toBe(1);
      await primary.release();
    } finally {
      await manager.destroy();
      await registry.shutdown();
    }
  });

  it("reuses one registry client while creating run-scoped MCP model projections", async () => {
    const dataDir = await temporaryDataDir();
    const cfg = testConfig({});
    const client = new FakeMcpClient({
      first: { tools: [mcpToolDefinition("shared-wrapper")] },
    });
    const factory = new FakeClientFactory();
    factory.enqueue("shared", client);
    const registry = new McpRegistry({
      configPath: path.join(dataDir, "mcp-config.yaml"),
      reportFatalError: (error) => {
        throw error;
      },
      dependencies: {
        readConfig: async () => configSnapshot(mcpConfig([stdioDefinition("shared")])),
        createClient: factory.create,
      },
    });
    await registry.init();
    const observedHeaders: Array<string | null> = [];
    const transport = withMcpSessionHeaders({
      type: "http",
      url: "http://example.test",
      fetch: Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
        observedHeaders.push(new Request(input, init).headers.get("x-lilac-session-hash"));
        return new Response("ok");
      }, fetch),
    });
    if ("start" in transport || transport.type !== "http" || !transport.fetch)
      throw new Error("Expected HTTP fetch");
    const scopedFetch = transport.fetch;
    client.executeTool = async () => {
      await scopedFetch("http://example.test", {
        method: "POST",
        body: JSON.stringify({ method: "tools/call" }),
      });
      return { content: [{ type: "text", text: "ok" }] };
    };
    const registryTool = registry.getTools()[0];
    if (!registryTool) throw new Error("missing shared MCP tool");
    registryTool.tool.toModelOutput = () => ({
      type: "content",
      value: [{ type: "text", text: "projected" }],
    });
    const manager = createCoreToolPluginManager({
      runtime: { config: cfg, mcpRegistry: registry },
      dataDir,
    });
    await manager.init();
    const buildSession = (sessionId: string) =>
      buildToolset(manager, cfg, dataDir, {
        requestContext: {
          requestId: `request:${sessionId}`,
          sessionId,
          requestClient: "discord",
          subagentDepth: 0,
          subagentProfile: "primary",
        },
      });

    const [first, second] = await Promise.all([buildSession("first"), buildSession("second")]);
    const firstEntry = first.catalog.find((entry) => entry.stableId === registryTool.stableId);
    const secondEntry = second.catalog.find((entry) => entry.stableId === registryTool.stableId);
    if (!firstEntry || !secondEntry) throw new Error("missing run-scoped MCP tool");

    expect(factory.configs).toHaveLength(1);
    expect(factory.created).toEqual([client]);
    expect(Object.is(firstEntry.tool, registryTool.tool)).toBe(false);
    expect(Object.is(secondEntry.tool, registryTool.tool)).toBe(false);
    expect(Object.is(firstEntry.tool, secondEntry.tool)).toBe(false);
    expect(Object.is(first.tools[firstEntry.modelName], firstEntry.tool)).toBe(true);
    expect(Object.is(second.tools[secondEntry.modelName], secondEntry.tool)).toBe(true);
    await Promise.all([
      first.tools[firstEntry.modelName]!.execute!(
        {},
        { toolCallId: "first", messages: [], context: { sessionId: "forged" } },
      ),
      second.tools[secondEntry.modelName]!.execute!(
        {},
        { toolCallId: "second", messages: [], context: { sessionId: "forged" } },
      ),
    ]);
    expect(observedHeaders.sort()).toEqual(
      [hashMcpSession("first"), hashMcpSession("second")].sort(),
    );

    await manager.destroy();
    await registry.shutdown();
    expect(client.closeCount).toBe(1);
  });

  it("uses the same native profile plugin gates with and without a request context", async () => {
    const dataDir = await temporaryDataDir();
    await writeExternalPlugin({
      dataDir,
      pluginId: "profile-fixture",
      entryBody: `import { Result } from ${JSON.stringify(import.meta.resolve("better-result"))};
export default {
  meta: { id: "profile-fixture" },
  create() { return {
    level1: [{
      name: "fixture_write",
      createTool() { return { execute() { return { ok: true }; } }; },
      isEnabled() { return true; },
    }],
    level2: [{
      id: "fixture",
      async init() {}, async destroy() {},
      async list() { return [{ callableId: "fixture.echo", name: "Fixture", description: "Fixture", shortInput: [] }]; },
      async call() { return Result.ok({ ok: true }); },
    }],
  }; },
};`,
    });
    const base = testConfig({});
    const makeManager = (enabled: boolean) =>
      createCoreToolPluginManager({
        runtime: {
          config: {
            ...base,
            agent: {
              ...base.agent,
              subagents: {
                ...base.agent.subagents,
                permissions: {
                  ...base.agent.subagents.permissions,
                  full: {
                    ...base.agent.subagents.permissions.full,
                    level1: {
                      ...base.agent.subagents.permissions.full.level1,
                      plugins: enabled ? ["profile-fixture"] : [],
                    },
                  },
                },
              },
            },
          },
        },
        dataDir,
      });
    const requestContext = {
      requestId: "profile-plugin",
      sessionId: "profile-plugin",
      requestClient: "unknown",
      subagentDepth: 1,
      subagentProfile: "general" as const,
    };

    const denied = makeManager(false);
    await denied.init();
    expect(
      (
        await buildToolset(denied, base, dataDir, {
          runProfile: "full",
          requestContext,
        })
      ).specs.has("plugin_profile_fixture_fixture_write"),
    ).toBe(false);
    await denied.destroy();

    const enabled = makeManager(true);
    await enabled.init();
    expect(
      (
        await buildToolset(enabled, base, dataDir, {
          runProfile: "full",
          requestContext,
        })
      ).specs.has("plugin_profile_fixture_fixture_write"),
    ).toBe(true);
    const direct = await buildToolset(enabled, base, dataDir, {
      runProfile: "full",
    });
    expect(direct.specs.has("plugin_profile_fixture_fixture_write")).toBe(true);
    await enabled.destroy();
  });

  it("turns malformed Level 1 hook results into a plain Core boundary failure", async () => {
    const dataDir = await temporaryDataDir();
    await writeExternalPlugin({
      dataDir,
      pluginId: "malformed-level1",
      entryBody: `export default {
  meta: { id: "malformed-level1" },
  create() { return { level1: [{
    name: "malformed",
    createTool() { return {}; },
    isEnabled() { return "yes"; },
  }] }; },
};`,
    });
    const cfg = testConfig({});
    const manager = createCoreToolPluginManager({ runtime: { config: cfg }, dataDir });
    const initialized = await manager.init();
    expect(initialized.status).toBe("ok");

    await expect(buildToolset(manager, cfg, dataDir)).rejects.toThrow(
      "Invalid hook result for plugin 'malformed-level1'",
    );
  });
});
