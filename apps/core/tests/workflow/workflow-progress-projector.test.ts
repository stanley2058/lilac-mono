import {
  createRealCoreBusFixture,
  withBusDeadline,
} from "../../../../packages/request-delivery/tests/helpers/real-core-bus";
import { normalizeWorkflowResourcePolicy } from "../../../../packages/workflow/tests/workflow-store-test-helpers";
import { Database } from "bun:sqlite";
import { describe, expect, it, spyOn } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createLilacBus,
  lilacEventTypes,
  type FetchOptions,
  type Message,
  type PublishOptions,
  type RawBus,
  type RawDeliveryAction,
  type SubscriptionOptions,
} from "@stanley2058/lilac-event-bus";
import { Panic, Result } from "better-result";
import {
  subscribeForTest,
  type TestRawMessageHandler,
} from "../../../../packages/event-bus/tests/helpers/result-raw-bus";
import { workflowArtifactReferenceForTest } from "../../../../packages/workflow/tests/workflow-test-blob-store";
import {
  SurfaceMessageNotFound,
  SurfaceOperationPartiallyCompleted,
  SurfaceOperationUnsupported,
  SurfacePermissionDenied,
  SurfaceRateLimited,
  SurfaceUnavailable,
  type FindCardOptions,
  type PostedCard,
  type SurfaceOperationError,
} from "@stanley2058/lilac-surface-contracts/adapter";
import { createDiscordWorkflowProgressPort } from "@stanley2058/lilac-surface-discord/discord-runtime-descriptor";
import { discordSurfaceProtocol } from "@stanley2058/lilac-surface-contracts/discord/discord-surface-protocol";
import { createGithubWorkflowProgressPort } from "@stanley2058/lilac-surface-github/github-runtime-descriptor";
import { githubSurfaceProtocol } from "@stanley2058/lilac-surface-contracts/github/github-surface-protocol";
import type {
  RegisteredSurfacePlatform,
  RegisteredSurfaceWorkflowProgressRegistration,
  SurfaceProtocolResolver,
} from "@stanley2058/lilac-surface-contracts/runtime-descriptor";
import type {
  ContentOpts,
  MsgRef,
  SendOpts,
  SessionRef,
  SurfaceMessage,
} from "@stanley2058/lilac-surface-contracts/types";
import { SurfaceAdapterStub } from "../../../../packages/surface-contracts/tests/helpers/surface-adapter-stub";
import {
  DurableWorkflowSqliteDriverFailure,
  DurableWorkflowStore,
} from "@stanley2058/lilac-workflow/durable-workflow-store";
import { startWorkflowActionResolver as startWorkflowActionResolverProduction } from "@stanley2058/lilac-workflow/workflow-action-resolver";
import { sha256 } from "@stanley2058/lilac-workflow/workflow-definition";
import type { WorkflowSurfaceBinding } from "@stanley2058/lilac-workflow/workflow-domain";
import { WorkflowProgressProjector } from "@stanley2058/lilac-workflow/workflow-progress-projector";
import { migratedWorkflowDb } from "../../../../packages/workflow/tests/helpers/migrated-workflow-db";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

const TEST_SURFACE_PROTOCOL_RESOLVER: SurfaceProtocolResolver = {
  resolve: (platform) => {
    switch (platform) {
      case "discord":
        return { platform, protocol: discordSurfaceProtocol };
      case "github":
        return { platform, protocol: githubSurfaceProtocol };
      default:
        return null;
    }
  },
};

function startWorkflowActionResolver(
  input: Omit<Parameters<typeof startWorkflowActionResolverProduction>[0], "reportFatalError">,
) {
  return startWorkflowActionResolverProduction({
    reportFatalError: (error) => {
      throw error;
    },
    ...input,
    surfaceProtocolResolver: input.surfaceProtocolResolver ?? TEST_SURFACE_PROTOCOL_RESOLVER,
  });
}

type WorkflowProgressProjectorTestInput = Omit<
  ConstructorParameters<typeof WorkflowProgressProjector>[0],
  "reportFatalError"
> &
  Partial<Pick<ConstructorParameters<typeof WorkflowProgressProjector>[0], "reportFatalError">>;

function createWorkflowProgressProjectorForTest(input: WorkflowProgressProjectorTestInput) {
  return new WorkflowProgressProjector({
    reportFatalError: (error) => {
      throw error;
    },
    ...input,
  });
}
class CapturingRawBus implements RawBus {
  readonly subscribe = subscribeForTest;
  readonly publishedOutboxIds: string[] = [];
  commits = 0;
  onCommit: (() => void) | null = null;
  outboxPublicationFailure: Error | null = null;
  private sequence = 0;
  private readonly subscriptions: Array<{
    topic: string;
    handler: TestRawMessageHandler;
  }> = [];
  async publish<TData>(message: Omit<Message<TData>, "id" | "ts">, options: PublishOptions) {
    const outboxId = options.headers?.["workflow_outbox_id"];
    if (outboxId && this.outboxPublicationFailure) throw this.outboxPublicationFailure;
    if (outboxId) this.publishedOutboxIds.push(outboxId);
    const id = `${++this.sequence}-0`;
    const stored: Message<unknown> = { ...message, id, ts: Date.now() };
    for (const subscription of this.subscriptions) {
      if (subscription.topic !== message.topic) continue;
      await subscription.handler(stored, id);
    }
    return { id, cursor: id };
  }
  async openTestSubscription(
    topic: string,
    _options: SubscriptionOptions,
    handler: TestRawMessageHandler,
  ) {
    const subscription = { topic, handler };
    this.subscriptions.push(subscription);
    return {
      stop: async () => {
        const index = this.subscriptions.indexOf(subscription);
        if (index >= 0) this.subscriptions.splice(index, 1);
      },
    };
  }
  onTestDeliveryAction(action: RawDeliveryAction): void {
    if (action.disposition !== "commit" && action.disposition !== "dead-letter") return;
    this.commits += 1;
    this.onCommit?.();
  }
  async fetch(_topic: string, _options: FetchOptions) {
    return { messages: [] };
  }
  async close() {}
}
class ProjectionAdapter extends SurfaceAdapterStub {
  readonly contents: ContentOpts[] = [];
  readonly messages = new Map<string, SurfaceMessage>();
  readonly cardKeys: Array<string | undefined> = [];
  readonly cardKeysSince: Array<number | undefined> = [];
  readonly sent: ContentOpts[] = [];
  sends = 0;
  edits = 0;
  reads = 0;
  failNextEditNotFound = false;
  partialNextSend = false;
  sendFailure: SurfaceOperationError | null = null;
  editOperationFailure: SurfaceOperationError | null = null;
  constructor(readonly platform: "discord" | "github" = "discord") {
    super();
  }
  override async sendMsg(session: SessionRef, content: ContentOpts, opts?: SendOpts) {
    this.cardKeys.push(opts?.cardKey);
    this.cardKeysSince.push(opts?.cardKeySince);
    this.sent.push(content);
    if (this.sendFailure) return Result.err(this.sendFailure);
    if (this.partialNextSend) {
      this.partialNextSend = false;
      this.contents.push(content);
      const ref: MsgRef =
        this.platform === "discord"
          ? { platform: "discord", channelId: session.channelId, messageId: "partial-card" }
          : { platform: "github", channelId: session.channelId, messageId: "partial-card" };
      this.messages.set(ref.messageId, {
        ref,
        session,
        userId: "bot",
        text: content.text ?? "",
        ts: Date.now(),
      });
      return Result.err(
        new SurfaceOperationPartiallyCompleted({
          platform: this.platform,
          operation: "send-message",
          created: ref,
          message: "message created before controls failed",
        }),
      );
    }
    this.sends += 1;
    this.contents.push(content);
    const ref: MsgRef =
      this.platform === "discord"
        ? { platform: "discord", channelId: session.channelId, messageId: `card-${this.sends}` }
        : { platform: "github", channelId: session.channelId, messageId: `card-${this.sends}` };
    this.messages.set(ref.messageId, {
      ref,
      session,
      userId: "bot",
      text: content.text ?? "",
      ts: Date.now(),
    });
    return Result.ok(ref);
  }
  /** The messages that Core has not heard of. */
  readonly posted: PostedCard[] = [];
  searches = 0;
  searchFailure: SurfaceOperationError | null = null;
  searchedFor: Array<string | undefined> = [];
  async findCard(session: SessionRef, { requestId, isCard }: FindCardOptions) {
    this.searches += 1;
    this.searchedFor.push(requestId);
    if (this.searchFailure) return Result.err(this.searchFailure);
    const card = this.posted.find(isCard);
    if (!card) return Result.ok(null);
    const ref = {
      platform: "discord",
      channelId: session.channelId,
      messageId: card.messageId,
    } as const;
    this.messages.set(card.messageId, { ref, session, userId: "bot", text: card.text, ts: 0 });
    return Result.ok(ref);
  }
  override async readMsg(ref: MsgRef) {
    this.reads += 1;
    return Result.ok(this.messages.get(ref.messageId) ?? null);
  }
  override async editMsg(ref: MsgRef, content: ContentOpts) {
    if (this.editOperationFailure) return Result.err(this.editOperationFailure);
    if (this.failNextEditNotFound) {
      this.failNextEditNotFound = false;
      this.messages.delete(ref.messageId);
      return Result.err(
        new SurfaceMessageNotFound({
          platform: this.platform,
          operation: "edit-message",
          message: "missing",
        }),
      );
    }
    const current = this.messages.get(ref.messageId);
    if (!current)
      return Result.err(
        new SurfaceMessageNotFound({
          platform: this.platform,
          operation: "edit-message",
          message: "missing",
        }),
      );
    this.edits += 1;
    this.contents.push(content);
    this.messages.set(ref.messageId, { ...current, text: content.text ?? "" });
    return Result.ok(undefined);
  }
}
class BlockingProjectionAdapter extends ProjectionAdapter {
  private releaseSend: (() => void) | null = null;
  private resolveSendStarted: () => void = () => {};
  readonly sendStarted = new Promise<void>((resolve) => {
    this.resolveSendStarted = resolve;
  });
  release(): void {
    this.releaseSend?.();
  }
  override async sendMsg(session: SessionRef, content: ContentOpts, options?: SendOpts) {
    this.resolveSendStarted();
    await new Promise<void>((resolve) => {
      this.releaseSend = resolve;
    });
    return await super.sendMsg(session, content, options);
  }
}
class LateBlockingProjectionAdapter extends ProjectionAdapter {
  private readonly releaseLateSend = Promise.withResolvers<void>();
  private readonly lateSendStartedResolver = Promise.withResolvers<void>();
  readonly lateSendStarted = this.lateSendStartedResolver.promise;

  release(): void {
    this.releaseLateSend.resolve();
  }

  override async sendMsg(session: SessionRef, content: ContentOpts, options?: SendOpts) {
    if (session.channelId === "late-channel") {
      this.lateSendStartedResolver.resolve();
      await this.releaseLateSend.promise;
    }
    return await super.sendMsg(session, content, options);
  }
}
class ReconciliationFailureStore extends DurableWorkflowStore {
  listCalls = 0;

  constructor(
    dbPath: string,
    private readonly failures: ReadonlyMap<number, unknown>,
    private readonly onListCall?: (call: number) => void,
  ) {
    super(dbPath);
  }

