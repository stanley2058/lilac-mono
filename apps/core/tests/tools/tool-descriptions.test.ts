import { asSchema } from "ai";
import { describe, expect, it } from "bun:test";
import os from "node:os";
import path from "node:path";

import { env, parseCoreConfigV3ToUniversal } from "@stanley2058/lilac-utils";
import type { LilacBus } from "@stanley2058/lilac-event-bus";
import type { SurfaceAdapter } from "@stanley2058/lilac-surface-contracts/adapter";
import { BUILTIN_SURFACE_PROTOCOLS } from "@stanley2058/lilac-surface-contracts/builtin-surface-protocols";
import { SurfaceRuntimeRegistry } from "@stanley2058/lilac-surface-contracts/runtime-descriptor";
import type { ResourceAccess } from "@stanley2058/lilac-transcript/resource";
import type { QuestionService } from "@stanley2058/lilac-request-delivery/question-service";

import { createCoreToolPluginManager } from "../../src/plugins";
import { ConfigFiles } from "../../src/runtime/config-files";
import {
  Attachment,
  ConfigManagement,
  ConversationThread,
  Discovery,
  Generate,
  McpManagement,
  ProgrammaticWorkflow,
  Resource,
  SSH,
  Surface,
  Web,
} from "../../src/tool-server/tools";
import { getTestBlobStore } from "../../../../packages/blob-storage/tests/helpers/blob-store";

type JsonSchemaObject = {
  readonly properties?: Readonly<Record<string, { readonly description?: string }>>;
};

async function schemaProps(tool: unknown) {
  const schema = (await asSchema((tool as { inputSchema?: unknown }).inputSchema as never)
    .jsonSchema) as JsonSchemaObject;
  return schema.properties ?? {};
}

function toolDesc(tool: unknown): string {
  const description = (tool as { description?: unknown }).description;
  if (typeof description !== "string") throw new Error("missing tool description");
  return description;
}

const baseConfig = () =>
  parseCoreConfigV3ToUniversal({
    configVersion: 3,
    models: { main: { model: "openai/gpt-5.4" } },
    tools: { editFile: { hashline: true } },
  });

type ScenarioOptions = {
  readonly client: "native" | "discord";
  readonly safetyMode: "trusted" | "restricted";
  readonly runProfile?: "primary" | "general" | "restricted";
};

async function withToolset(
  manager: ReturnType<typeof createCoreToolPluginManager>,
  cwd: string,
  options: ScenarioOptions,
  assert: (tools: Record<string, unknown>) => Promise<void>,
): Promise<void> {
  const runProfile = options.runProfile ?? "primary";
  const built = await manager.buildLevel1ToolsetResult({
    cwd,
    runProfile,
    editingToolMode: "edit_file",
    subagentDepth: runProfile === "primary" ? 0 : 1,
    subagentConfig: { enabled: true, maxDepth: 2 },
    requestContext: {
      requestId: `req-${options.client}-${options.safetyMode}-${runProfile}`,
      requestDeliveryId: `del-${options.client}-${options.safetyMode}-${runProfile}`,
      sessionId: options.client === "native" ? "native:t1" : "chan-1",
      requestClient: options.client,
      subagentDepth: runProfile === "primary" ? 0 : 1,
      subagentProfile: runProfile,
      safetyMode: options.safetyMode,
      requestInitiator: { platform: options.client, userId: "u1" },
      requestInitiatorSessionId: options.client === "native" ? "native:t1" : "chan-1",
      metadata: { readFileDirectImageSupported: true },
    },
  });
  if (built.status === "error") throw built.error;
  try {
    await assert(built.value.tools);
  } finally {
    await built.value.release();
  }
}

