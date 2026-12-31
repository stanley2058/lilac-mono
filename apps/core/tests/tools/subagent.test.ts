import { describe, expect, it } from "bun:test";
import { RunSuspended } from "@stanley2058/lilac-agent";
import { asSchema } from "ai";

import {
  parseCoreConfigV2ToUniversal,
  parseCoreConfigV3ToUniversal,
} from "@stanley2058/lilac-utils";

import { subagentTools } from "../../src/tools/subagent";
import { resolveExecuteResult } from "../../../../packages/execution/tests/resolve-execute-result";

const TEST_CONFIG = parseCoreConfigV3ToUniversal({
  configVersion: 3,
  agent: { subagents: { permissions: { offline: { network: false } } } },
});

type SubagentToolOptions = Parameters<typeof subagentTools>[0];

function build(options: Partial<SubagentToolOptions> = {}) {
  return subagentTools({
    runProfile: "primary",
    config: TEST_CONFIG,
    idleTimeoutMs: 2_000,
    maxDepth: 1,
    ...options,
  });
}

function resolvedRun(runId = "run:test", finalText = "") {
  return {
    runId,
    completion: Promise.resolve({ status: "resolved" as const, finalText }),
    cancel: async () => {},
  };
}

async function call(
  tools: ReturnType<typeof subagentTools>,
  input: Record<string, unknown>,
  context: Record<string, unknown> = {},
  abortSignal?: AbortSignal,
) {
  return resolveExecuteResult(
    tools.subagent_delegate.execute!(
      { task: "Map auth flow", mode: "deferred", ...input } as never,
      {
        toolCallId: "tool-delegate",
        messages: [],
        abortSignal,
        context: {
          requestId: "r:parent",
          sessionId: "s:parent",
          requestClient: "discord",
          subagentDepth: 0,
          ...context,
        },
      },
    ),
  );
}