  override listRunsNeedingProjectionReconciliation(
    options?: Parameters<DurableWorkflowStore["listRunsNeedingProjectionReconciliation"]>[0],
  ) {
    this.listCalls += 1;
    this.onListCall?.(this.listCalls);
    const failure = this.failures.get(this.listCalls);
    if (failure !== undefined) throw failure;
    return super.listRunsNeedingProjectionReconciliation(options);
  }
}
function projectionPorts(
  adapter: ProjectionAdapter,
): Map<RegisteredSurfacePlatform, RegisteredSurfaceWorkflowProgressRegistration> {
  const ports = new Map<RegisteredSurfacePlatform, RegisteredSurfaceWorkflowProgressRegistration>();
  if (adapter.platform === "discord") {
    ports.set("discord", {
      platform: "discord",
      protocol: discordSurfaceProtocol,
      port: createDiscordWorkflowProgressPort(adapter),
    });
  } else {
    ports.set("github", {
      platform: "github",
      protocol: githubSurfaceProtocol,
      port: createGithubWorkflowProgressPort(adapter),
    });
  }
  return ports;
}
function combinedProjectionPorts(
  ...adapters: readonly ProjectionAdapter[]
): Map<RegisteredSurfacePlatform, RegisteredSurfaceWorkflowProgressRegistration> {
  const ports = new Map<RegisteredSurfacePlatform, RegisteredSurfaceWorkflowProgressRegistration>();
  for (const adapter of adapters) {
    for (const [platform, port] of projectionPorts(adapter)) ports.set(platform, port);
  }
  return ports;
}
function createInvocation(
  store: DurableWorkflowStore,
  {
    hasProgressTarget = true,
    platform = "discord",
    targetChannelId = "channel-1",
    origin,
    runId = "run-1",
  }: {
    readonly hasProgressTarget?: boolean;
    readonly platform?: "discord" | "github";
    readonly targetChannelId?: string;
    readonly origin?: { readonly platform: "discord" | "github"; readonly sessionId: string };
    readonly runId?: string;
  } = {},
): void {
  const invocationOrigin = origin ?? { platform, sessionId: "channel-1" };
  store.createInvocation({
    revision: {
      revisionId: "revision-1",
      canonicalProjectId: "project-1",
      canonicalWorkspaceRoot: "/workspace",
      scope: "project",
      normalizedPath: "audit.js",
      name: "audit",
      snapshotArtifact: workflowArtifactReferenceForTest(`workflow-source:${HASH_A}`),
      sourceSha256: HASH_A,
      inputSchemaSha256: HASH_B,
      resourcePolicySha256: "c".repeat(64),
      metadata: { name: "audit", description: "Audit routes" },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: { directory: { type: "string" }, token: { type: "string", sensitive: true } },
      },
      resources: normalizeWorkflowResourcePolicy({
        agents: { maxConcurrent: 2, maxTotal: 8 },
        maxNestingDepth: 4,
        operationIdleTimeoutMs: 10000,
        waits: [],
      }),
      limits: {
        maxSourceBytes: 100000,
        maxInputBytes: 10000,
        maxOperationOutputBytes: 10000,
        maxResultBytes: 10000,
      },
      runtimeVersion: "lilac-workflow-js-v4",
      createdAt: 10,
    },
    run: {
      runId,
      revisionId: "revision-1",
      state: "queued",
      inputSchemaSnapshot: {
        type: "object",
        additionalProperties: false,
        properties: { directory: { type: "string" }, token: { type: "string", sensitive: true } },
      },
      args: { directory: "src", token: "secret" },
      argsSha256: "d".repeat(64),
      origin: {
        requestId: `${invocationOrigin.platform}:${invocationOrigin.sessionId}:origin-1`,
        sessionId: invocationOrigin.sessionId,
        client: invocationOrigin.platform,
        userId: "user-1",
        projectCwd: "/workspace",
      },
      completionTarget: { kind: "durable_surface" },
      progressTarget: hasProgressTarget
        ? { platform, channelId: targetChannelId, replyToMessageId: "origin-1" }
        : null,
      terminalDetail: null,
      result: null,
      resultArtifact: null,
      claimedBy: null,
      claimedAt: null,
      createdAt: 10,
      startedAt: null,
      updatedAt: 10,
      terminalAt: null,
    },
    maxActiveRuns: 2_000,
  });
}
function actionToken(adapter: ProjectionAdapter, label: string): string {
  const token = adapter.contents
    .at(-1)
    ?.actions?.find((action) => action.label === label)?.actionId;
  if (!token) throw new Error(`Missing ${label} action`);
  return token;
}
function actionLabels(adapter: ProjectionAdapter) {
  return adapter.contents.at(-1)?.actions?.map((action) => action.label);
}
function appliedSurfaceActionStatus(
  result: ReturnType<DurableWorkflowStore["applySurfaceAction"]>,
): string {
  expect(result.status).toBe("ok");
  if (result.status === "error") throw result.error;
  return result.value.status;
}
function tempDbPath(label: string): string {
  return join(tmpdir(), `${label}-${crypto.randomUUID()}.sqlite`);
}

class FakeProjectionScheduler {
  private tasks: Array<{
    at: number;
    callback: () => void;
    cancelled: boolean;
  }> = [];
  private readonly scheduleObservers = new Map<number, Set<() => void>>();

  constructor(readonly clock: { now: number }) {}

  readonly scheduleTimeout = (callback: () => void, delayMs: number) => {
    const task = { at: this.clock.now + delayMs, callback, cancelled: false };
    this.tasks.push(task);
    const observers = this.scheduleObservers.get(task.at);
    if (observers) {
      this.scheduleObservers.delete(task.at);
      for (const resolve of observers) resolve();
    }
    return { cancel: () => (task.cancelled = true) };
  };

  whenScheduledAt(at: number): Promise<void> {
    if (this.tasks.some((task) => !task.cancelled && task.at === at)) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const observers = this.scheduleObservers.get(at) ?? new Set<() => void>();
      observers.add(resolve);
      this.scheduleObservers.set(at, observers);
    });
  }

  scheduledTimes(): number[] {
    return this.tasks
      .filter((task) => !task.cancelled)
      .map((task) => task.at)
      .sort((left, right) => left - right);
  }

  allScheduledTimes(): number[] {
    return this.tasks.map((task) => task.at);
  }

  advanceTo(now: number): void {
    this.clock.now = now;
    const due = this.tasks.filter((task) => !task.cancelled && task.at <= now);
    for (const task of due) {
      task.cancelled = true;
      task.callback();
    }
  }
}
type ProjectorFixtureOptions = Partial<
  Omit<WorkflowProgressProjectorTestInput, "bus" | "store">
> & { readonly adapter?: ProjectionAdapter };

function createProjectorFixture(options?: ProjectorFixtureOptions): ProjectorFixture;
function createProjectorFixture<TStore extends DurableWorkflowStore>(
  options: ProjectorFixtureOptions,
  openStore: (dbPath: string) => TStore,
): ProjectorFixture<TStore>;
function createProjectorFixture(
  options: ProjectorFixtureOptions = {},
  openStore: (dbPath: string) => DurableWorkflowStore = (dbPath) =>
    new DurableWorkflowStore(dbPath),
): ProjectorFixture {
  const { adapter = new ProjectionAdapter(), ...projectorInput } = options;
  const dbPath = tempDbPath("workflow-projector");
  const store = openStore(migratedWorkflowDb(dbPath));
  const raw = new CapturingRawBus();
  const bus = createLilacBus(raw);
  const projector = createWorkflowProgressProjectorForTest({
    ports: projectionPorts(adapter),
    subscriptionId: "projector-test",
    ...projectorInput,
    bus,
    store,
  });
  return {
    dbPath,
    store,
    adapter,
    raw,
    bus,
    projector,
    async [Symbol.asyncDispose]() {
      await projector.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    },
  };
}
interface ProjectorFixture<
  TStore extends DurableWorkflowStore = DurableWorkflowStore,
