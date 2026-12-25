import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { Panic, Result } from "better-result";
import {
  createLilacBus,
  lilacEventTypes,
  type FetchOptions,
  type Message,
  type PublishOptions,
  type RawBus,
  type RawDeliveryHandler,
  type SubscriptionOptions,
} from "@stanley2058/lilac-event-bus";

import type { RequestContext } from "@stanley2058/lilac-surface-contracts/server-tool";
import { ProgrammaticWorkflow } from "../../src/tool-server/tools/programmatic-workflow";
import { writeWorkflowValueArtifact } from "@stanley2058/lilac-workflow/workflow-artifact-store";
import type { WorkflowProgressCardService } from "@stanley2058/lilac-workflow/workflow-progress-projector";
import { DurableWorkflowStore } from "@stanley2058/lilac-workflow/durable-workflow-store";
import { workflowStoreValue } from "../../../../packages/workflow/tests/workflow-store-test-helpers";
import { createWorkflowTestBlobStore } from "../../../../packages/workflow/tests/workflow-test-blob-store";
import { migratedWorkflowDb } from "../../../../packages/workflow/tests/helpers/migrated-workflow-db";

const blobStore = await createWorkflowTestBlobStore();

async function callValue(
  tool: ProgrammaticWorkflow,
  callableId: string,
  input: Record<string, unknown>,
  opts?: { context?: RequestContext },
): Promise<unknown> {
  return (await tool.call(callableId, input, opts)).unwrap();
}

const invocationSchema = z.object({
  runId: z.string(),
  state: z.literal("queued"),
  revisionId: z.string(),
  sourceSha256: z.string(),
  inputSchemaSha256: z.string(),
  resourcePolicySha256: z.string(),
  argsSha256: z.string(),
});

const createdProjectionFailureSchema = z.object({
  status: z.literal("error"),
  error: z.object({
    kind: z.literal("conflict"),
    code: z.literal("workflow_run_created_projection_failed"),
    message: z.string(),
    retryable: z.literal(false),
    details: z.object({ runId: z.string() }),
  }),
});

class ProjectionFailingRawBus implements RawBus {
  constructor(
    private readonly failedType: string,
    private readonly failure: unknown,
  ) {}

  async publish<TData>(message: Omit<Message<TData>, "id" | "ts">, _options: PublishOptions) {
    if (message.type === this.failedType) throw this.failure;
    return { id: "1-0", cursor: "1-0" };
  }

  async subscribe(_topic: string, _options: SubscriptionOptions, _handler: RawDeliveryHandler) {
    return Result.ok({
      done: Promise.resolve(Result.ok(undefined)),
      stop: async () => Result.ok(undefined),
    });
  }

  async fetch(_topic: string, _options: FetchOptions) {
    return { messages: [] };
  }

  async close() {}
}

function source() {
  return `import { defineWorkflow } from "@lilac/workflow";
export default defineWorkflow({
  name: "audit-routes",
  description: "Audit routes",
  input: { type: "object", required: ["directory"], properties: { directory: { type: "string" } } },
  resources: { agents: { maxConcurrent: 1, maxTotal: 2 }, waits: [] },
  async run({ args, agent }) { return agent(\`Audit \${args.directory}\`, { profile: "explore" }); },
});
`;
}

type WorkflowToolParams = ConstructorParameters<typeof ProgrammaticWorkflow>[0];

const auditRoutes = {
  scope: "project",
  name: "audit-routes",
  args: { directory: "src" },
};

const anonymousDiscordRequest = {
  requestId: "request-1",
  sessionId: "channel-1",
  requestClient: "discord",
  toolCallId: "tool-call-1",
};

const ownerDiscordRequest = {
  requestId: "request-1",
  sessionId: "channel-1",
  requestClient: "discord",
  serverOwnedRequest: true,
  requestInitiator: { platform: "discord", userId: "user-1" },
  requestInitiatorSessionId: "channel-1",
} satisfies RequestContext;

function discordProgressCards(
  ensureInitialCard: WorkflowProgressCardService["ensureInitialCard"] = async (runId) => ({
    platform: "discord",
    channelId: "channel-1",
    messageId: `card-${runId}`,
  }),
): WorkflowProgressCardService {
  return {
    resolveTarget: (platform) => (platform === "discord" ? platform : null),
    ensureInitialCard,
    requestProjection: () => {},
  };
}