describe("rendered tool descriptions and schemas", () => {
  it("renders accurate, branch-specialized Level 1 descriptions across modes", async () => {
    const dataDir = path.join(os.tmpdir(), `lilac-tool-desc-${crypto.randomUUID()}`);
    const registry = SurfaceRuntimeRegistry.create([
      { protocol: BUILTIN_SURFACE_PROTOCOLS.native, adapter: {} as SurfaceAdapter },
      { protocol: BUILTIN_SURFACE_PROTOCOLS.discord, adapter: {} as SurfaceAdapter },
    ]);
    if (registry.status === "error") throw registry.error;

    const manager = createCoreToolPluginManager({
      dataDir,
      runtime: {
        dataDir,
        config: baseConfig(),
        bus: {} as LilacBus,
        jobs: { supports: () => true } as never,
        questions: { supports: () => true } as unknown as QuestionService,
        resourceAccess: {} as ResourceAccess,
        surfaceAdapterResolver: registry.value.adapterResolver(),
      },
    });
    expect((await manager.init()).status).toBe("ok");

    try {
      await withToolset(
        manager,
        dataDir,
        { client: "native", safetyMode: "trusted" },
        async (tools) => {
          expect(toolDesc(tools.bash)).toContain("truncation.completeOutputRetained");
          expect(toolDesc(tools.bash)).not.toContain("SSH, restricted");
          expect((await schemaProps(tools.bash)).stdinMode?.description).toContain(
            "Ignored on SSH",
          );

          const grepProps = await schemaProps(tools.grep);
          const grepPath = grepProps.path?.description ?? "";
          expect(grepPath).toContain("<host>:<path>");
          expect(grepPath).toContain("resource://");
          expect(grepPath).not.toContain("tool-result://");
          expect(grepProps.mode?.description).toContain("editable UTF-8 filesystem files only");

          expect(toolDesc(tools.read_video)).toContain("resource://r1_...");
          expect(toolDesc(tools.read_video)).not.toContain("60s audio");
          expect((await schemaProps(tools.read_video)).path?.description).toContain(
            "resource://t1_",
          );

          for (const key of ["provider", "search", "model", "offset"]) {
            expect((await schemaProps(tools.model_catalog))[key]?.description).toBeTruthy();
          }
          expect(toolDesc(tools.subagent_delegate)).toContain("model_catalog");
          expect((await schemaProps(tools.subagent_delegate)).mode?.description).not.toContain(
            "briefly say you are waiting",
          );

          expect((await schemaProps(tools.context)).in?.description).toContain(
            "discord:<channelId>",
          );
          expect(toolDesc(tools.orchestrate)).toContain("while a child is live");
          expect(toolDesc(tools.orchestrate)).toContain("interrupt workflow runs");
          expect(toolDesc(tools.orchestrate)).toContain("Discord (needs linked account)");
          expect(toolDesc(tools.orchestrate)).toContain("normal Discord admission");
          expect((await schemaProps(tools.orchestrate)).mode?.description).toContain(
            "normal admission on Discord",
          );
          expect(toolDesc(tools.question)).not.toContain("skip_reply");
          expect(toolDesc(tools.question)).not.toContain("3900 chars");
          const questionJson = JSON.stringify(
            await asSchema((tools.question as { inputSchema: unknown }).inputSchema as never)
              .jsonSchema,
          );
          expect(questionJson).toContain("including formatting <= 3900 chars");
        },
      );

      await withToolset(
        manager,
        dataDir,
        { client: "native", safetyMode: "restricted" },
        async (tools) => {
          expect(toolDesc(tools.bash)).toContain("restricted Bash");
          expect(toolDesc(tools.bash)).not.toContain("read or grep");
          const bashProps = await schemaProps(tools.bash);
          expect(bashProps.timeoutMs?.description).not.toContain("service");
          expect(bashProps.timeoutMs?.description).toContain("foreground cap: 180000");
          expect(bashProps.cwd?.description).not.toContain("<host>:<path>");
          expect(bashProps.cwd?.description).toContain("workspace or session /tmp");
          expect(bashProps.stdinMode?.description).toContain("empty stdin");
          expect(bashProps.stdinMode?.description).not.toContain("EBADF");
          expect(bashProps.dangerouslyAllow?.description).toContain("Unused in restricted mode");

          expect(toolDesc(tools.read)).toContain("local paths unavailable");
          expect(toolDesc(tools.read)).not.toContain("AGENTS.md");
          const readProps = await schemaProps(tools.read);
          expect(readProps.path?.description).toContain("images");
          expect(readProps.path?.description).not.toContain("PDF");
          expect(readProps.cwd?.description).toContain("Unused in restricted mode");
          expect(readProps.dangerouslyAllow?.description).toContain("Unused in restricted mode");
          expect(readProps.format?.description).toContain("retained resource://r1_...");
          expect(readProps.format?.description).toContain("transient resource://t1_...");
          expect((await schemaProps(tools.read_video)).path?.description).toContain("no local/SSH");

          const contextProps = await schemaProps(tools.context);
          expect(contextProps.client).toBeDefined();
          expect(contextProps.client?.description).not.toContain("list");
          expect(contextProps.view?.description).toContain("'messages' only");
          expect(contextProps.scope?.description).toBeUndefined();
          expect(contextProps.query?.description).toContain("required");
        },
      );

      await withToolset(
        manager,
        dataDir,
        { client: "native", safetyMode: "trusted", runProfile: "general" },
        async (tools) => {
          expect(toolDesc(tools.bash)).toContain("(no later turn)");
          expect(toolDesc(tools.bash)).not.toContain("job_event starts a later turn");
          expect(toolDesc(tools.bash).match(/when your run ends/g)?.length).toBe(1);
          expect(toolDesc(tools.orchestrate)).not.toContain("Native threads");
          const subagentOrchestrateMode = (await schemaProps(tools.orchestrate)).mode?.description;
          expect(subagentOrchestrateMode).toContain("steer live subagent");
          expect(subagentOrchestrateMode).not.toContain("Discord");
          expect(subagentOrchestrateMode).not.toContain("native thread");
        },
      );

      await withToolset(
        manager,
        dataDir,
        { client: "native", safetyMode: "restricted", runProfile: "restricted" },
        async (tools) => {
          expect(toolDesc(tools.bash)).toContain("Subagent jobs stop when your run ends.");
          expect(toolDesc(tools.bash)).not.toContain("- service:");
        },
      );

      await withToolset(
        manager,
        dataDir,
        { client: "discord", safetyMode: "trusted" },
        async (tools) => {
          expect(toolDesc(tools.orchestrate)).not.toContain("Discord (");
          expect(toolDesc(tools.question)).toContain("skip_reply");
        },
      );
    } finally {
      await manager.destroy();
    }
  });

  it("exposes Level 2 catalog metadata with examples, verified defaults, and /tmp limits", async () => {
    const dataDir = path.join(os.tmpdir(), `lilac-level2-desc-${crypto.randomUUID()}`);
    const registry = SurfaceRuntimeRegistry.create([
      { protocol: BUILTIN_SURFACE_PROTOCOLS.native, adapter: {} as SurfaceAdapter },
    ]);
    if (registry.status === "error") throw registry.error;
    const blobStore = await getTestBlobStore();
    const tools = [
      new Web(),
      new SSH(),
      new ConfigManagement({ files: new ConfigFiles({ dataDir }) }),
      new McpManagement({
        registry: { list: () => [], reload: async () => ({ status: "ok", value: [] }) } as never,
        providers: {
          reconcile: () => {},
          startAuthorization: async () => ({ status: "authorized" }),
        } as never,
        configPath: path.join(dataDir, "mcp-config.yaml"),
      }),
      new Discovery({ discovery: {} as never }),
      new ConversationThread({ service: {} as never }),
      new ProgrammaticWorkflow({ dataDir, blobStore }),
      new Surface({ adapterResolver: registry.value.adapterResolver(), config: baseConfig() }),
      new Attachment({ bus: {} as LilacBus, blobStore, outputLifecycle: {} as never }),
      new Resource({ access: {} as ResourceAccess }),
      new Generate(),
    ];

    const previousXai = { ...env.providers.xai };
    Object.assign(env.providers.xai, { apiKey: "test-xai-key" });
    const entries = new Map<string, Awaited<ReturnType<Web["list"]>>[number]>();
    try {
      for (const serverTool of tools) {
        for (const entry of await serverTool.list()) entries.set(entry.callableId, entry);
      }
    } finally {
      Object.assign(env.providers.xai, previousXai);
    }

    const help = (id: string) => entries.get(id)?.input?.join("\n") ?? "";
    expect(entries.has("ssh.run")).toBe(false);
    expect(help("ssh.probe")).toContain("arbitrary user@host destinations are rejected");
    expect(help("config.patch")).toContain("config.describe or config.patch");
    expect(help("config.patch")).toContain("Example:");
    expect(help("mcp.add")).toContain("Example (http+oauth):");
    expect(help("workflow.trigger.create")).toContain("Example (cron):");
    expect(help("workflow.trigger.create")).toContain(
      "replace <FUTURE_ISO_TIMESTAMP> with a future ISO-8601 timestamp",
    );
    expect(help("workflow.trigger.create")).toContain('"startAt?":<epochMs>');
    expect(help("workflow.run.get")).toContain("Include stored result payload when present.");
    expect(entries.get("workflow.run.cancel")?.description).toContain("non-terminal");
    expect(help("fetch")).toContain("--start-offset=");
    expect(help("fetch")).toContain("trusted mode only");
    expect(help("search")).toContain("--topic=");
    expect(help("conversation.thread.search")).toContain("default: 5");
    expect(help("conversation.thread.read")).toContain("default: 50");
    expect(help("conversation.thread.read")).toContain("discord:channel:<channelId>:<messageId>");
    for (const id of [
      "attachment.add_files",
      "surface.messages.send",
      "generate.video",
      "resource.materialize",
    ]) {
      expect(entries.get(id)?.description).toContain("/tmp");
    }
  });
});