describe("subagent_delegate tool", () => {
  it("documents selectable model aliases and appends delegation guidance", () => {
    const tools = build({
      config: { ...TEST_CONFIG, configVersion: 2 },
      delegatePromptOverlay: "Escalate critical reviews to a stronger model.",
      modelPresets: {
        scout: {
          model: "openrouter/google/gemini-2.5-flash",
          comment: "Fast repository exploration.",
          agentCanSelect: true,
        },
        coder: {
          model: "openai/gpt-5.5",
          comment: "Bounded implementation work.",
          agentCanSelect: true,
        },
        architect: {
          model: "vercel/anthropic/claude-opus-4.8",
          reasoning: "high",
          comment: "Architecture and critical review.",
          agentCanSelect: true,
        },
        reviewer: {
          model: "openai/gpt-5.5",
          comment: "Independent review.",
          agentCanSelect: true,
        },
        vision: {
          model: "openai/gpt-5.5",
          comment: "Visual analysis.",
          agentCanSelect: true,
        },
        overflow: {
          model: "openai/gpt-5.5",
          comment: "Sixth comment is omitted.",
          agentCanSelect: true,
        },
        manual: {
          model: "openai/gpt-5.5",
          comment: "Operator-only model.",
          agentCanSelect: false,
        },
        "invalid/alias": {
          model: "openai/gpt-5.5",
          comment: "Alias cannot be resolved as an alias.",
          agentCanSelect: true,
        },
        invalidTarget: {
          model: "gpt-5.5",
          comment: "Target is not a canonical model spec.",
          agentCanSelect: true,
        },
      },
    });
    const delegate = tools.subagent_delegate as unknown as {
      description?: string;
      inputSchema: unknown;
      outputSchema: unknown;
    };
    const schema = asSchema(delegate.inputSchema as never).jsonSchema as unknown as {
      properties?: {
        model?: { enum?: string[]; description?: string };
        mode?: { description?: string };
        reasoning?: { enum?: string[] };
        sessionName?: { description?: string };
      };
    };

    expect(schema.properties?.model?.enum).toEqual([
      "scout",
      "coder",
      "architect",
      "reviewer",
      "vision",
      "overflow",
    ]);
    expect(schema.properties?.model?.description).toContain("scout: Fast repository exploration.");
    expect(schema.properties?.model?.description).toContain(
      "architect: Architecture and critical review.",
    );
    expect(schema.properties?.model?.description).not.toContain("Sixth comment is omitted.");
    expect(schema.properties?.model?.description).not.toContain("Operator-only model.");
    expect(schema.properties?.model?.enum).not.toContain("invalid/alias");
    expect(schema.properties?.model?.enum).not.toContain("invalidTarget");
    expect(schema.properties?.reasoning?.enum).toContain("xhigh");
    expect(schema.properties?.sessionName).toBeUndefined();
    expect(schema.properties?.mode?.description).toContain("'deferred' (parallel)");
    expect(schema.properties?.mode?.description).toContain("'sync' (blocking)");
    expect(delegate.description).toContain("call skip_reply");
    expect(delegate.description).toContain("Wait for subagent_result instead of polling");
    expect(delegate.description).toContain("Wait for all deferred results before replying");
    expect(delegate.description).toContain("Escalate critical reviews to a stronger model.");
    expect(JSON.stringify(asSchema(delegate.outputSchema as never).jsonSchema)).toContain(
      "workflowRunId",
    );
  });

  it("omits the model field when no aliases are selectable", async () => {
    const tools = build({
      config: { ...TEST_CONFIG, configVersion: 2 },
      modelPresets: {
        defaultAlias: {
          model: "openai/gpt-5.5-mini",
        },
        manual: {
          model: "openai/gpt-5.5",
          agentCanSelect: false,
        },
      },
    });
    const delegate = tools.subagent_delegate as unknown as { inputSchema: unknown };
    const schema = asSchema(delegate.inputSchema as never).jsonSchema as unknown as {
      properties?: { model?: unknown; reasoning?: unknown };
    };

    expect(schema.properties?.model).toBeUndefined();
    expect(schema.properties?.reasoning).toBeUndefined();
    await expect(call(tools, { permissions: "restricted", model: "manual" })).rejects.toThrow(
      "not available for agent selection",
    );
    await expect(call(tools, { permissions: "restricted", reasoning: "high" })).rejects.toThrow(
      "Reasoning override requires an agent-selectable model alias",
    );
  });

  it("passes selected model and reasoning to deferred registration", async () => {
    let selected:
      | {
          modelOverride?: string;
          reasoningOverride?: string;
        }
      | undefined;
    const tools = build({
      config: { ...TEST_CONFIG, configVersion: 2 },
      modelPresets: {
        scout: {
          model: "openrouter/google/gemini-2.5-flash",
          agentCanSelect: true,
        },
        manual: {
          model: "openai/gpt-5.5",
          agentCanSelect: false,
        },
      },
      onDelegate: async (registration) => {
        selected = registration;
        return resolvedRun("run:model-override");
      },
    });

    await call(tools, { permissions: "restricted", model: "scout", reasoning: "high" });

    expect(selected?.modelOverride).toBe("scout");
    expect(selected?.reasoningOverride).toBe("high");

    await expect(call(tools, { permissions: "restricted", model: "manual" })).rejects.toThrow();
  });

  it("validates provider options against the selected model's provider", async () => {
    const selected: Array<{ providerOptionsOverride?: unknown }> = [];
    const tools = build({
      config: { ...TEST_CONFIG, configVersion: 2 },
      modelPresets: {
        scout: { model: "openrouter/google/gemini-2.5-flash", agentCanSelect: true },
        deep: { model: "openai/gpt-5.5", agentCanSelect: true },
      },
      onDelegate: async (registration) => {
        selected.push(registration);
        return resolvedRun("run:options");
      },
    });
    const delegate = (input: Record<string, unknown>) =>
      call(tools, { permissions: "restricted", ...input });

    await delegate({ model: "deep", options: { serviceTier: "priority" } });
    expect(selected[0]?.providerOptionsOverride).toEqual({ serviceTier: "priority" });
    await expect(delegate({ model: "deep", options: { serviceTier: "turbo" } })).rejects.toThrow(
      /serviceTier must be/u,
    );
    await expect(delegate({ model: "scout", options: { route: "fallback" } })).rejects.toThrow(
      /accept no agent options/u,
    );
    expect(selected).toHaveLength(1);
  });

  it("ignores legacy raw sessionId input and creates a named child session", async () => {
    const launches: Array<{
      sessionName: string;
      childRequestId: string;
      childSessionId: string;
      stableNamedContinuation: boolean;
    }> = [];

    const tools = build({
      onDelegate: async (registration) => {
        launches.push({
          sessionName: registration.sessionName,
          childRequestId: registration.childRequestId,
          childSessionId: registration.childSessionId,
          stableNamedContinuation: registration.stableNamedContinuation,
        });
        return resolvedRun("run:legacy-session-id");
      },
    });

    const res = await call(
      tools,
      { permissions: "restricted", sessionId: "sub:dummy" },
      { requestId: "r:legacy-session-id", sessionId: "s:legacy-session-id" },
    );

    expect(res.status).toBe("accepted");
    expect(res.sessionName).toMatch(/^restricted-[0-9a-f]{8}$/u);
    expect(launches).toEqual([
      {
        sessionName: res.sessionName,
        childRequestId: expect.stringMatching(/^sub:r:legacy-session-id:/u),
        childSessionId: `sub:s:legacy-session-id:named:${res.sessionName}`,
        stableNamedContinuation: true,
      },
    ]);
  });

  it.each([
    ["goes on when its parent does so after a restart", new RunSuspended(), 0],
    ["ends with its parent", undefined, 1],
  ] as const)("an awaited subagent %s", async (_, reason, expectedCancels) => {
    const started = Promise.withResolvers<void>();
    const ended = Promise.withResolvers<{ status: "cancelled"; finalText: string }>();
    const abortController = new AbortController();
    let cancels = 0;
    const tools = build({
      onDelegate: async () => {
        started.resolve();
        return {
          runId: "run:awaited",
          completion: ended.promise,
          cancel: async () => {
            cancels += 1;
            ended.resolve({ status: "cancelled", finalText: "" });
          },
        };
      },
    });
    const called = Promise.allSettled([call(tools, { mode: "sync" }, {}, abortController.signal)]);
    await started.promise;
    abortController.abort(reason);

    const [settled] = await called;
    expect(settled.status).toBe(reason ? "rejected" : "fulfilled");
    expect(cancels).toBe(expectedCancels);
  });

  it("times out after the configured period without child activity", async () => {
    const detail = "idle timed out after 30ms without child activity";
    const tools = build({
      idleTimeoutMs: 30,
      onDelegate: async () => ({
        runId: "run:sync-timeout",
        completion: Promise.resolve({ status: "timeout", finalText: "", detail }),
        cancel: async () => {},
      }),
    });

    const res = await call(tools, { permissions: "restricted", mode: "sync" });

    expect(res).toMatchObject({
      ok: false,
      mode: "sync",
      status: "timeout",
      detail,
      workflowRunId: "run:sync-timeout",
    });
  });

  it("supports full and restricted permission profiles", async () => {
    const tools = build({
      onDelegate: async (registration) => {
        seenProfiles.push(registration.profile);
        return resolvedRun(`run:${registration.profile}`, `done:${registration.profile}`);
      },
    });

    const seenProfiles: string[] = [];

    const profiles = ["full", "restricted"] as const;

    for (const profile of profiles) {
      const res = await call(tools, { permissions: profile, mode: "sync" });

      expect(res.mode).toBe("sync");
      if (res.mode !== "sync") throw new Error("expected sync subagent result");
      expect(res.ok).toBe(true);
      expect(res.status).toBe("resolved");
      expect(res.permissions).toBe(profile);
      expect(res.finalText).toBe(`done:${profile}`);
      expect(res.workflowRunId).toBe(`run:${profile}`);
      expect(res.sessionName).toMatch(new RegExp(`^${profile}-[0-9a-f]{8}$`, "u"));
      expect(res).not.toHaveProperty("childRequestId");
      expect(res).not.toHaveProperty("childSessionId");
      expect(res).not.toHaveProperty("timeoutMs");
      expect(res).not.toHaveProperty("durationMs");
    }

    expect(seenProfiles).toEqual(["full", "restricted"]);
  });

  it.each(["slack", "future-surface"])(
    "rejects unsupported initiator platform %s",
    async (platform) => {
      const tools = build({
        onDelegate: async () => resolvedRun("run:unsupported-origin", "done"),
      });

      await expect(
        resolveExecuteResult(
          tools.subagent_delegate.execute!(
            { permissions: "restricted", task: "Inspect origin", mode: "deferred" },
            {
              toolCallId: `tool-${platform}-origin`,
              messages: [],
              context: {
                requestId: `request-${platform}`,
                sessionId: `session-${platform}`,
                requestClient: platform,
                requestInitiator: { platform, userId: "user-1" },
                requestInitiatorSessionId: `origin-${platform}`,
              },
            },
          ),
        ),
      ).rejects.toThrow("subagent_delegate requires request context");
    },
  );

  it("starts a new child session on every delegation, ignoring a supplied sessionName", async () => {
    const launches: string[] = [];
    const tools = build({
      onDelegate: async (registration) => {
        launches.push(registration.childSessionId);
        return resolvedRun(`run:fresh-${launches.length}`, "done");
      },
    });
    const delegate = (task: string, extra: Record<string, unknown> = {}) =>
      call(tools, { permissions: "restricted", task, ...extra }, { sessionId: "s:fresh" });

    const first = await delegate("first");
    const second = await delegate("second", { sessionName: first.sessionName });

    expect(second.sessionName).not.toBe(first.sessionName);
    expect(launches).toEqual([
      `sub:s:fresh:named:${first.sessionName}`,
      `sub:s:fresh:named:${second.sessionName}`,
    ]);
  });

  it("rejects delegation when depth limit is reached", async () => {
    const tools = build({ maxDepth: 1 });

    await expect(call(tools, { permissions: "restricted" }, { subagentDepth: 1 })).rejects.toThrow(
      /depth limit reached/i,
    );
  });

  it("lists only profiles within the delegating run's authority", () => {
    const schemaFor = (runProfile: string) => {
      const delegate = build({
        maxDepth: 2,
        runProfile,
      }).subagent_delegate as unknown as { inputSchema: unknown };
      return asSchema(delegate.inputSchema as never).jsonSchema as unknown as {
        properties?: { permissions?: { enum?: string[]; description?: string } };
      };
    };

    const primary = schemaFor("primary");
    expect(primary.properties?.permissions?.enum).toEqual(["full", "restricted", "offline"]);
    expect(primary.properties?.permissions?.description).toContain("default full");
    expect(primary.properties?.permissions?.description).toContain(
      "- restricted: no workspace writes, network, native bash, cannot delegate",
    );
    expect(schemaFor("restricted").properties?.permissions?.enum).toEqual([
      "restricted",
      "offline",
    ]);
    expect(schemaFor("offline").properties?.permissions?.enum).toEqual(["offline"]);
  });

  it("rejects permission profiles outside the delegating run's authority", async () => {
    const registrations: string[] = [];
    const tools = build({
      maxDepth: 2,
      runProfile: "restricted",
      onDelegate: async (registration) => {
        registrations.push(registration.profile);
        return resolvedRun(`run:${registration.profile}`, "ok");
      },
    });
    const context = { subagentDepth: 1, subagentProfile: "restricted" };

    await expect(call(tools, { permissions: "full" }, context)).rejects.toThrow(
      /not within this run's authority/i,
    );

    const offline = await call(tools, { permissions: "offline" }, context);
    expect(offline).toMatchObject({ status: "accepted", permissions: "offline" });

    const inherited = await call(tools, {}, context);
    expect(inherited).toMatchObject({ status: "accepted", permissions: "restricted" });
    expect(registrations).toEqual(["offline", "restricted"]);
  });

  it("keeps the frozen-version restricted default for primary and legacy nested runs", async () => {
    const legacyConfig = parseCoreConfigV2ToUniversal({ configVersion: 2 });
    const registrations: string[] = [];
    const onDelegate = async (registration: { profile: string }) => {
      registrations.push(registration.profile);
      return resolvedRun(`run:${registrations.length}`, "ok");
    };
    for (const [runProfile, depth] of [
      ["primary", 0],
      ["self", 1],
    ] as const) {
      const tools = build({
        maxDepth: 2,
        runProfile,
        config: legacyConfig,
        onDelegate,
      });
      await call(
        tools,
        {},
        {
          subagentDepth: depth,
          ...(runProfile === "primary" ? {} : { subagentProfile: runProfile }),
        },
      );
    }
    expect(registrations).toEqual(["restricted", "restricted"]);
  });

  it("defaults primary delegation to full and resolves legacy parent names", async () => {
    const onDelegate = async () => resolvedRun("run:default", "ok");
    const primary = build({
      maxDepth: 2,
      onDelegate,
    });
    expect(await call(primary, {})).toMatchObject({ permissions: "full" });

    const legacySelf = build({
      maxDepth: 2,
      runProfile: "self",
      onDelegate,
    });
    expect(await call(legacySelf, {}, { subagentDepth: 1, subagentProfile: "self" })).toMatchObject(
      { permissions: "full" },
    );
  });

  it("ignores legacy caller timeouts and uses the configured idle timeout", async () => {
    let capturedIdleTimeoutMs: number | undefined;

    const tools = build({
      idleTimeoutMs: 2_000,
      onDelegate: async (registration) => {
        capturedIdleTimeoutMs = registration.idleTimeoutMs;
        return resolvedRun("run:legacy-timeout");
      },
    });

    const res = await call(tools, { permissions: "restricted", timeoutMs: 999_999 });

    expect(capturedIdleTimeoutMs).toBe(2_000);
    expect(res.status).toBe("accepted");
  });
});

it("v3 delegates configured aliases without agentCanSelect and preserves the task title", async () => {
  const config = parseCoreConfigV3ToUniversal({
    configVersion: 3,
    models: {
      catalog: { providers: { openai: "enabled" } },
      def: { manual: { model: "openai/private-model", agentCanSelect: false } },
    },
  });
  let selected: { modelOverride?: string; title?: string } | undefined;
  const tools = build({
    config,
    onDelegate: async (registration) => {
      selected = registration;
      return resolvedRun("catalog-delegation");
    },
  });
  await call(
    tools,
    {
      permissions: "restricted",
      title: "Check compatibility",
      model: "manual",
    },
    { requestClient: "native" },
  );
  expect(selected?.modelOverride).toBe("manual");
  expect(selected?.title).toBe("Check compatibility");
});