> extends AsyncDisposable {
  readonly dbPath: string;
  readonly store: TStore;
  readonly adapter: ProjectionAdapter;
  readonly raw: CapturingRawBus;
  readonly bus: ReturnType<typeof createLilacBus>;
  readonly projector: WorkflowProgressProjector;
}
describe("WorkflowProgressProjector", () => {
  it("ignores event projection for a null target and rejects explicit card creation", async () => {
    const clock = { now: 100 };
    const scheduler = new FakeProjectionScheduler(clock);
    await using fixture = createProjectorFixture({
      now: () => clock.now,
      scheduleTimeout: scheduler.scheduleTimeout,
      coalesceMs: 0,
      minEditIntervalMs: 0,
    });
    const { store, adapter, projector } = fixture;
    createInvocation(store, { hasProgressTarget: false });
    projector.requestProjection("run-1");
    expect(scheduler.scheduledTimes()).toEqual([100]);
    scheduler.advanceTo(100);
    await expect(projector.ensureInitialCard("run-1")).rejects.toThrow(
      "has no supported durable progress target",
    );
    expect(store.getSurfaceBinding("run-1").unwrap()).toBeNull();
    expect(adapter.sends).toBe(0);
  });
  it("creates one durable binding and skips unchanged edits by rendered hash", async () => {
    await using fixture = createProjectorFixture({ now: () => 20 });
    const { store, adapter, projector } = fixture;
    createInvocation(store);
    const first = await projector.ensureInitialCard("run-1");
    const binding = store.getSurfaceBinding("run-1").unwrap();
    expect(binding?.messageRef).toEqual(first);
    expect(binding?.lastRenderedSha256).toHaveLength(64);
    expect(adapter.contents[0]?.text).toContain("## audit\nAudit routes\n\n**Queued**");
    await projector.ensureInitialCard("run-1");
    expect(adapter.sends).toBe(1);
    expect(adapter.edits).toBe(0);
    expect(store.listSurfaceBindings().unwrap()).toHaveLength(1);
  });
  it.each([
    { refused: "upsertSurfaceBinding", dueAgain: null },
    { refused: "commitSurfaceProjection", dueAgain: 0 },
    { refused: "getRun", dueAgain: null },
  ] as const)("draws the card of an ended run after the store refused $refused", async (row) => {
    const clock = { now: 100 };
    const scheduler = new FakeProjectionScheduler(clock);
    const adapter = new ProjectionAdapter();
    await using fixture = createProjectorFixture({
      adapter,
      now: () => clock.now,
      scheduleTimeout: scheduler.scheduleTimeout,
      coalesceMs: 0,
      minEditIntervalMs: 0,
    });
    const { store, projector } = fixture;
    createInvocation(store);
    store.cancelRunAndChildren({ runId: "run-1", now: 50, detail: "Cancelled" });
    const full = new DurableWorkflowSqliteDriverFailure({ code: "SQLITE_FULL", message: "full" });
    const refused = spyOn(store, row.refused).mockImplementation(() => {
      if (row.refused === "getRun") return Result.err(full);
      throw full;
    });
    projector.requestProjection("run-1");
    scheduler.advanceTo(100);
    await scheduler.whenScheduledAt(1_100);
    scheduler.advanceTo(1_100);
    await scheduler.whenScheduledAt(3_100);
    refused.mockRestore();
    expect(store.getSurfaceBinding("run-1").unwrap()?.messageRef ?? null).toBeNull();

    scheduler.advanceTo(3_100);
    await projector.stop();

    expect(store.getSurfaceBinding("run-1").unwrap()).toMatchObject({
      messageRef: { platform: "discord" },
      nextAttemptAt: row.dueAgain,
    });
    expect(new Set(adapter.cardKeys).size).toBe(1);
  });
  it("coalesces repeated wakeups into one changed-state edit", async () => {
    const adapter = new ProjectionAdapter();
    const edited = Promise.withResolvers<void>();
    const original = adapter.editMsg.bind(adapter);
    spyOn(adapter, "editMsg").mockImplementation(async (...args) => {
      const result = await original(...args);
      edited.resolve();
      return result;
    });
    const clock = { now: 100 };
    const scheduler = new FakeProjectionScheduler(clock);
    await using fixture = createProjectorFixture({
      adapter,
      now: () => clock.now,
      scheduleTimeout: scheduler.scheduleTimeout,
      coalesceMs: 5,
      minEditIntervalMs: 0,
    });
    const { store, projector } = fixture;
    createInvocation(store);
    await projector.ensureInitialCard("run-1");
    expect(store.tryClaimRun({ runId: "run-1", claimerId: "engine", now: 101 })?.state).toBe(
      "running",
    );
    projector.requestProjection("run-1");
    projector.requestProjection("run-1");
    expect(scheduler.scheduledTimes().filter((at) => at === 105)).toHaveLength(1);
    scheduler.advanceTo(105);
    await edited.promise;
    expect(adapter.edits).toBe(1);
    expect(adapter.contents.at(-1)?.text).toContain("**Running**");
  });
  it("schedules an event projection before transport commit", async () => {
    await using fixture = createProjectorFixture({ coalesceMs: 1_000_000 });
    const { store, raw, bus, projector } = fixture;
    const order: string[] = [];
    const requestProjection = projector.requestProjection.bind(projector);
    spyOn(projector, "requestProjection").mockImplementation((runId) => {
      order.push("schedule");
      requestProjection(runId);
    });
    raw.onCommit = () => order.push("commit");
    createInvocation(store);
    await projector.start();
    order.length = 0;
    await bus.publish(lilacEventTypes.EvtWorkflowProgressRequested, {
      runId: "run-1",
      revisionId: "revision-1",
      reason: "reconcile",
      ts: 20,
    });
    expect(order).toEqual(["schedule", "commit"]);
  });
  it("reconciles targeted runs at startup and recreates a missing bound card", async () => {
    const dbPath = tempDbPath("workflow-startup-reconcile");
    let store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const adapter = new ProjectionAdapter();
    const bus = createLilacBus(new CapturingRawBus());
    let projector = createWorkflowProgressProjectorForTest({
      bus,
      store,
      ports: projectionPorts(adapter),
      subscriptionId: "startup-first",
      now: () => 20,
    });
    try {
      createInvocation(store);
      await projector.start();
      expect(adapter.sends).toBe(1);
      const firstRef = store.getSurfaceBinding("run-1").unwrap()?.messageRef;
      if (!firstRef) throw new Error("Missing startup binding");
      await projector.stop();
      store.close();
      adapter.messages.delete(firstRef.messageId);
      store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
      projector = createWorkflowProgressProjectorForTest({
        bus,
        store,
        ports: projectionPorts(adapter),
        subscriptionId: "startup-second",
        now: () => 30,
      });
      await projector.start();
      expect(adapter.reads).toBe(1);
      expect(adapter.sends).toBe(2);
      expect(store.getSurfaceBinding("run-1").unwrap()?.messageRef?.messageId).toBe("card-2");
    } finally {
      await projector.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("bounds startup reconciliation and owns the later keyset drain through stop", async () => {
    const failedPage = Promise.withResolvers<void>();
    const adapter = new LateBlockingProjectionAdapter();
    const clock = { now: 20 };
    const scheduler = new FakeProjectionScheduler(clock);
    await using fixture = createProjectorFixture(
      {
        adapter,
        reconciliationBatchSize: 3,
        now: () => clock.now,
        scheduleTimeout: scheduler.scheduleTimeout,
      },
      (dbPath) =>
        new ReconciliationFailureStore(
          dbPath,
          new Map([[2, new Error("transient reconciliation read failure")]]),
          (call) => {
            if (call === 2) failedPage.resolve();
          },
        ),
    );
    const { store, projector } = fixture;
    let stopping: Promise<void> | undefined;
    try {
      for (let index = 0; index < 3; index += 1) {
        createInvocation(store, {
          platform: "discord",
          targetChannelId: "early-channel",
          origin: { platform: "discord", sessionId: "channel-1" },
          runId: `run-${index.toString().padStart(4, "0")}`,
        });
      }
      createInvocation(store, {
        platform: "discord",
        targetChannelId: "late-channel",
        origin: { platform: "discord", sessionId: "channel-1" },
        runId: "run-0003",
      });
      store.upsertSurfaceBinding({
        runId: "run-0003",
        target: {
          platform: "discord",
          channelId: "late-channel",
          replyToMessageId: "origin-1",
        },
        messageRef: null,
        lastRenderedSha256: null,
        lastError: "old permanent gate",
        retryCount: 0,
        nextAttemptAt: null,
        permanentFailure: {
          operation: "send",
          reason: "unsupported",
          configurationRevision: "old-discord-contract",
          message: "old permanent gate",
          failedAt: 10,
        },
        createdAt: 10,
        updatedAt: 10,
      });

      let startReturned = false;
      const starting = projector.start().then(() => {
        startReturned = true;
      });
      await failedPage.promise;
      await scheduler.whenScheduledAt(1_020);

      expect(startReturned).toBe(true);
      expect(store.listCalls).toBe(2);
      scheduler.advanceTo(1_020);
      await adapter.lateSendStarted;

      await starting;
      expect(adapter.sends).toBe(3);

      stopping = projector.stop();
      expect(
        await Promise.race([
          stopping.then(() => "stopped" as const),
          Promise.resolve("pending" as const),
        ]),
      ).toBe("pending");
      adapter.release();
      await stopping;

      expect(adapter.sends).toBe(4);
      expect(store.listCalls).toBe(3);
      expect(store.getSurfaceBinding("run-0003").unwrap()).toMatchObject({
        messageRef: { channelId: "late-channel" },
        permanentFailure: null,
      });
    } finally {
      adapter.release();
      await stopping;
    }
  });
  it("backs off repeated reconciliation failures and eventually completes", async () => {
    const adapter = new ProjectionAdapter();
    const sent = Promise.withResolvers<void>();
    const original = adapter.sendMsg.bind(adapter);
    spyOn(adapter, "sendMsg").mockImplementation(async (...args) => {
      const result = await original(...args);
      sent.resolve();
      return result;
    });
    const clock = { now: 20 };
    const scheduler = new FakeProjectionScheduler(clock);
    await using fixture = createProjectorFixture(
      { adapter, now: () => clock.now, scheduleTimeout: scheduler.scheduleTimeout },
      (dbPath) =>
        new ReconciliationFailureStore(
          dbPath,
          new Map(
            Array.from({ length: 8 }, (_, index): readonly [number, Error] => [
              index + 1,
              new Error(`reconciliation failure ${index + 1}`),
            ]),
          ),
        ),
    );
    const { store, projector } = fixture;
    createInvocation(store);

    await projector.reconcile();
    const retryTimes = [1_020, 3_020, 7_020, 15_020, 31_020, 63_020, 123_020, 183_020];
    for (const [index, retryAt] of retryTimes.entries()) {
      expect(scheduler.scheduledTimes()).toContain(retryAt);
      scheduler.advanceTo(retryAt);
      const nextRetryAt = retryTimes[index + 1];
      if (nextRetryAt !== undefined) await scheduler.whenScheduledAt(nextRetryAt);
    }
    await sent.promise;
    await projector.stop();

    expect(store.listCalls).toBe(9);
    expect(scheduler.allScheduledTimes().slice(0, retryTimes.length)).toEqual(retryTimes);
    expect(store.getSurfaceBinding("run-1").unwrap()?.messageRef).not.toBeNull();
  });
  it("lets manual reconciliation preempt a pending retry without a concurrent drain", async () => {
    const clock = { now: 20 };
    const scheduler = new FakeProjectionScheduler(clock);
    await using fixture = createProjectorFixture(
      { now: () => clock.now, scheduleTimeout: scheduler.scheduleTimeout },
      (dbPath) =>
        new ReconciliationFailureStore(
          dbPath,
          new Map([[1, new Error("manual reconciliation retry")]]),
        ),
    );
    const { store, adapter, projector } = fixture;
    createInvocation(store);
    await projector.reconcile();
    expect(scheduler.scheduledTimes()).toContain(1_020);

    clock.now = 100;
    await projector.reconcile();
    scheduler.advanceTo(1_020);

    expect(store.listCalls).toBe(2);
    expect(adapter.sends).toBe(1);
    expect(store.getSurfaceBinding("run-1").unwrap()?.messageRef).not.toBeNull();
  });

  it("cancels a pending reconciliation retry on stop", async () => {
    const clock = { now: 20 };
    const scheduler = new FakeProjectionScheduler(clock);
    await using fixture = createProjectorFixture(
      { now: () => clock.now, scheduleTimeout: scheduler.scheduleTimeout },
      (dbPath) =>
        new ReconciliationFailureStore(
          dbPath,
          new Map([[1, new Error("stopped reconciliation retry")]]),
        ),
    );
    const { store, adapter, projector } = fixture;
    createInvocation(store);
    await projector.reconcile();
    expect(scheduler.scheduledTimes()).toContain(1_020);

    await projector.stop();
    scheduler.advanceTo(1_020);
    await projector.reconcile();

    expect(store.listCalls).toBe(1);
    expect(adapter.sends).toBe(0);
  });
  it.each([
    ["discord", "platform"],
    ["discord", "session"],
    ["github", "platform"],
    ["github", "session"],
  ] as const)(
    "repairs a persisted %s binding ref %s mismatch and does not duplicate after restart",
    async (platform, mismatch) => {
      const dbPath = tempDbPath(`workflow-binding-${mismatch}-mismatch-${platform}`);
      let store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
      const discordAdapter = new ProjectionAdapter("discord");
      const githubAdapter = new ProjectionAdapter("github");
      const targetAdapter = platform === "discord" ? discordAdapter : githubAdapter;
      const otherAdapter = platform === "discord" ? githubAdapter : discordAdapter;
      const bus = createLilacBus(new CapturingRawBus());
      let projector = createWorkflowProgressProjectorForTest({
        bus,
        store,
        ports: combinedProjectionPorts(discordAdapter, githubAdapter),
        subscriptionId: `binding-${mismatch}-mismatch-${platform}`,
        now: () => 20,
      });
      const mismatchedRef: MsgRef =
        mismatch === "platform"
          ? platform === "discord"
            ? { platform: "github", channelId: "channel-1", messageId: "42" }
            : { platform: "discord", channelId: "channel-1", messageId: "message-1" }
          : platform === "discord"
            ? { platform: "discord", channelId: "other-channel", messageId: "message-1" }
            : { platform: "github", channelId: "other-channel", messageId: "42" };
      try {
        createInvocation(store, { platform });
        store.upsertSurfaceBinding({
          runId: "run-1",
          target: { platform, channelId: "channel-1", replyToMessageId: "origin-1" },
          messageRef: mismatchedRef,
          lastRenderedSha256: HASH_A,
          lastError: "retry due",
          retryCount: 2,
          nextAttemptAt: 20,
          permanentFailure: null,
          createdAt: 10,
          updatedAt: 10,
        });

        const recreated = await projector.ensureInitialCard("run-1");
        expect(recreated.platform).toBe(platform);
        expect(targetAdapter.sends).toBe(1);
        expect(otherAdapter.sends).toBe(0);
        expect(otherAdapter.reads).toBe(0);
        expect(otherAdapter.edits).toBe(0);
        expect(store.getSurfaceBinding("run-1").unwrap()).toMatchObject({
          messageRef: recreated,
          lastError: null,
          retryCount: 0,
          nextAttemptAt: 0,
        });
        expect(store.getSurfaceBinding("run-1").unwrap()?.lastRenderedSha256).not.toBe(HASH_A);

        await projector.stop();
        store.close();
        store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
        projector = createWorkflowProgressProjectorForTest({
          bus,
          store,
          ports: combinedProjectionPorts(discordAdapter, githubAdapter),
          subscriptionId: `binding-${mismatch}-mismatch-${platform}-restarted`,
          now: () => 30,
        });
        await projector.start();

        expect(targetAdapter.sends).toBe(1);
        expect(otherAdapter.sends).toBe(0);
        expect(store.getSurfaceBinding("run-1").unwrap()?.messageRef).toEqual(recreated);
      } finally {
        await projector.stop();
        await bus.close();
        store.close();
        rmSync(dbPath, { force: true });
      }
    },
  );
  it("repairs stale terminal cards, skips clean history, and retries failed bindings", async () => {
    let now = 20;
    await using fixture = createProjectorFixture({
      now: () => now,
      coalesceMs: 0,
      minEditIntervalMs: 0,
      retryIntervalMs: 5,
    });
    const { store, adapter, projector } = fixture;
    createInvocation(store);
    await projector.ensureInitialCard("run-1");
    expect(
      store.transitionRun({
        runId: "run-1",
        from: "queued",
        to: "cancelled",
        now: 30,
      }),
    ).toBe(true);
    now = 40;
    await projector.reconcile();
    expect(adapter.reads).toBe(1);
    expect(adapter.contents.at(-1)?.text).toContain("**Cancelled**");
    await projector.reconcile();
    expect(adapter.reads).toBe(1);
    const binding = store.getSurfaceBinding("run-1").unwrap();
    if (!binding) throw new Error("Missing terminal surface binding");
    store.upsertSurfaceBinding({
      ...binding,
      lastError: "transient terminal projection failure",
      retryCount: 1,
      nextAttemptAt: 100,
      updatedAt: 99,
    });
    now = 100;
    await projector.start();
    for (
      let attempt = 0;
      attempt < 100 && store.getSurfaceBinding("run-1").unwrap()?.lastError !== null;
      attempt += 1
    ) {
      // test-wait-justification: polls for the projector's independently scheduled persisted retry
      await Bun.sleep(5);
    }
    expect(adapter.reads).toBe(2);
    expect(store.getSurfaceBinding("run-1").unwrap()).toMatchObject({
      lastError: null,
      retryCount: 0,
      nextAttemptAt: null,
    });
  });
  const unavailable = (operation: "send-message" | "edit-message" | "list-messages") =>
    new SurfaceUnavailable({ platform: "discord", operation, message: "Discord is unavailable" });
  const cancelRun = (store: DurableWorkflowStore, now: number) =>
    expect(store.transitionRun({ runId: "run-1", from: "queued", to: "cancelled", now })).toBe(
      true,
    );
  /** Another life of Core, which has only the store. */
  const restart = (
    { bus, store, adapter }: Pick<ProjectorFixture, "bus" | "store" | "adapter">,
    now: () => number,
  ) =>
    createWorkflowProgressProjectorForTest({
      bus,
      store,
      ports: projectionPorts(adapter),
      subscriptionId: "projector-restarted",
      now,
    });

  it("draws an end that came in the millisecond of the last draw, after a restart", async () => {
    await using fixture = createProjectorFixture({ now: () => 20 });
    const { store, adapter, projector } = fixture;
    createInvocation(store);
    await projector.ensureInitialCard("run-1");
    cancelRun(store, 20);
    expect(store.getSurfaceBinding("run-1").unwrap()?.nextAttemptAt).toBe(0);
    await projector.stop();

    const next = restart(fixture, () => 20);
    await next.reconcile();
    expect(adapter.contents.at(-1)?.text).toContain("**Cancelled**");
    await next.stop();
  });

  it("draws an end that came while the card was being drawn", async () => {
    await using fixture = createProjectorFixture({ now: () => 20 });
    const { store, adapter, projector } = fixture;
    createInvocation(store);
    await projector.ensureInitialCard("run-1");
    expect(store.tryClaimRun({ runId: "run-1", claimerId: "engine", now: 20 })).not.toBeNull();
    const edit = adapter.editMsg.bind(adapter);
    using _edit = spyOn(adapter, "editMsg").mockImplementationOnce(async (ref, content) => {
      expect(
        store.transitionRun({ runId: "run-1", from: "running", to: "cancelled", now: 20 }),
      ).toBe(true);
      return await edit(ref, content);
    });
    await projector.reconcile();
    expect(adapter.contents.at(-1)?.text).not.toContain("**Cancelled**");
    expect(store.getSurfaceBinding("run-1").unwrap()?.nextAttemptAt).toBe(0);

    await projector.reconcile();
    expect(adapter.contents.at(-1)?.text).toContain("**Cancelled**");
    expect(store.getSurfaceBinding("run-1").unwrap()?.nextAttemptAt).toBeNull();
  });

  it("keeps a card due from the check until the draw", async () => {
    await using fixture = createProjectorFixture({ now: () => 20 });
    const { store, adapter, projector } = fixture;
    createInvocation(store);
    await projector.ensureInitialCard("run-1");
    expect(store.tryClaimRun({ runId: "run-1", claimerId: "engine", now: 20 })).not.toBeNull();
    const edit = adapter.editMsg.bind(adapter);
    using _edit = spyOn(adapter, "editMsg").mockImplementationOnce(async (ref, content) => {
      expect(adapter.reads).toBe(1);
      expect(store.getSurfaceBinding("run-1").unwrap()?.nextAttemptAt).toBe(0);
      return await edit(ref, content);
    });
    await projector.reconcile();
    expect(adapter.edits).toBe(1);
  });

  it("creates a card again under the same name, and then brings it up to date", async () => {
    let now = 20;
    await using fixture = createProjectorFixture({ now: () => now });
    const { store, adapter, projector } = fixture;
    createInvocation(store);
    adapter.sendFailure = unavailable("send-message");
    await expect(projector.ensureInitialCard("run-1")).rejects.toThrow("could not be created");
    adapter.sendFailure = null;
    now = 1_020;
    await projector.ensureInitialCard("run-1");
    expect(adapter.cardKeys).toHaveLength(2);
    expect(adapter.cardKeys[0]).toBeString();
    expect(adapter.cardKeys[1]).toBe(adapter.cardKeys[0]);

    // Discord may have returned the first message, with what the run was then.
    await projector.reconcile();
    expect(adapter.edits).toBe(1);

    // A new card for a deleted one needs a name of its own, because Discord still remembers the first.
    adapter.messages.clear();
    await projector.reconcile();
    expect(adapter.cardKeys).toHaveLength(3);
    expect(adapter.cardKeys[2]).not.toBe(adapter.cardKeys[0]);
  });

  describe("when Core ends between the record of a card and its message", () => {
    /** The run has ended before its card was first drawn. */
    function endedRun(store: DurableWorkflowStore): void {
      createInvocation(store);
      cancelRun(store, 20);
    }

    const recordOf = (store: DurableWorkflowStore): WorkflowSurfaceBinding => ({
      runId: "run-1",
      target: store.getRun("run-1").unwrap()!.progressTarget!,
      messageRef: null,
      lastRenderedSha256: null,
      lastError: null,
      retryCount: 0,
      nextAttemptAt: null,
      permanentFailure: null,
      createdAt: 20,
      updatedAt: 20,
    });

    it("posts the card of a run that has ended at the next start, once", async () => {
      await using fixture = createProjectorFixture({ now: () => 20 });
      const { store, adapter, projector } = fixture;
      endedRun(store);
      using _send = spyOn(adapter, "sendMsg").mockRejectedValueOnce(new Error("Core ends here"));
      await expect(projector.ensureInitialCard("run-1")).rejects.toThrow("Core ends here");
      await projector.stop();
      expect(store.getSurfaceBinding("run-1").unwrap()?.messageRef).toBeNull();

      const next = restart(fixture, () => 1_020);
      await next.reconcile();
      expect(adapter.sends).toBe(1);
      expect(adapter.contents.at(-1)?.text).toContain("**Cancelled**");
      await restart(fixture, () => 2_020).reconcile();
      expect(adapter.sends).toBe(1);
    });

    it("posts it also when the surface had refused the card under an earlier configuration", async () => {
      await using fixture = createProjectorFixture({ now: () => 20 });
      const { store, adapter, projector } = fixture;
      endedRun(store);
      store.upsertSurfaceBinding({
        ...recordOf(store),
        permanentFailure: {
          operation: "send",
          reason: "unsupported",
          configurationRevision: "earlier",
          message: "refused",
          failedAt: 20,
        },
      });
      using _send = spyOn(adapter, "sendMsg").mockRejectedValueOnce(new Error("Core ends here"));
      await expect(projector.ensureInitialCard("run-1")).rejects.toThrow("Core ends here");
      await projector.stop();

      await restart(fixture, () => 1_020).reconcile();
      expect(adapter.sends).toBe(1);
    });

    it("posts no card for an ended run whose record an earlier version has left without a message", async () => {
      await using fixture = createProjectorFixture({ now: () => 20 });
      const { store, adapter, projector } = fixture;
      endedRun(store);
      store.upsertSurfaceBinding(recordOf(store));
      await projector.reconcile();
      expect(adapter.sends).toBe(0);
    });
  });

  describe("a card that an earlier start may have posted", () => {
    const LATER = 20 + 5 * 60_000 + 1;
    const HEADING = "## audit\nAudit routes\n\n**Queued** · 0s";

    function createUnheard() {
      const clock = { now: 20 };
      const fixture = createProjectorFixture({ now: () => clock.now });
      const { store, adapter, projector } = fixture;
      return { clock, fixture, store, adapter, projector };
    }

    /** A start of Core sends the card, and dies before it hears of it. */
    async function postUnheard() {
      const { clock, fixture, store, adapter, projector } = createUnheard();
      createInvocation(store);
      adapter.sendFailure = unavailable("send-message");
      await expect(projector.ensureInitialCard("run-1")).rejects.toThrow("could not be created");
      adapter.sendFailure = null;
      await projector.stop();
      const actionIds = adapter.sent.at(-1)!.actions!.map(({ actionId }) => actionId);
      return { clock, fixture, store, adapter, actionIds, next: restart(fixture, () => clock.now) };
    }

    it.each(["its buttons", "its heading"])("is found by %s and not posted again", async (by) => {
      const { clock, fixture, store, adapter, actionIds, next } = await postUnheard();
      await using _ = fixture;
      const byButtons = by === "its buttons";
      expect(actionIds).not.toEqual([]);
      adapter.posted.push({
        messageId: "unheard",
        text: byButtons ? "anything" : HEADING,
        actionIds: byButtons ? actionIds : [],
        isDated: !byButtons,
      });

      clock.now = LATER;
      await next.ensureInitialCard("run-1");

      expect({ sends: adapter.sends, edits: adapter.edits }).toEqual({ sends: 0, edits: 1 });
      expect(adapter.searchedFor).toEqual([store.getRun("run-1").unwrap()!.origin.requestId!]);
      expect(store.getSurfaceBinding("run-1").unwrap()?.messageRef?.messageId).toBe("unheard");
      await next.stop();
    });

    it.each([
      { shows: "how the run has ended", change: (text: string) => text, sends: 0 },
      {
        shows: "another end",
        change: (text: string) => text.replace("**Cancelled**", "**Failed**"),
        sends: 1,
      },
      {
        shows: "how the run has ended, with an earlier time of the next run",
        change: (text: string) => `${text}\nNext run: <t:1:R>`,
        sends: 0,
      },
    ])("that is of another date and shows $shows is posted again $sends times", async (row) => {
      const { clock, fixture, store, adapter, projector } = createUnheard();
      await using _ = fixture;
      createInvocation(store);
      cancelRun(store, clock.now);
      adapter.sendFailure = unavailable("send-message");
      await expect(projector.ensureInitialCard("run-1")).rejects.toThrow("could not be created");
      adapter.sendFailure = null;
      await projector.stop();
      const { text, actions } = adapter.sent.at(-1)!;
      expect(actions).toEqual([]);
      adapter.posted.push({
        messageId: "unheard",
        text: row.change(text!),
        actionIds: [],
        isDated: false,
      });

      clock.now = LATER;
      const next = restart(fixture, () => clock.now);
      await next.ensureInitialCard("run-1");
      expect({ searches: adapter.searches, sends: adapter.sends }).toEqual({
        searches: 1,
        sends: row.sends,
      });
      await next.stop();
    });

    it("is not posted again while the store cannot say whose buttons it has", async () => {
      const { clock, fixture, store, adapter, actionIds, next } = await postUnheard();
      await using _ = fixture;
      adapter.posted.push({ messageId: "unheard", text: HEADING, actionIds, isDated: true });
      clock.now = LATER;
      const failure = new DurableWorkflowSqliteDriverFailure({ code: "SQLITE_IOERR", message: "" });
      using _read = spyOn(store, "getSurfaceActionByTokenSha256").mockReturnValueOnce(
        Result.err(failure),
      );

      await expect(next.ensureInitialCard("run-1")).rejects.toBe(failure);
      expect(adapter.sends).toBe(0);

      await next.ensureInitialCard("run-1");
      expect({ sends: adapter.sends, edits: adapter.edits }).toEqual({ sends: 0, edits: 1 });
      expect(store.getSurfaceBinding("run-1").unwrap()?.messageRef?.messageId).toBe("unheard");
      await next.stop();
    });

    it("is posted when the channel only has cards of other runs", async () => {
      const { clock, fixture, store, adapter, next } = await postUnheard();
      await using _ = fixture;
      createInvocation(store, { runId: "run-2" });
      await next.ensureInitialCard("run-2");
      const other = store.getSurfaceBinding("run-2").unwrap()!.messageRef!.messageId;
      adapter.posted.push(
        { messageId: other, text: HEADING, actionIds: [], isDated: true },
        { messageId: "of-other-buttons", text: HEADING, actionIds: ["unknown"], isDated: true },
        {
          messageId: "of-other-workflow",
          text: "## audit\nOther routes",
          actionIds: [],
          isDated: true,
        },
      );

      clock.now = LATER;
      const sends = adapter.sends;
      await next.ensureInitialCard("run-1");

      expect(adapter.searches).toBe(1);
      expect(adapter.sends).toBe(sends + 1);
      await next.stop();
    });

    it("is not looked for while the surface still knows its key", async () => {
      const { clock, fixture, adapter, next } = await postUnheard();
      await using _ = fixture;
      clock.now = LATER - 1;
      await next.ensureInitialCard("run-1");
      expect({ searches: adapter.searches, sends: adapter.sends }).toEqual({
        searches: 0,
        sends: 1,
      });
      await next.stop();
    });

    it("is sent only for as long as the surface knows its key, counted from its record or from the last search", async () => {
      const { clock, fixture, adapter, next } = await postUnheard();
      await using _ = fixture;
      expect(adapter.cardKeysSince).toEqual([20]);
      adapter.sendFailure = unavailable("send-message");
      clock.now = LATER - 1;
      await expect(next.ensureInitialCard("run-1")).rejects.toThrow();
      expect(adapter.cardKeysSince).toEqual([20, 20]);

      clock.now += 300_000;
      await expect(next.ensureInitialCard("run-1")).rejects.toThrow();
      expect(adapter.cardKeysSince).toEqual([20, 20, clock.now]);
      await next.stop();
    });

    it.each([
      {
        when: "the clock has been set back since",
        failure: unavailable("send-message"),
        now: 30_000_000,
        later: 20_000_000,
      },
      {
        when: "the last attempt has failed for a reason of its own",
        failure: new SurfacePermissionDenied({
          platform: "discord",
          operation: "send-message",
          message: "Missing Access",
        }),
        now: 20,
        later: LATER,
      },
    ])("is looked for when $when", async ({ failure, now, later }) => {
      const { clock, fixture, store, adapter, projector } = createUnheard();
      await using _ = fixture;
      clock.now = now;
      createInvocation(store);
      adapter.sendFailure = failure;
      await expect(projector.ensureInitialCard("run-1")).rejects.toThrow("could not be created");
      adapter.sendFailure = null;
      const binding = store.getSurfaceBinding("run-1").unwrap()!;
      store.upsertSurfaceBinding({ ...binding, nextAttemptAt: 0 });
      const actionIds = adapter.sent.at(-1)!.actions!.map(({ actionId }) => actionId);
      adapter.posted.push({ messageId: "unheard", text: "anything", actionIds, isDated: false });

      clock.now = later;
      await projector.ensureInitialCard("run-1");
      expect({ searches: adapter.searches, sends: adapter.sends }).toEqual({
        searches: 1,
        sends: 0,
      });
      expect(store.getSurfaceBinding("run-1").unwrap()?.messageRef?.messageId).toBe("unheard");
    });

    it("waits when the surface cannot say whether it is there", async () => {
      const { clock, fixture, adapter, next } = await postUnheard();
      await using _ = fixture;
      clock.now = LATER;
      adapter.searchFailure = unavailable("list-messages");
      await expect(next.ensureInitialCard("run-1")).rejects.toThrow();
      expect(adapter.sends).toBe(0);

      adapter.searchFailure = null;
      clock.now += 300_000;
      await next.ensureInitialCard("run-1");
      expect({ searches: adapter.searches, sends: adapter.sends }).toEqual({
        searches: 2,
        sends: 1,
      });
      await next.stop();
    });

    it("is posted when the surface refuses to list its messages", async () => {
      const { clock, fixture, adapter, next } = await postUnheard();
      await using _ = fixture;
      clock.now = LATER;
      adapter.searchFailure = new SurfacePermissionDenied({
        platform: "discord",
        operation: "list-messages",
        message: "Missing Access",
      });
      await next.ensureInitialCard("run-1");
      expect(adapter.sends).toBe(1);
      await next.stop();
    });
  });

  it("writes a card once more after an edit that nobody has heard back from", async () => {
    let now = 20;
    await using fixture = createProjectorFixture({ now: () => now });
    const { store, adapter, projector } = fixture;
    createInvocation(store);
    await projector.ensureInitialCard("run-1");
    cancelRun(store, now);
    adapter.editOperationFailure = unavailable("edit-message");
    await projector.reconcile();
    adapter.editOperationFailure = null;
    now = 1_020;
    await projector.ensureInitialCard("run-1");
    expect(adapter.edits).toBe(1);
    expect(store.getSurfaceBinding("run-1").unwrap()?.nextAttemptAt).toBe(121_020);

    now = 121_020;
    await projector.ensureInitialCard("run-1");
    expect(adapter.edits).toBe(2);
    expect(store.getSurfaceBinding("run-1").unwrap()?.nextAttemptAt).toBeNull();
  });

  it("does not bring back the deleted card of an ended run", async () => {
    let now = 20;
    await using fixture = createProjectorFixture({ now: () => now });
    const { store, adapter, projector } = fixture;
    createInvocation(store);
    await projector.ensureInitialCard("run-1");
    await projector.stop();
    cancelRun(store, now);
    const next = restart(fixture, () => now);
    await next.reconcile();
    adapter.messages.clear();

    now = 120_020;
    await next.ensureInitialCard("run-1");
    expect(adapter.sends).toBe(1);
    expect(store.getSurfaceBinding("run-1").unwrap()?.nextAttemptAt).toBeNull();
    await next.stop();
  });

  it("takes a press on a button of an earlier draw, and draws again after a refused one", async () => {
    await using fixture = createProjectorFixture({ now: () => 20 });
    const { store, adapter, projector } = fixture;
    createInvocation(store);
    const messageRef = await projector.ensureInitialCard("run-1");
    const [pause, cancel] = [actionToken(adapter, "Pause"), actionToken(adapter, "Cancel")];
    await projector.stop();
    expect(store.tryClaimRun({ runId: "run-1", claimerId: "engine", now: 20 })).not.toBeNull();
    const next = restart(fixture, () => 20);
    await next.reconcile();
    expect(actionToken(adapter, "Pause")).not.toBe(pause);

    const press = (token: string) =>
      appliedSurfaceActionStatus(
        store.applySurfaceAction({
          tokenSha256: sha256(token),
          platform: "discord",
          userId: "user-1",
          messageRef,
          now: 21,
        }),
      );
    expect(press(cancel)).toBe("applied");
    await next.reconcile();
    const { edits } = adapter;
    expect(press(pause)).toBe("stale");
    await next.reconcile();
    expect(adapter.edits).toBe(edits + 1);
    await next.stop();
  });

  it("offers a new button when a run is resumed and paused again between two draws", async () => {
    await using fixture = createProjectorFixture({ now: () => 20 });
    const { store, adapter, projector } = fixture;
    createInvocation(store);
    const messageRef = await projector.ensureInitialCard("run-1");
    const pause = actionToken(adapter, "Pause");
    await projector.stop();
    expect(store.tryClaimRun({ runId: "run-1", claimerId: "engine", now: 20 })).not.toBeNull();
    const next = restart(fixture, () => 20);
    await next.reconcile();
    const newerPause = actionToken(adapter, "Pause");

    const press = (token: string) =>
      appliedSurfaceActionStatus(
        store.applySurfaceAction({
          tokenSha256: sha256(token),
          platform: "discord",
          userId: "user-1",
          messageRef,
          now: 21,
        }),
      );
    expect(press(pause)).toBe("applied");
    await next.reconcile();
    const resume = actionToken(adapter, "Resume");
    expect(press(resume)).toBe("applied");
    expect(press(newerPause)).toBe("applied");
    await next.reconcile();

    expect(actionToken(adapter, "Resume")).not.toBe(resume);
    expect(press(actionToken(adapter, "Resume"))).toBe("applied");
    await next.stop();
  });

  it("does not republish or reproject completed durable action outbox entries after restart", async () => {
    const dbPath = tempDbPath("workflow-action-outbox");
    let store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const adapter = new ProjectionAdapter();
    const raw = new CapturingRawBus();
    const bus = createLilacBus(raw);
    const initialProjector = createWorkflowProgressProjectorForTest({
      bus,
      store,
      ports: projectionPorts(adapter),
      subscriptionId: "outbox-initial",
      now: () => 20,
    });
    let resolver: Awaited<ReturnType<typeof startWorkflowActionResolver>> | null = null;
    try {
      createInvocation(store);
      const messageRef = await initialProjector.ensureInitialCard("run-1");
      expect(
        appliedSurfaceActionStatus(
          store.applySurfaceAction({
            tokenSha256: sha256(actionToken(adapter, "Pause")),
            platform: "discord",
            userId: "user-1",
            messageRef,
            now: 21,
          }),
        ),
      ).toBe("applied");
      resolver = await startWorkflowActionResolver({
        bus,
        store,
        subscriptionId: "outbox-resolver-first",
        now: () => 30,
      });
      expect(raw.publishedOutboxIds).toHaveLength(2);
      await resolver.stop();
      resolver = null;
      const projecting = createWorkflowProgressProjectorForTest({
        bus,
        store,
        ports: projectionPorts(adapter),
        subscriptionId: "outbox-projector-first",
        now: () => 30,
      });
      await projecting.start();
      expect([...store.listPendingActionOutboxEvents(30).unwrap()]).toEqual([]);
      expect([...store.listPendingActionOutboxProjections().unwrap()]).toEqual([]);
      await projecting.stop();
      await initialProjector.stop();
      store.close();
      store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
      resolver = await startWorkflowActionResolver({
        bus,
        store,
        subscriptionId: "outbox-resolver-second",
        now: () => 40,
      });
      const restartedProjector = createWorkflowProgressProjectorForTest({
        bus,
        store,
        ports: projectionPorts(adapter),
        subscriptionId: "outbox-projector-second",
        now: () => 40,
      });
      await restartedProjector.start();
      expect(raw.publishedOutboxIds).toHaveLength(2);
      expect(new Set(raw.publishedOutboxIds).size).toBe(2);
      expect([...store.listPendingActionOutboxProjections().unwrap()]).toEqual([]);
      await restartedProjector.stop();
    } finally {
      await resolver?.stop();
      await initialProjector.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("rolls back state, consumption, and both outbox rows when SQLite rejects the second row", async () => {
    await using fixture = createProjectorFixture({ now: () => 20 });
    const { dbPath, store, adapter, projector } = fixture;
    using inspection = new Database(dbPath);
    createInvocation(store);
    const messageRef = await projector.ensureInitialCard("run-1");
    const tokenSha256 = sha256(actionToken(adapter, "Pause"));
    inspection.run(`CREATE TRIGGER reject_workflow_progress_outbox
        BEFORE INSERT ON workflow_action_outbox
        WHEN NEW.event_type = 'evt.workflow.progress.requested'
        BEGIN
          SELECT RAISE(ABORT, 'reject deterministic second outbox row');
        END`);
    const applied = store.applySurfaceAction({
      tokenSha256,
      platform: "discord",
      userId: "user-1",
      messageRef,
      now: 21,
    });
    expect(applied.status).toBe("error");
    if (applied.status === "error") {
      expect(applied.error._tag).toBe("DurableWorkflowSqliteDriverFailure");
    }
    expect(store.getRun("run-1").unwrap()?.state).toBe("queued");
    expect(store.getSurfaceActionByTokenSha256(tokenSha256).unwrap()?.consumedAt).toBeNull();
    expect([...store.listPendingActionOutboxEvents(100).unwrap()]).toEqual([]);
  });
  it("preserves Panic identity and rolls back a surface action before consumption and outbox", async () => {
    const panic = new Panic({ message: "surface action atomicity defect" });
    await using fixture = createProjectorFixture(
      { now: () => 20 },
      (dbPath) =>
        new DurableWorkflowStore(dbPath, {
          testHooks: {
            afterSurfaceActionStateChange: () => {
              throw panic;
            },
          },
        }),
    );
    const { store, adapter, projector } = fixture;
    createInvocation(store);
    const messageRef = await projector.ensureInitialCard("run-1");
    const tokenSha256 = sha256(actionToken(adapter, "Pause"));
    expect(() =>
      store.applySurfaceAction({
        tokenSha256,
        platform: "discord",
        userId: "user-1",
        messageRef,
        now: 21,
      }),
    ).toThrow(panic);
    expect(store.getRun("run-1").unwrap()?.state).toBe("queued");
    expect(store.getSurfaceActionByTokenSha256(tokenSha256).unwrap()?.consumedAt).toBeNull();
    expect([...store.listPendingActionOutboxEvents(100).unwrap()]).toEqual([]);
  });
  it("records external action outbox publication failures for durable retry", async () => {
    await using fixture = createProjectorFixture({ now: () => 20 });
    const { store, adapter, raw, bus, projector } = fixture;
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    let resolver: Awaited<ReturnType<typeof startWorkflowActionResolver>> | null = null;
    try {
      createInvocation(store);
      const messageRef = await projector.ensureInitialCard("run-1");
      expect(
        appliedSurfaceActionStatus(
          store.applySurfaceAction({
            tokenSha256: sha256(actionToken(adapter, "Pause")),
            platform: "discord",
            userId: "user-1",
            messageRef,
            now: 21,
          }),
        ),
      ).toBe("applied");
      raw.outboxPublicationFailure = new Error("outbox transport unavailable");
      resolver = await startWorkflowActionResolver({
        bus,
        store,
        subscriptionId: "outbox-publication-failure",
        now: () => 30,
      });
      expect(store.listPendingActionOutboxEvents(10000).unwrap()).toHaveLength(2);
      expect(raw.publishedOutboxIds).toEqual([]);
      expect(
        store
          .listPendingActionOutboxEvents(10000)
          .unwrap()
          .every((entry) => entry.publishedAt === null),
      ).toBe(true);
      expect(store.listPendingActionOutboxEvents(10000).unwrap()[0]).toMatchObject({
        attemptCount: 1,
        lastError: "Workflow action outbox publication failed",
      });
    } finally {
      warning.mockRestore();
      await resolver?.stop();
    }
  });
  it.each(["markActionOutboxPublished", "recordActionOutboxFailure"] as const)(
    "goes on when the database refuses %s once",
    async (method) => {
      await using fixture = createProjectorFixture({ now: () => 20 });
      const { store, adapter, raw, bus, projector } = fixture;
      createInvocation(store);
      const messageRef = await projector.ensureInitialCard("run-1");
      store.applySurfaceAction({
        tokenSha256: sha256(actionToken(adapter, "Pause")),
        platform: "discord",
        userId: "user-1",
        messageRef,
        now: 21,
      });
      if (method === "recordActionOutboxFailure")
        raw.outboxPublicationFailure = new Error("outbox transport unavailable");
      const refused = spyOn(store, method).mockImplementationOnce(() => {
        throw new DurableWorkflowSqliteDriverFailure({
          code: "SQLITE_FULL",
          message: "database or disk is full",
        });
      });
      const resolver = await startWorkflowActionResolver({
        bus,
        store,
        subscriptionId: `outbox-${method}`,
        now: () => 30,
      });
      try {
        expect(refused).toHaveBeenCalledTimes(1);
        expect(store.listPendingActionOutboxEvents(10000).unwrap()).toHaveLength(2);
      } finally {
        await resolver.stop();
      }
    },
  );
  it("applies a button press again after its store failed", async () => {
    await using fixture = createProjectorFixture({ now: () => 20 });
    const { store, adapter, bus, projector } = fixture;
    const resolver = await startWorkflowActionResolver({
      bus,
      store,
      subscriptionId: "action-store-retry",
      now: () => 21,
    });
    const applied = spyOn(store, "applySurfaceAction").mockImplementationOnce(() =>
      Result.err(
        new DurableWorkflowSqliteDriverFailure({
          code: "SQLITE_BUSY",
          message: "database is locked",
        }),
      ),
    );
    try {
      createInvocation(store);
      const messageRef = await projector.ensureInitialCard("run-1");
      await bus.publish(lilacEventTypes.EvtAdapterActionInvoked, {
        actionId: actionToken(adapter, "Pause"),
        platform: "discord",
        userId: "user-1",
        messageRef,
        ts: 21,
      });
      expect(applied).toHaveBeenCalledTimes(2);
      expect(store.getRun("run-1").unwrap()?.state).toBe("paused");
    } finally {
      await resolver.stop();
    }
  });
  it("tells the user when a button press could not be stored", async () => {
    const dbPath = tempDbPath("workflow-action-store-failure");
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const adapter = new ProjectionAdapter();
    const bus = createLilacBus(new CapturingRawBus());
    const resolver = await startWorkflowActionResolverProduction({
      bus,
      store,
      ports: projectionPorts(adapter),
      subscriptionId: "action-store-failure",
      surfaceProtocolResolver: TEST_SURFACE_PROTOCOL_RESOLVER,
      // The test bus has no store for dead letters.
      reportFatalError: () => undefined,
    });
    const applied = spyOn(store, "applySurfaceAction").mockImplementation(() =>
      Result.err(
        new DurableWorkflowSqliteDriverFailure({
          code: "SQLITE_BUSY",
          message: "database is locked",
        }),
      ),
    );
    try {
      await bus.publish(lilacEventTypes.EvtAdapterActionInvoked, {
        actionId: "a-token-of-a-button",
        platform: "discord",
        userId: "user-1",
        messageRef: { platform: "discord", channelId: "channel-1", messageId: "card-1" },
        ts: 21,
      });
      expect(applied).toHaveBeenCalledTimes(5);
      expect(adapter.contents.map(({ text }) => text)).toEqual([
        "Your choice could not be stored. Please choose again.",
      ]);
    } finally {
      applied.mockRestore();
      await resolver.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("commits actions with mismatched refs or unregistered platforms as malformed", async () => {
    const dbPath = tempDbPath("workflow-malformed-action-commit");
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const raw = new CapturingRawBus();
    const bus = createLilacBus(raw);
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    const resolver = await startWorkflowActionResolver({
      bus,
      store,
      subscriptionId: "malformed-action-commit",
      now: () => 20,
    });
    try {
      await bus.publish(lilacEventTypes.EvtAdapterActionInvoked, {
        actionId: "malformed-action-token",
        platform: "discord",
        userId: "user-1",
        messageRef: {
          platform: "github",
          channelId: "issue-1",
          messageId: "comment-1",
        },
        ts: 20,
      });
      await bus.publish(lilacEventTypes.EvtAdapterActionInvoked, {
        actionId: "unregistered-action-token",
        platform: "slack",
        userId: "user-1",
        messageRef: {
          platform: "slack",
          channelId: "channel-1",
          messageId: "message-1",
        },
        ts: 20,
      });
      expect(raw.commits).toBe(2);
    } finally {
      warning.mockRestore();
      await resolver.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("waits for an in-flight projection during shutdown", async () => {
    const adapter = new BlockingProjectionAdapter();
    await using fixture = createProjectorFixture({ adapter });
    const { store, projector } = fixture;
    try {
      createInvocation(store);
      const projection = projector.ensureInitialCard("run-1");
      await adapter.sendStarted;
      let stopped = false;
      const stopping = projector.stop().then(() => {
        stopped = true;
      });
      // test-wait-justification: verifies shutdown remains pending while a real in-flight projection is blocked
      await Bun.sleep(10);
      expect(stopped).toBe(false);
      adapter.release();
      await projection;
      await stopping;
      expect(stopped).toBe(true);
    } finally {
      adapter.release();
    }
  });
});

describe.each(["discord", "github"] as const)("%s workflow progress port contract", (platform) => {
  it("creates, edits, recreates not-found cards, and recovers partial creation across restart", async () => {
    const dbPath = tempDbPath(`workflow-port-lifecycle-${platform}`);
    let store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const adapter = new ProjectionAdapter(platform);
    const bus = createLilacBus(new CapturingRawBus());
    let now = 20;
    let projector = createWorkflowProgressProjectorForTest({
      bus,
      store,
      ports: projectionPorts(adapter),
      subscriptionId: `workflow-port-lifecycle-${platform}`,
      now: () => now,
    });
    try {
      createInvocation(store, { platform });
      adapter.partialNextSend = true;
      const partialRef = await projector.ensureInitialCard("run-1");
      expect(partialRef).toEqual({
        platform,
        channelId: "channel-1",
        messageId: "partial-card",
      });
      const partialBinding = {
        messageRef: partialRef,
        lastRenderedSha256: null,
        retryCount: 1,
        nextAttemptAt: 1_020,
        lastError: "Workflow progress message was created but could not be fully rendered",
        permanentFailure: null,
      };
      expect(store.getSurfaceBinding("run-1").unwrap()).toMatchObject(partialBinding);
      const partialToken = actionToken(adapter, "Pause");
      expect(
        store.getSurfaceActionByTokenSha256(sha256(partialToken)).unwrap()?.expectedMessageRef,
      ).toBeNull();

      await projector.stop();
      store.close();
      store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
      const restartedPorts = projectionPorts(adapter);
      const portEdit = spyOn(restartedPorts.get(platform)!.port, "edit");
      projector = createWorkflowProgressProjectorForTest({
        bus,
        store,
        ports: restartedPorts,
        subscriptionId: `workflow-port-lifecycle-restart-${platform}`,
        now: () => now,
      });
      expect(store.getSurfaceBinding("run-1").unwrap()).toMatchObject(partialBinding);
      await projector.start();
      expect(adapter.sends).toBe(0);
      expect(adapter.edits).toBe(0);
      now = 1_020;
      await projector.reconcile();
      expect(adapter.edits).toBe(1);
      const recovered = portEdit.mock.calls.at(-1)?.[1];
      expect(store.getSurfaceBinding("run-1").unwrap()).toMatchObject({
        messageRef: partialRef,
        lastRenderedSha256: sha256(
          JSON.stringify({
            text: recovered?.text,
            actions: recovered?.actions,
            workflow: recovered?.workflow,
            revision: HASH_A,
          }),
        ),
        retryCount: 0,
        nextAttemptAt: 121_020,
        lastError: null,
        permanentFailure: null,
      });
      const recoveredToken = actionToken(adapter, "Pause");
      expect(recoveredToken).not.toBe(partialToken);
      expect(
        store.getSurfaceActionByTokenSha256(sha256(recoveredToken)).unwrap()?.expectedMessageRef,
      ).toEqual(partialRef);

      expect(store.tryClaimRun({ runId: "run-1", claimerId: "engine", now: ++now })).not.toBeNull();
      adapter.failNextEditNotFound = true;
      await expect(projector.ensureInitialCard("run-1")).rejects.toThrow(
        "initial progress card could not be created",
      );
      expect(store.getSurfaceBinding("run-1").unwrap()).toMatchObject({
        messageRef: partialRef,
        lastRenderedSha256: null,
        retryCount: 1,
        lastError: "Workflow progress message was not found",
      });
      now += 1_000;
      const recreated = await projector.ensureInitialCard("run-1");
      expect(recreated.messageId).not.toBe(partialRef.messageId);
      expect(adapter.sends).toBe(1);
    } finally {
      await projector.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });

  it.each([
    ["rate-limited", 5_000, 5_100],
    ["rate-limited", Number.MAX_SAFE_INTEGER, 100 + 24 * 60 * 60 * 1_000],
    ["unavailable", undefined, 1_100],
  ] as const)(
    "retries %s failures with bounded backoff (retry after %p)",
    async (reason, retryAfterMs, expectedAttemptAt) => {
      const adapter = new ProjectionAdapter(platform);
      const send = spyOn(adapter, "sendMsg");
      const clock = { now: 100 };
      const scheduler = new FakeProjectionScheduler(clock);
      await using fixture = createProjectorFixture({
        adapter,
        now: () => clock.now,
        scheduleTimeout: scheduler.scheduleTimeout,
      });
      const { store, projector } = fixture;
      createInvocation(store, { platform });
      adapter.sendFailure =
        reason === "rate-limited"
          ? new SurfaceRateLimited({
              platform,
              operation: "send-message",
              retryAfterMs,
              message: "surface rate limited",
            })
          : new SurfaceUnavailable({
              platform,
              operation: "send-message",
              message: "surface unavailable",
            });
      await expect(projector.ensureInitialCard("run-1")).rejects.toThrow(
        "initial progress card could not be created",
      );
      expect(store.getSurfaceBinding("run-1").unwrap()).toMatchObject({
        messageRef: null,
        retryCount: 1,
        nextAttemptAt: expectedAttemptAt,
        lastError: adapter.sendFailure.message,
        permanentFailure: null,
      });
      expect(scheduler.scheduledTimes()).toEqual([expectedAttemptAt]);
      adapter.sendFailure = null;
      clock.now = expectedAttemptAt - 1;
      await expect(projector.ensureInitialCard("run-1")).rejects.toThrow("retry is deferred");
      expect(adapter.sends).toBe(0);
      expect(send).toHaveBeenCalledTimes(1);
      clock.now = expectedAttemptAt;
      await expect(projector.ensureInitialCard("run-1")).resolves.toMatchObject({ platform });
      expect(send).toHaveBeenCalledTimes(2);
      expect(store.getSurfaceBinding("run-1").unwrap()).toMatchObject({
        retryCount: 0,
        nextAttemptAt: reason === "unavailable" ? 0 : null,
        lastError: null,
      });
    },
  );

  it("honors a persisted retry deadline across startup, outbox, and event projection", async () => {
    const dbPath = tempDbPath(`workflow-port-deadline-${platform}`);
    let store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const adapter = new ProjectionAdapter(platform);
    const bus = createLilacBus(new CapturingRawBus());
    const initial = createWorkflowProgressProjectorForTest({
      bus,
      store,
      ports: projectionPorts(adapter),
      subscriptionId: `workflow-port-deadline-initial-${platform}`,
      now: () => 100,
    });
    let projector = initial;
    try {
      createInvocation(store, { platform });
      const messageRef = await initial.ensureInitialCard("run-1");
      expect(
        appliedSurfaceActionStatus(
          store.applySurfaceAction({
            tokenSha256: sha256(actionToken(adapter, "Pause")),
            platform,
            userId: "user-1",
            messageRef,
            now: 101,
          }),
        ),
      ).toBe("applied");
      const binding = store.getSurfaceBinding("run-1").unwrap();
      if (!binding) throw new Error("Missing deadline binding");
      store.upsertSurfaceBinding({
        ...binding,
        lastError: "retry later",
        retryCount: 2,
        nextAttemptAt: 5_000,
        updatedAt: 102,
      });
      await initial.stop();
      store.close();

      store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
      const clock = { now: 200 };
      const scheduler = new FakeProjectionScheduler(clock);
      const editStarted = Promise.withResolvers<void>();
      const originalEdit = adapter.editMsg.bind(adapter);
      const edit = spyOn(adapter, "editMsg").mockImplementation(async (ref, content) => {
        const result = await originalEdit(ref, content);
        editStarted.resolve();
        return result;
      });
      projector = createWorkflowProgressProjectorForTest({
        bus,
        store,
        ports: projectionPorts(adapter),
        subscriptionId: `workflow-port-deadline-restart-${platform}`,
        now: () => clock.now,
        scheduleTimeout: scheduler.scheduleTimeout,
        retryIntervalMs: 1_000_000,
      });
      await projector.start();
      expect(adapter.reads).toBe(0);
      expect(adapter.edits).toBe(0);
      expect(adapter.sends).toBe(1);
      expect(scheduler.scheduledTimes()).toEqual([5_000]);
      expect(store.listPendingActionOutboxProjections().unwrap()).toEqual([]);

      await bus.publish(lilacEventTypes.EvtWorkflowProgressRequested, {
        runId: "run-1",
        revisionId: "revision-1",
        reason: "reconcile",
        ts: 300,
      });
      expect(adapter.reads).toBe(0);
      expect(adapter.edits).toBe(0);
      expect(scheduler.scheduledTimes()).toEqual([5_000]);

      scheduler.advanceTo(4_999);
      expect(adapter.edits).toBe(0);
      scheduler.advanceTo(5_000);
      await editStarted.promise;
      expect(edit).toHaveBeenCalledTimes(1);
      edit.mockRestore();
    } finally {
      await projector.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });

  it("durably gates unsupported failures across events, terminal restart, and unblocks on configuration change", async () => {
    const dbPath = tempDbPath(`workflow-port-permanent-${platform}`);
    let store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const adapter = new ProjectionAdapter(platform);
    const send = spyOn(adapter, "sendMsg");
    const bus = createLilacBus(new CapturingRawBus());
    let now = 20;
    let projector = createWorkflowProgressProjectorForTest({
      bus,
      store,
      ports: projectionPorts(adapter),
      subscriptionId: `workflow-port-permanent-${platform}`,
      now: () => now,
      coalesceMs: 0,
      minEditIntervalMs: 0,
    });
    try {
      createInvocation(store, { platform });
      adapter.sendFailure = new SurfaceOperationUnsupported({
        platform,
        operation: "send-message",
        message: "declared workflow send is unsupported",
      });
      await expect(projector.ensureInitialCard("run-1")).rejects.toThrow(
        "declared workflow send is unsupported",
      );
      expect(store.getSurfaceBinding("run-1").unwrap()).toMatchObject({
        nextAttemptAt: null,
        permanentFailure: {
          operation: "send",
          reason: "unsupported",
        },
      });
      expect(send).toHaveBeenCalledTimes(1);
      projector.requestProjection("run-1");
      // test-wait-justification: crosses the real zero-delay event projection to verify the durable gate
      await Bun.sleep(10);
      await projector.reconcile();
      expect(send).toHaveBeenCalledTimes(1);
      expect(
        store.transitionRun({ runId: "run-1", from: "queued", to: "cancelled", now: 30 }),
      ).toBe(true);

      await projector.stop();
      store.close();
      store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
      now = 40;
      projector = createWorkflowProgressProjectorForTest({
        bus,
        store,
        ports: projectionPorts(adapter),
        subscriptionId: `workflow-port-permanent-restart-${platform}`,
        now: () => now,
      });
      await projector.start();
      expect(send).toHaveBeenCalledTimes(1);
      expect(store.getSurfaceBinding("run-1").unwrap()?.permanentFailure).not.toBeNull();

      await projector.stop();
      adapter.sendFailure = null;
      const revisedPorts = projectionPorts(adapter);
      const currentPort = revisedPorts.get(platform);
      if (!currentPort) throw new Error("Missing workflow progress port");
      revisedPorts.set(platform, {
        ...currentPort,
        port: {
          ...currentPort.port,
          configurationRevision: `${currentPort.port.configurationRevision}-reconfigured`,
        },
      } as RegisteredSurfaceWorkflowProgressRegistration);
      projector = createWorkflowProgressProjectorForTest({
        bus,
        store,
        ports: revisedPorts,
        subscriptionId: `workflow-port-permanent-reconfigured-${platform}`,
        now: () => ++now,
      });
      await projector.start();
      expect(send).toHaveBeenCalledTimes(2);
      expect(store.getSurfaceBinding("run-1").unwrap()).toMatchObject({
        permanentFailure: null,
        nextAttemptAt: 0,
      });
    } finally {
      send.mockRestore();
      await projector.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });

  it("reconciles a permanent gate recorded after terminalization when configuration changes", async () => {
    const dbPath = tempDbPath(`workflow-port-terminal-gate-${platform}`);
    let store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const adapter = new ProjectionAdapter(platform);
    const edit = spyOn(adapter, "editMsg");
    const bus = createLilacBus(new CapturingRawBus());
    let now = 20;
    let projector = createWorkflowProgressProjectorForTest({
      bus,
      store,
      ports: projectionPorts(adapter),
      subscriptionId: `workflow-port-terminal-gate-${platform}`,
      now: () => now,
    });
    try {
      createInvocation(store, { platform });
      await projector.ensureInitialCard("run-1");
      expect(
        store.transitionRun({ runId: "run-1", from: "queued", to: "cancelled", now: 30 }),
      ).toBe(true);
      now = 40;
      adapter.editOperationFailure = new SurfaceOperationUnsupported({
        platform,
        operation: "edit-message",
        message: "terminal edit unsupported",
      });
      await expect(projector.ensureInitialCard("run-1")).rejects.toThrow(
        "terminal edit unsupported",
      );
      expect(store.getSurfaceBinding("run-1").unwrap()).toMatchObject({
        updatedAt: 40,
        permanentFailure: { failedAt: 40, reason: "unsupported" },
      });
      expect(edit).toHaveBeenCalledTimes(1);

      await projector.stop();
      store.close();
      store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
      now = 50;
      projector = createWorkflowProgressProjectorForTest({
        bus,
        store,
        ports: projectionPorts(adapter),
        subscriptionId: `workflow-port-terminal-gate-restart-${platform}`,
        now: () => now,
      });
      await projector.start();
      expect(edit).toHaveBeenCalledTimes(1);
      await projector.stop();

      adapter.editOperationFailure = null;
      const revisedPorts = projectionPorts(adapter);
      const currentPort = revisedPorts.get(platform);
      if (!currentPort) throw new Error("Missing terminal workflow port");
      revisedPorts.set(platform, {
        ...currentPort,
        port: {
          ...currentPort.port,
          configurationRevision: `${currentPort.port.configurationRevision}-terminal-fix`,
        },
      } as RegisteredSurfaceWorkflowProgressRegistration);
      projector = createWorkflowProgressProjectorForTest({
        bus,
        store,
        ports: revisedPorts,
        subscriptionId: `workflow-port-terminal-gate-fixed-${platform}`,
        now: () => ++now,
      });
      await projector.start();
      expect(edit).toHaveBeenCalledTimes(2);
      expect(store.getSurfaceBinding("run-1").unwrap()?.permanentFailure).toBeNull();
    } finally {
      edit.mockRestore();
      await projector.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });

  it("issues fresh usable actions when a configuration revision clears a permanent gate", async () => {
    const adapter = new ProjectionAdapter(platform);
    const basePorts = projectionPorts(adapter);
    const basePort = basePorts.get(platform);
    if (!basePort) throw new Error("Missing configurable workflow port");
    const configurablePort = {
      ...basePort,
      port: { ...basePort.port },
    } as RegisteredSurfaceWorkflowProgressRegistration;
    const ports = new Map<RegisteredSurfacePlatform, RegisteredSurfaceWorkflowProgressRegistration>(
      [[platform, configurablePort]],
    );
    let now = 20;
    await using fixture = createProjectorFixture({ adapter, ports, now: () => now });
    const { store, projector } = fixture;
    createInvocation(store, { platform });
    const messageRef = await projector.ensureInitialCard("run-1");
    const initialToken = actionToken(adapter, "Pause");
    const initialAction = store.getSurfaceActionByTokenSha256(sha256(initialToken)).unwrap();
    expect(store.tryClaimRun({ runId: "run-1", claimerId: "engine", now: ++now })).not.toBeNull();
    adapter.editOperationFailure = new SurfaceOperationUnsupported({
      platform,
      operation: "edit-message",
      message: "edit contract unavailable",
    });
    await expect(projector.ensureInitialCard("run-1")).rejects.toThrow("edit contract unavailable");

    adapter.editOperationFailure = null;
    ports.set(platform, {
      ...configurablePort,
      port: {
        ...configurablePort.port,
        configurationRevision: `${configurablePort.port.configurationRevision}-fixed`,
      },
    } as RegisteredSurfaceWorkflowProgressRegistration);
    now += 1;
    await projector.ensureInitialCard("run-1");
    const revisedToken = actionToken(adapter, "Pause");
    expect(revisedToken).not.toBe(initialToken);
    const revisedAction = store.getSurfaceActionByTokenSha256(sha256(revisedToken)).unwrap();
    expect(revisedAction?.expectedMessageRef).toEqual(messageRef);
    expect(revisedAction?.expiresAt).toBeGreaterThan(initialAction?.expiresAt ?? 0);
    expect(
      appliedSurfaceActionStatus(
        store.applySurfaceAction({
          tokenSha256: sha256(revisedToken),
          platform,
          userId: "user-1",
          messageRef,
          now: ++now,
        }),
      ),
    ).toBe("applied");
  });

  it("unblocks a permanent gate when the persisted target snapshot changes and repairs it to the run target", async () => {
    let now = 20;
    await using fixture = createProjectorFixture({
      adapter: new ProjectionAdapter(platform),
      now: () => now,
    });
    const { store, adapter, projector } = fixture;
    createInvocation(store, { platform });
    const firstRef = await projector.ensureInitialCard("run-1");
    const firstToken = actionToken(adapter, "Pause");
    const firstAction = store.getSurfaceActionByTokenSha256(sha256(firstToken)).unwrap();
    expect(store.tryClaimRun({ runId: "run-1", claimerId: "engine", now: ++now })).not.toBeNull();
    adapter.editOperationFailure = new SurfaceOperationUnsupported({
      platform,
      operation: "edit-message",
      message: "unsupported before target repair",
    });
    await expect(projector.ensureInitialCard("run-1")).rejects.toThrow();
    const blocked = store.getSurfaceBinding("run-1").unwrap();
    if (!blocked) throw new Error("Missing blocked binding");
    const injectedToken = `injected-action-${platform}`;
    expect(
      store.createSurfaceAction({
        actionId: `injected-${platform}`,
        tokenSha256: sha256(injectedToken),
        runId: "run-1",
        kind: "pause",
        expectedPlatform: platform,
        expectedUserId: "user-1",
        expectedMessageRef: firstRef,
        expiresAt: now + 10_000,
        consumedAt: null,
        consumedByPlatform: null,
        consumedByUserId: null,
        createdAt: now,
      }),
    ).toBe(true);
    expect(
      appliedSurfaceActionStatus(
        store.applySurfaceAction({
          tokenSha256: sha256(injectedToken),
          platform,
          userId: "user-1",
          messageRef: firstRef,
          now: ++now,
        }),
      ),
    ).toBe("unauthorized");
    store.upsertSurfaceBinding({
      ...blocked,
      target: { ...blocked.target, channelId: "stale-channel" },
    });
    adapter.editOperationFailure = null;
    now += 1;
    await expect(projector.ensureInitialCard("run-1")).resolves.toMatchObject({
      platform,
      channelId: "channel-1",
    });
    const repairedRef = store.getSurfaceBinding("run-1").unwrap()?.messageRef;
    if (!repairedRef) throw new Error("Missing repaired binding ref");
    const repairedToken = actionToken(adapter, "Pause");
    expect(repairedToken).not.toBe(firstToken);
    const repairedAction = store.getSurfaceActionByTokenSha256(sha256(repairedToken)).unwrap();
    expect(repairedAction?.expectedMessageRef).toEqual(repairedRef);
    expect(repairedAction?.expiresAt).toBeGreaterThan(firstAction?.expiresAt ?? 0);
    expect(
      appliedSurfaceActionStatus(
        store.applySurfaceAction({
          tokenSha256: sha256(firstToken),
          platform,
          userId: "user-1",
          messageRef: firstRef,
          now: ++now,
        }),
      ),
    ).toBe("expired");
    expect(
      appliedSurfaceActionStatus(
        store.applySurfaceAction({
          tokenSha256: sha256(repairedToken),
          platform,
          userId: "user-1",
          messageRef: repairedRef,
          now: ++now,
        }),
      ),
    ).toBe("applied");
    expect(store.getSurfaceBinding("run-1").unwrap()).toMatchObject({
      target: { platform, channelId: "channel-1" },
      permanentFailure: null,
    });
  });

  it("authorizes actions only for the correlated identity, platform, and channel, on any message, and commits outbox atomically", async () => {
    await using fixture = createProjectorFixture({
      adapter: new ProjectionAdapter(platform),
      now: () => 20,
    });
    const { store, adapter, projector } = fixture;
    createInvocation(store, { platform });
    const messageRef = await projector.ensureInitialCard("run-1");
    expect(actionLabels(adapter)).toEqual(["Pause", "Cancel"]);
    const tokenSha256 = sha256(actionToken(adapter, "Pause"));
    const otherPlatform = platform === "discord" ? "github" : "discord";
    const wrongPlatformRef: MsgRef =
      otherPlatform === "discord"
        ? { platform: "discord", channelId: "channel-1", messageId: messageRef.messageId }
        : { platform: "github", channelId: "channel-1", messageId: messageRef.messageId };
    const attempts = [
      { platform, userId: "wrong-user", messageRef },
      { platform: otherPlatform, userId: "user-1", messageRef: wrongPlatformRef },
      { platform, userId: "user-1", messageRef: { ...messageRef, channelId: "wrong-channel" } },
    ] as const;
    for (const attempt of attempts) {
      expect(
        appliedSurfaceActionStatus(store.applySurfaceAction({ ...attempt, tokenSha256, now: 21 })),
      ).toBe("unauthorized");
    }
    expect(store.getSurfaceActionByTokenSha256(tokenSha256).unwrap()?.consumedAt).toBeNull();
    expect(
      appliedSurfaceActionStatus(
        store.applySurfaceAction({
          tokenSha256,
          platform,
          userId: "user-1",
          messageRef: { ...messageRef, messageId: "other-copy" },
          now: 22,
        }),
      ),
    ).toBe("applied");
    expect(store.getRun("run-1").unwrap()?.state).toBe("paused");
    expect(store.listPendingActionOutboxEvents(22).unwrap()).toHaveLength(2);
  });

  it.each(["cross-session", "cross-platform"] as const)(
    "preserves an independently selected %s progress target",
    async (targetKind) => {
      let originPlatform: "discord" | "github" = platform;
      if (targetKind === "cross-platform") {
        originPlatform = platform === "discord" ? "github" : "discord";
      }
      await using fixture = createProjectorFixture({
        adapter: new ProjectionAdapter(platform),
        now: () => 20,
      });
      const { store, adapter, projector } = fixture;
      createInvocation(store, {
        platform,
        targetChannelId: "target-channel",
        origin: {
          platform: originPlatform,
          sessionId: "origin-channel",
        },
      });
      const messageRef = await projector.ensureInitialCard("run-1");
      expect(messageRef).toMatchObject({ platform, channelId: "target-channel" });
      expect(store.getRun("run-1").unwrap()).toMatchObject({
        origin: { client: originPlatform, sessionId: "origin-channel" },
        progressTarget: { platform, channelId: "target-channel" },
      });
      if (targetKind === "cross-platform") {
        expect(adapter.contents.at(-1)?.actions).toEqual([]);
      } else {
        const token = actionToken(adapter, "Pause");
        expect(
          appliedSurfaceActionStatus(
            store.applySurfaceAction({
              tokenSha256: sha256(token),
              platform,
              userId: "user-1",
              messageRef,
              now: 21,
            }),
          ),
        ).toBe("applied");
      }
    },
  );

  it("rolls back a permanent gate when atomic action revocation fails", async () => {
    let now = 20;
    await using fixture = createProjectorFixture({
      adapter: new ProjectionAdapter(platform),
      now: () => now,
    });
    const { dbPath, store, adapter, projector } = fixture;
    using inspection = new Database(dbPath);
    createInvocation(store, { platform });
    await projector.ensureInitialCard("run-1");
    const tokenSha256 = sha256(actionToken(adapter, "Pause"));
    const actionBefore = store.getSurfaceActionByTokenSha256(tokenSha256).unwrap();
    expect(store.tryClaimRun({ runId: "run-1", claimerId: "engine", now: ++now })).not.toBeNull();
    adapter.editOperationFailure = new SurfaceOperationUnsupported({
      platform,
      operation: "edit-message",
      message: "unsupported edit",
    });
    inspection.run(`CREATE TRIGGER reject_workflow_action_revocation
        BEFORE UPDATE ON workflow_surface_actions
        BEGIN
          SELECT RAISE(ABORT, 'reject atomic workflow action revocation');
        END`);

    await expect(projector.ensureInitialCard("run-1")).rejects.toThrow(
      "Durable workflow SQLite operation failed",
    );
    expect(store.getSurfaceBinding("run-1").unwrap()?.permanentFailure).toBeNull();
    expect(store.getSurfaceActionByTokenSha256(tokenSha256).unwrap()?.expiresAt).toBe(
      actionBefore?.expiresAt,
    );

    inspection.run("DROP TRIGGER reject_workflow_action_revocation");
    now += 1;
    await expect(projector.ensureInitialCard("run-1")).rejects.toThrow("unsupported edit");
    expect(store.getSurfaceBinding("run-1").unwrap()?.permanentFailure).toMatchObject({
      reason: "unsupported",
    });
    expect(store.getSurfaceActionByTokenSha256(tokenSha256).unwrap()?.expiresAt).toBe(now);
  });
});

it("consumes real Redis actions and projects authorized pause, resume, and cancellation", async () => {
  const f = await createRealCoreBusFixture();
  const store = new DurableWorkflowStore(migratedWorkflowDb(join(f.directory, "actions.sqlite")));
  const adapter = new ProjectionAdapter();
  let rendered = Promise.withResolvers<void>();
  const edit = adapter.editMsg.bind(adapter);
  adapter.editMsg = async (ref, content) => {
    const result = await edit(ref, content);
    rendered.resolve();
    return result;
  };
  const projector = createWorkflowProgressProjectorForTest({
    bus: f.bus,
    store,
    ports: projectionPorts(adapter),
    subscriptionId: "real-action-projector",
    now: () => 20,
    coalesceMs: 1,
    minEditIntervalMs: 0,
  });
  let resolver: Awaited<ReturnType<typeof startWorkflowActionResolver>> | null = null;
  try {
    createInvocation(store);
    const messageRef = await projector.ensureInitialCard("run-1");
    await projector.start();
    resolver = await startWorkflowActionResolver({
      bus: f.bus,
      store,
      subscriptionId: "real-action-resolver",
      now: () => 21,
    });
    const publish = async (actionId: string, userId = "user-1") => {
      const receipt = (
        await f.bus.publish(lilacEventTypes.EvtAdapterActionInvoked, {
          actionId,
          platform: "discord",
          userId,
          messageRef,
          ts: 21,
        })
      ).unwrap();
      await f.waitForCommit(receipt.cursor, "evt.adapter");
    };
    expect(actionLabels(adapter)).toEqual(["Pause", "Cancel"]);
    const initialPause = actionToken(adapter, "Pause");
    await publish(initialPause, "other-user");
    expect(store.getRun("run-1").unwrap()?.state).toBe("queued");
    expect(
      store.getSurfaceActionByTokenSha256(sha256(initialPause)).unwrap()?.consumedAt,
    ).toBeNull();
    for (const [label, state, nextLabels] of [
      ["Pause", "paused", ["Resume", "Cancel"]],
      ["Resume", "queued", ["Pause", "Cancel"]],
      ["Cancel", "cancelled", []],
    ] as const) {
      rendered = Promise.withResolvers<void>();
      const token = actionToken(adapter, label);
      await publish(token);
      await withBusDeadline(rendered.promise, `${label} progress projection`);
      expect(store.getRun("run-1").unwrap()?.state).toBe(state);
      expect(actionLabels(adapter)).toEqual([...nextLabels]);
      expect(store.getSurfaceActionByTokenSha256(sha256(token)).unwrap()?.consumedAt).toBe(21);
    }
    expect(adapter.contents.at(-1)?.text).toContain("**Cancelled**");
    expect(store.listPendingActionOutboxEvents(100).unwrap()).toEqual([]);
    const watermark = await f.raw.watermark!("evt.workflow");
    await publish(initialPause);
    expect(store.getRun("run-1").unwrap()?.state).toBe("cancelled");
    expect(await f.raw.watermark!("evt.workflow")).toBe(watermark);
  } finally {
    await resolver?.stop();
    await projector.stop();
    store.close();
    await f.close();
  }
}, 15_000);