describe("ProgrammaticWorkflow trusted auto-run", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function createRoot() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "lilac-programmatic-workflow-"));
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
    return root;
  }

  async function createWorkflowTool(
    options: {
      readonly params?: Partial<WorkflowToolParams>;
      readonly context?: RequestContext;
      readonly source?: string;
    } = {},
  ) {
    const root = await createRoot();
    const workspaceRoot = path.join(root, "workspace");
    const dataDir = path.join(root, "data");
    const dbPath = migratedWorkflowDb(path.join(root, "workflow.sqlite"));
    await fs.mkdir(workspaceRoot);
    const store = new DurableWorkflowStore(dbPath);
    const tool = new ProgrammaticWorkflow({ blobStore, dataDir, dbPath, ...options.params });
    cleanups.push(async () => {
      await tool.destroy();
      store.close();
    });
    const context: RequestContext = {
      cwd: workspaceRoot,
      safetyMode: "trusted",
      ...(options.context ?? ownerDiscordRequest),
    };
    await tool.init();
    await callValue(
      tool,
      "workflow.definition.save",
      { scope: "project", name: "audit-routes", source: options.source ?? source() },
      { context },
    );
    return { dataDir, dbPath, store, tool, context };
  }

  it("denies a definition that is a symlink", async () => {
    const root = await createRoot();
    const definitions = path.join(root, ".lilac", "workflows");
    await fs.mkdir(definitions, { recursive: true });
    await fs.writeFile(path.join(root, "outside.js"), source());
    await fs.symlink(path.join(root, "outside.js"), path.join(definitions, "linked.js"));
    const tool = new ProgrammaticWorkflow({
      blobStore,
      dataDir: path.join(root, "data"),
      dbPath: migratedWorkflowDb(path.join(root, "workflow.sqlite")),
    });
    cleanups.push(() => tool.destroy());
    await tool.init();

    expect(
      await tool.call(
        "workflow.definition.get",
        { scope: "project", name: "linked" },
        { context: { cwd: root, safetyMode: "trusted" } },
      ),
    ).toMatchObject({ status: "error", error: { kind: "denied", code: "workflow_denied" } });
  });

  it("reports an invalid agent profile as a usage error", async () => {
    const root = await createRoot();
    const definitions = path.join(root, ".lilac", "workflows");
    await fs.mkdir(definitions, { recursive: true });
    await fs.writeFile(
      path.join(definitions, "audit-routes.js"),
      source().replace('profile: "explore"', 'profile: "primary"'),
    );
    const tool = new ProgrammaticWorkflow({
      blobStore,
      dataDir: path.join(root, "data"),
      dbPath: migratedWorkflowDb(path.join(root, "workflow.sqlite")),
    });
    cleanups.push(() => tool.destroy());
    await tool.init();

    expect(
      await tool.call(
        "workflow.definition.validate",
        { scope: "project", name: "audit-routes" },
        { context: { cwd: root, safetyMode: "trusted" } },
      ),
    ).toMatchObject({
      status: "error",
      error: {
        kind: "usage",
        code: "workflow_usage",
        message: expect.stringContaining("must name a subagent permission profile"),
      },
    });
  });

  it("accepts equivalent native origin IDs for runs and scheduled triggers", async () => {
    const { tool, context } = await createWorkflowTool({
      params: {
        progressCards: {
          resolveTarget: (platform) => (platform === "native" ? "native" : null),
          ensureInitialCard: async (runId) => ({
            platform: "native",
            channelId: "thread",
            messageId: `card-${runId}`,
          }),
          requestProjection: () => {},
        },
      },
      context: {
        requestId: "native:thread:input",
        sessionId: "native:thread",
        requestClient: "native",
        serverOwnedRequest: true,
        requestInitiator: { platform: "native", userId: "owner" },
        requestInitiatorSessionId: "thread",
      },
    });
    const result = await callValue(tool, "workflow.run.trigger", auditRoutes, { context });
    const run = invocationSchema.parse(result);
    expect(
      await callValue(tool, "workflow.run.get", { runId: run.runId }, { context }),
    ).toMatchObject({
      run: {
        origin: { userId: "owner" },
        progressTarget: { platform: "native", channelId: "thread" },
      },
    });
    const scheduled = await tool.call(
      "workflow.trigger.create",
      {
        ...auditRoutes,
        schedule: { kind: "timestamp", at: Date.now() + 60_000 },
      },
      { context },
    );
    expect(scheduled.match({ ok: () => null, err: (error) => error })).toBeNull();
    const denied = await tool.call("workflow.run.trigger", auditRoutes, {
      context: { ...context, requestInitiatorSessionId: "another-thread" },
    });
    expect(denied).toMatchObject({ status: "error", error: { kind: "denied" } });
  });

  it("rejects explicit progress targets without a registered port before durable writes", async () => {
    const { dbPath, store, tool, context } = await createWorkflowTool({
      params: {
        progressCards: {
          resolveTarget: () => null,
          ensureInitialCard: async () => {
            throw new Error("unexpected progress card");
          },
          requestProjection: () => {},
        },
      },
    });
    await expect(
      tool.call(
        "workflow.run.trigger",
        {
          ...auditRoutes,
          progress: { client: "slack", sessionId: "channel-2" },
        },
        { context },
      ),
    ).resolves.toMatchObject({
      status: "error",
      error: {
        kind: "unavailable",
        message: expect.stringContaining("not registered with a progress port: slack"),
      },
    });
    await expect(
      tool.call(
        "workflow.trigger.create",
        {
          ...auditRoutes,
          schedule: { kind: "timestamp", at: 1_000 },
          progress: { client: "slack", sessionId: "channel-2" },
        },
        { context },
      ),
    ).resolves.toMatchObject({
      status: "error",
      error: {
        kind: "unavailable",
        message: expect.stringContaining("not registered with a progress port: slack"),
      },
    });
    await expect(
      tool.call(
        "workflow.run.trigger",
        {
          ...auditRoutes,
          progress: { requestOrigin: true },
        },
        { context },
      ),
    ).resolves.toMatchObject({
      status: "error",
      error: {
        kind: "unavailable",
        message: expect.stringContaining(
          "request-origin surface is not registered with a progress port: discord",
        ),
      },
    });

    expect(workflowStoreValue(store.listRuns())).toEqual([]);
    expect(workflowStoreValue(store.listTriggers())).toEqual([]);
    using db = new Database(dbPath, { readonly: true });
    expect(db.query("SELECT revision_id FROM workflow_revisions").all()).toEqual([]);
  });

  it("returns a nonretryable conflict when progress-card creation fails after commit", async () => {
    const { store, tool, context } = await createWorkflowTool({
      params: {
        progressCards: discordProgressCards(async () => {
          throw new Error("private progress failure");
        }),
      },
      context: anonymousDiscordRequest,
    });
    const failed = createdProjectionFailureSchema.parse(
      await tool.call("workflow.run.trigger", auditRoutes, { context }),
    );

    expect(failed.error.message).toContain("already exists");
    expect(failed.error.message).toContain("Inspect the durable run and reconcile");
    expect(failed.error.message).toContain("rather than blindly retrying");
    expect(failed.error.message).not.toContain("private progress failure");
    expect(workflowStoreValue(store.getRun(failed.error.details.runId))).toMatchObject({
      runId: failed.error.details.runId,
      state: "queued",
    });
  });

  it.each([lilacEventTypes.EvtWorkflowRunChanged, lilacEventTypes.EvtWorkflowProgressRequested])(
    "returns the created-run conflict when publishing %s fails",
    async (eventType) => {
      const { store, tool, context } = await createWorkflowTool({
        params: {
          bus: createLilacBus(
            new ProjectionFailingRawBus(eventType, new Error("private bus failure")),
          ),
        },
        context: { requestId: "request-1", toolCallId: "tool-call-1" },
      });
      const failed = createdProjectionFailureSchema.parse(
        await tool.call("workflow.run.trigger", auditRoutes, { context }),
      );

      expect(failed.error.message).not.toContain("private bus failure");
      expect(workflowStoreValue(store.getRun(failed.error.details.runId))).toMatchObject({
        runId: failed.error.details.runId,
        state: "queued",
      });
    },
  );

  it("keeps idempotent run identity when its accepted replay has no progress service", async () => {
    const {
      dataDir,
      store,
      tool: firstTool,
      context,
    } = await createWorkflowTool({
      params: { progressCards: discordProgressCards() },
      context: anonymousDiscordRequest,
    });
    const input = { ...auditRoutes, idempotencyKey: "stable-invocation" };
    const first = invocationSchema.parse(
      await callValue(firstTool, "workflow.run.trigger", input, { context }),
    );
    const successfulReplay = invocationSchema.parse(
      await callValue(firstTool, "workflow.run.trigger", input, { context }),
    );
    expect(successfulReplay.runId).toBe(first.runId);
    expect(workflowStoreValue(store.listRuns())).toHaveLength(1);
    await firstTool.destroy();

    const replayTool = new ProgrammaticWorkflow({ blobStore, dataDir, store });
    cleanups.push(() => replayTool.destroy());
    await replayTool.init();
    const failed = createdProjectionFailureSchema.parse(
      await replayTool.call("workflow.run.trigger", input, { context }),
    );
    expect(failed.error.details.runId).toBe(first.runId);
    expect(workflowStoreValue(store.listRuns())).toHaveLength(1);
    expect(workflowStoreValue(store.getRun(first.runId))).toMatchObject({
      runId: first.runId,
      progressTarget: { platform: "discord", channelId: "channel-1" },
    });
  });

  it("preserves Panic from post-commit progress projection", async () => {
    const { store, tool, context } = await createWorkflowTool({
      params: {
        progressCards: discordProgressCards(async () => {
          throw new Panic({ message: "progress projection invariant failed" });
        }),
      },
      context: anonymousDiscordRequest,
    });
    await expect(
      tool.call("workflow.run.trigger", auditRoutes, { context }),
    ).rejects.toBeInstanceOf(Panic);
    expect(workflowStoreValue(store.listRuns())).toHaveLength(1);
  });

  it("immediately queues authenticated trusted invocations", async () => {
    const cards: string[] = [];
    const { tool, context } = await createWorkflowTool({
      params: {
        now: () => 100,
        progressCards: {
          resolveTarget: (platform) =>
            platform === "discord" || platform === "github" ? platform : null,
          ensureInitialCard: async (runId) => {
            cards.push(runId);
            return { platform: "discord", channelId: "channel-1", messageId: `card-${runId}` };
          },
          requestProjection: () => {},
        },
      },
      context: { ...ownerDiscordRequest, toolCallId: "tool-call-1" },
    });
    const crossTarget = invocationSchema.parse(
      await callValue(
        tool,
        "workflow.run.trigger",
        {
          ...auditRoutes,
          progress: { client: "github", sessionId: "octo/repo#1" },
          idempotencyKey: "cross-target",
        },
        { context },
      ),
    );
    expect(
      await callValue(tool, "workflow.run.get", { runId: crossTarget.runId }, { context }),
    ).toMatchObject({
      run: {
        origin: { client: "discord", sessionId: "channel-1", userId: "user-1" },
        progressTarget: { platform: "github", channelId: "octo/repo#1" },
      },
    });
    await expect(
      tool.call("workflow.run.trigger", auditRoutes, {
        context: {
          ...context,
          requestInitiator: { platform: "github", userId: "user-1" },
        },
      }),
    ).resolves.toMatchObject({
      status: "error",
      error: {
        kind: "denied",
        message: expect.stringContaining(
          "authenticated identity does not match the request origin",
        ),
      },
    });
    const first = invocationSchema.parse(
      await callValue(tool, "workflow.run.trigger", auditRoutes, { context }),
    );
    expect(first.state).toBe("queued");
    expect(cards).toEqual([crossTarget.runId, first.runId]);
    const fetched = await callValue(tool, "workflow.run.get", { runId: first.runId }, { context });
    expect(fetched).toMatchObject({
      run: {
        runId: first.runId,
        state: "queued",
        origin: { client: "discord", sessionId: "channel-1", userId: "user-1" },
      },
    });
    await expect(tool.call("workflow.run.list", { limit: 0 }, { context })).resolves.toMatchObject({
      status: "error",
      error: { kind: "usage" },
    });
  });

  it("returns sensitive-workflow results while redacting sensitive inputs", async () => {
    const { store, tool, context } = await createWorkflowTool({
      params: { now: () => 100, progressCards: discordProgressCards() },
      source: source()
        .replace('required: ["directory"]', 'required: ["directory", "token"]')
        .replace(
          'properties: { directory: { type: "string" } }',
          'properties: { directory: { type: "string" }, token: { type: "string", sensitive: true } }',
        ),
    });
    const invocation = invocationSchema.parse(
      await callValue(
        tool,
        "workflow.run.trigger",
        {
          scope: "project",
          name: "audit-routes",
          args: { directory: "src", token: "super-secret" },
        },
        { context },
      ),
    );
    expect(
      store.tryClaimRun({ runId: invocation.runId, claimerId: "worker-1", now: 101 }),
    ).not.toBeNull();
    const artifact = await writeWorkflowValueArtifact({
      blobStore,
      workflowStore: store,
      value: "unrestricted result",
      maxBytes: 1_048_576,
    });
    if (artifact.status === "error") throw artifact.error;
    expect(
      store.terminalizeRun({
        runId: invocation.runId,
        from: "running",
        to: "succeeded",
        ownerId: "worker-1",
        now: 102,
        detail: "unrestricted detail",
        result: null,
        resultArtifact: artifact.value,
      }),
    ).toBe(true);

    const fetched = await callValue(
      tool,
      "workflow.run.get",
      { runId: invocation.runId, includeResultArtifact: true },
      { context },
    );
    expect(fetched).toMatchObject({
      run: {
        args: { directory: "src", token: "<redacted>" },
        terminalDetail: "unrestricted detail",
      },
      resultArtifact: "unrestricted result",
    });
    expect(JSON.stringify(fetched)).not.toContain("super-secret");

    const inlineInvocation = invocationSchema.parse(
      await callValue(
        tool,
        "workflow.run.trigger",
        {
          scope: "project",
          name: "audit-routes",
          args: { directory: "src", token: "another-secret" },
        },
        { context },
      ),
    );
    expect(
      store.tryClaimRun({ runId: inlineInvocation.runId, claimerId: "worker-2", now: 103 }),
    ).not.toBeNull();
    expect(
      store.terminalizeRun({
        runId: inlineInvocation.runId,
        from: "running",
        to: "succeeded",
        ownerId: "worker-2",
        now: 104,
        detail: "inline detail",
        result: "inline unrestricted result",
        resultArtifact: null,
      }),
    ).toBe(true);
    const inlineFetched = await callValue(
      tool,
      "workflow.run.get",
      { runId: inlineInvocation.runId },
      { context },
    );
    expect(inlineFetched).toMatchObject({
      run: {
        args: { directory: "src", token: "<redacted>" },
        result: "inline unrestricted result",
        terminalDetail: "inline detail",
      },
    });
    expect(JSON.stringify(inlineFetched)).not.toContain("another-secret");
  });

  it("pins the trigger snapshot without using origin identity as an invocation gate", async () => {
    const { tool, context } = await createWorkflowTool({
      params: { now: () => 100 },
      context: { ...ownerDiscordRequest, toolCallId: "trigger-call" },
    });
    const created = z
      .object({
        trigger: z.object({
          triggerId: z.string(),
          revisionId: z.string(),
          origin: z.object({ userId: z.literal("user-1") }),
        }),
        sourceSha256: z.string(),
      })
      .parse(
        await callValue(
          tool,
          "workflow.trigger.create",
          {
            ...auditRoutes,
            schedule: { kind: "timestamp", at: 1_000 },
          },
          { context },
        ),
      );
    expect(created.trigger.revisionId).toBeTruthy();
    expect(created.sourceSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(
      await callValue(
        tool,
        "workflow.trigger.get",
        { triggerId: created.trigger.triggerId },
        {
          context: {
            ...context,
            requestInitiator: { platform: "discord", userId: "other-user" },
          },
        },
      ),
    ).toMatchObject({ trigger: { triggerId: created.trigger.triggerId } });
  });

  it("lets an ordinary workflow child admit runs up to the global cap and returns capacity as an error", async () => {
    const { tool, context } = await createWorkflowTool({
      params: { getMaxActiveRuns: () => 1 },
      context: {
        requestId: "workflow-child-request",
        sessionId: "workflow:parent:operation",
        requestClient: "unknown",
        safetyMode: "restricted",
        serverOwnedRequest: false,
        subagentProfile: "general",
        controlCapability: "ordinary-workflow-control-capability",
        toolCallId: "child-trigger-1",
      },
    });
    const accepted = invocationSchema.parse(
      await callValue(tool, "workflow.run.trigger", auditRoutes, { context }),
    );
    expect(accepted.state).toBe("queued");

    const rejected = await tool.call(
      "workflow.run.trigger",
      { scope: "project", name: "audit-routes", args: { directory: "tests" } },
      { context: { ...context, toolCallId: "child-trigger-2" } },
    );
    expect(rejected).toMatchObject({
      status: "error",
      error: {
        kind: "unavailable",
        code: "workflow_capacity_exceeded",
        message:
          "Global workflow capacity is full (1/1 active runs). Wait for a workflow to finish or cancel one, then retry with the same idempotency key.",
        retryable: true,
        details: { activeRuns: 1, limit: 1 },
      },
    });
    expect(await callValue(tool, "workflow.run.list", {}, { context })).toMatchObject({
      runs: [{ runId: accepted.runId }],
    });
  });
});
