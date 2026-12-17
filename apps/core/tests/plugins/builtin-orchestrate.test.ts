import { describe, expect, it } from "bun:test";
import { asSchema } from "ai";
import { parseCoreConfigV3ToUniversal } from "@stanley2058/lilac-utils";

import { createBuiltinContextPlugin } from "../../src/plugins/builtin/context";
import { createBuiltinOrchestratePlugin } from "../../src/plugins/builtin/orchestrate";
import type { CoreLevel1ToolSpec } from "../../src/plugins/types";

const config = parseCoreConfigV3ToUniversal({ configVersion: 3 });

async function orchestrateSpec(): Promise<CoreLevel1ToolSpec> {
  const created = await createBuiltinOrchestratePlugin().create({} as never);
  const spec = created.level1?.[0];
  if (!spec) throw new Error("orchestrate plugin has no Level 1 tool");
  return spec;
}

function runContext(input: {
  requestClient?: string;
  initiator?: string;
  runProfile?: string;
  safetyMode?: "trusted" | "restricted";
  sessionId?: string;
  subagentDepth?: number;
  heartbeat?: boolean;
}) {
  return {
    runtime: { config },
    cwd: "/tmp",
    runProfile: input.runProfile ?? "primary",
    editingToolMode: "none",
    subagentDepth: input.subagentDepth ?? 0,
    subagentConfig: { enabled: true, idleTimeoutMs: 60_000, maxDepth: 2 },
    requestContext: {
      requestId: "request",
      sessionId: input.sessionId ?? "native:thread",
      requestClient: input.requestClient ?? "native",
      subagentDepth: input.subagentDepth ?? 0,
      subagentProfile: input.runProfile ?? "primary",
      safetyMode: input.safetyMode ?? "trusted",
      ...(input.heartbeat ? { metadata: { heartbeat: true } } : {}),
      ...(input.initiator ? { requestInitiator: { platform: input.initiator, userId: "u" } } : {}),
    },
  } as never;
}

async function enabled(input: Parameters<typeof runContext>[0]): Promise<boolean> {
  return (await orchestrateSpec()).isEnabled(runContext(input));
}

async function actions(input: Parameters<typeof runContext>[0]): Promise<string[]> {
  const spec = await orchestrateSpec();
  const created = spec.createTool({
    ...(runContext(input) as object),
    getTools: () => ({}),
    getLevel1ToolSpecs: () => new Map(),
  } as never) as { inputSchema: unknown };
  const schema = asSchema(created.inputSchema as never).jsonSchema as {
    properties: { action: { enum: string[] } };
  };
  return schema.properties.action.enum;
}

describe("orchestrate tool capability", () => {
  it("is available to native and Discord primaries", async () => {
    expect(await enabled({ requestClient: "native" })).toBe(true);
    expect(await enabled({ requestClient: "discord", sessionId: "123" })).toBe(true);
  });

  it("follows a child's originating surface", async () => {
    expect(
      await enabled({ requestClient: "unknown", initiator: "native", runProfile: "full" }),
    ).toBe(true);
    expect(await enabled({ requestClient: "unknown", runProfile: "full" })).toBe(false);
  });

  it("is absent from GitHub, restricted, and heartbeat runs", async () => {
    expect(await enabled({ requestClient: "github" })).toBe(false);
    expect(await enabled({ safetyMode: "restricted" })).toBe(false);
    expect(await enabled({ sessionId: "__heartbeat__" })).toBe(false);
  });

  it("lets primaries and delegating subagents control targets, and no one else", async () => {
    expect(await actions({})).toEqual(["send", "interrupt", "create"]);
    expect(await actions({ requestClient: "discord", sessionId: "123" })).toEqual([
      "send",
      "interrupt",
    ]);
    const child = { requestClient: "unknown", initiator: "native", runProfile: "full" };
    expect(await enabled({ ...child, subagentDepth: 1 })).toBe(true);
    expect(await actions({ ...child, subagentDepth: 1 })).toEqual(["send", "interrupt"]);
    expect(await enabled({ ...child, subagentDepth: 2 })).toBe(false);
    expect(await enabled({ ...child, runProfile: "restricted", subagentDepth: 1 })).toBe(false);
  });

  it("stays out of the built-in restricted profile, which lists its plugins", () => {
    const { level1 } = config.agent.subagents.permissions["restricted"]!;
    expect(level1.plugins).not.toContain("builtin-orchestrate");
    expect(level1.tools).not.toContain("orchestrate");
  });
});

describe("context tool capability", () => {
  async function contextEnabled(input: Parameters<typeof runContext>[0]): Promise<boolean> {
    const created = await createBuiltinContextPlugin().create({} as never);
    return created.level1![0]!.isEnabled(runContext(input));
  }

  it("is available wherever a run works for native or Discord, and to heartbeats", async () => {
    for (const input of [
      { requestClient: "native" },
      { requestClient: "discord", sessionId: "123" },
      { requestClient: "discord", sessionId: "123", safetyMode: "restricted" as const },
      { requestClient: "unknown", sessionId: "__heartbeat__", heartbeat: true },
      {
        requestClient: "unknown",
        sessionId: "sub:__heartbeat__:named:full-1",
        heartbeat: true,
        runProfile: "full",
        subagentDepth: 1,
      },
      {
        requestClient: "unknown",
        initiator: "native",
        runProfile: "restricted",
        subagentDepth: 2,
      },
    ])
      expect(await contextEnabled(input)).toBe(true);
    expect(await contextEnabled({ requestClient: "github" })).toBe(false);
    expect(await contextEnabled({ requestClient: "unknown", runProfile: "full" })).toBe(false);
  });

  it("is part of the built-in restricted profile", () => {
    const { level1 } = config.agent.subagents.permissions["restricted"]!;
    expect(level1.plugins).toContain("builtin-context");
    expect(level1.tools).toContain("context");
  });
});
