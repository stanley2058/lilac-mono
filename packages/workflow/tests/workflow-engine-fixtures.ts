import { expect } from "bun:test";
import { normalizeWorkflowResourcePolicy } from "./workflow-store-test-helpers";
import {
  lilacEventTypes,
  type FetchOptions,
  type Message,
  type PublishOptions,
  type RawBus,
  type SubscriptionOptions,
} from "@stanley2058/lilac-event-bus";
import {
  subscribeForTest,
  type TestRawMessageHandler,
} from "../../event-bus/tests/helpers/result-raw-bus";
import { DurableWorkflowStore } from "../src/durable-workflow-store";
import { revision, run } from "./helpers/workflow-records";
import { createWorkflowTestBlobStore } from "./workflow-test-blob-store";
import { canonicalJsonSha256, sha256 } from "../src/workflow-definition";
import { type WorkflowCompletionTarget, type WorkflowRun } from "../src/workflow-domain";
import type { WorkflowEngine } from "../src/workflow-engine";
import { compileWorkflowSourceResult } from "../src/workflow-source-compiler";

export const blobStore = await createWorkflowTestBlobStore();
export class HandoffInterceptStore extends DurableWorkflowStore {
  beforeHandoff: (() => void) | null = null;
  override getWorkflowRequestDispatchHandoff(
    input: Parameters<DurableWorkflowStore["getWorkflowRequestDispatchHandoff"]>[0],
  ) {
    const intercept = this.beforeHandoff;
    this.beforeHandoff = null;
    intercept?.();
    return super.getWorkflowRequestDispatchHandoff(input);
  }
}
export class HeartbeatTrackingWorkflowStore extends DurableWorkflowStore {
  readonly runClaimRefreshes: number[] = [];
  private queuedScanObserver: {
    resolve: () => void;
    error?: Error;
  } | null = null;
  observeNextQueuedScan(error?: Error): Promise<void> {
    return new Promise((resolve) => {
      this.queuedScanObserver = { resolve, ...(error ? { error } : {}) };
    });
  }
  override listRuns(options?: Parameters<DurableWorkflowStore["listRuns"]>[0]) {
    const runs = super.listRuns(options);
    if (options?.state === "queued" && this.queuedScanObserver) {
      const observer = this.queuedScanObserver;
      this.queuedScanObserver = null;
      queueMicrotask(observer.resolve);
      if (observer.error) throw observer.error;
    }
    return runs;
  }
  override refreshRunClaim(runId: string, claimerId: string, now: number): boolean {
    this.runClaimRefreshes.push(now);
    return super.refreshRunClaim(runId, claimerId, now);
  }
}
export class CapturingRawBus implements RawBus {
  readonly messages: Array<Omit<Message<unknown>, "id" | "ts">> = [];
  readonly history: Message<unknown>[] = [];
  readonly subscriptionOptions: Array<{ topic: string; options: SubscriptionOptions }> = [];
  subscribe = subscribeForTest;
  async publish<TData>(message: Omit<Message<TData>, "id" | "ts">, _options: PublishOptions) {
    this.messages.push(message);
    return { id: `${this.messages.length}-0`, cursor: `${this.messages.length}-0` };
  }
  async openTestSubscription(
    topic: string,
    options: SubscriptionOptions,
    _handler: TestRawMessageHandler,
  ) {
    this.subscriptionOptions.push({ topic, options });
    return { stop: async () => {} };
  }
  async fetch(topic: string, _options: FetchOptions) {
    return {
      messages: this.history
        .filter((message) => message.topic === topic)
        .map((msg) => ({ msg, cursor: msg.id })),
    };
  }
  async watermark(topic: string) {
    return this.history.filter((message) => message.topic === topic).at(-1)?.id ?? null;
  }
  async trimBeforeCheckpoint() {
    return 0;
  }
  async close() {}
}
export class LiveCapturingRawBus implements RawBus {
  readonly messages: Array<Omit<Message<unknown>, "id" | "ts">> = [];
  readonly subscriptionOptions: Array<{ topic: string; options: SubscriptionOptions }> = [];
  subscribe = subscribeForTest;
  private sequence = 0;
  private readonly subscriptions = new Set<{
    topic: string;
    handler: TestRawMessageHandler;
  }>();
  async publish<TData>(message: Omit<Message<TData>, "id" | "ts">, options: PublishOptions) {
    this.messages.push(message);
    const id = `${++this.sequence}-0`;
    const stored: Message<TData> = { ...message, id, ts: Date.now(), topic: options.topic };
    for (const subscription of this.subscriptions) {
      if (subscription.topic === options.topic) {
        await subscription.handler(stored, id);
      }
    }
    return { id, cursor: id };
  }
  async openTestSubscription(
    topic: string,
    options: SubscriptionOptions,
    handler: TestRawMessageHandler,
  ) {
    this.subscriptionOptions.push({ topic, options });
    const subscription = { topic, handler };
    this.subscriptions.add(subscription);
    return { stop: async () => void this.subscriptions.delete(subscription) };
  }
  async fetch(_topic: string, _options: FetchOptions) {
    return { messages: [] };
  }
  async watermark(_topic: string) {
    return this.sequence ? `${this.sequence}-0` : null;
  }
  async trimBeforeCheckpoint() {
    return 0;
  }
  async close() {
    this.subscriptions.clear();
  }
}
export class OutageRawBus extends LiveCapturingRawBus {
  readonly failedPublications: string[] = [];
  failedFetches = 0;
  outputSubscriptions = 0;
  private away: PromiseWithResolvers<never> | null = null;
  private readonly outputInterruptions = new Set<(interrupted: boolean) => void>();
  goAway(): void {
    this.away = Promise.withResolvers<never>();
    this.away.promise.catch(() => undefined);
    this.away.reject(new Error("Connection is closed."));
    for (const tell of this.outputInterruptions) tell(true);
  }
  comeBack(): void {
    this.away = null;
    for (const tell of this.outputInterruptions) tell(false);
  }
  override async publish<TData>(
    message: Omit<Message<TData>, "id" | "ts">,
    options: PublishOptions,
  ) {
    if (this.away) {
      this.failedPublications.push(message.type);
      return await this.away.promise;
    }
    return await super.publish(message, options);
  }
  override async fetch(topic: string, options: FetchOptions) {
    if (!this.away) return await super.fetch(topic, options);
    this.failedFetches += 1;
    return await this.away.promise;
  }
  override async openTestSubscription(
    topic: string,
    options: SubscriptionOptions,
    handler: TestRawMessageHandler,
  ) {
    if (this.away && topic.startsWith("out.req.")) {
      return await this.away.promise;
    }
    const subscription = await super.openTestSubscription(topic, options, handler);
    if (!topic.startsWith("out.req.")) return subscription;
    this.outputSubscriptions += 1;
    if (options.onInterruption) this.outputInterruptions.add(options.onInterruption);
    return subscription;
  }
}
export class FailingWorkflowRunPublishRawBus extends LiveCapturingRawBus {
  runPublishFailures = 0;
  readonly durableFailurePublishAttempted = Promise.withResolvers<void>();
  override async publish<TData>(
    message: Omit<Message<TData>, "id" | "ts">,
    options: PublishOptions,
  ) {
    if (message.type === lilacEventTypes.EvtWorkflowRunChanged) {
      this.runPublishFailures += 1;
      if (this.runPublishFailures === 2) this.durableFailurePublishAttempted.resolve();
      throw new Error("workflow run publication failed");
    }
    return await super.publish(message, options);
  }
}
export class DeferredInterruptFailureRawBus extends LiveCapturingRawBus {
  readonly interruptStarted = Promise.withResolvers<void>();
  readonly releaseInterrupt = Promise.withResolvers<void>();
  requestSubscriptionStops = 0;
  interruptDispatchEpoch: string | undefined;
  private interruptFailed = false;
  override async publish<TData>(
    message: Omit<Message<TData>, "id" | "ts">,
    options: PublishOptions,
  ) {
    if (message.type === lilacEventTypes.CmdRequestMessage) {
      const data = message.data;
      if (
        typeof data === "object" &&
        data !== null &&
        "queue" in data &&
        data.queue === "interrupt" &&
        // engine.stop() sends another interrupt if the run has not left its active set yet.
        !this.interruptFailed
      ) {
        this.interruptFailed = true;
        this.interruptDispatchEpoch = message.headers?.workflow_dispatch_epoch;
        this.interruptStarted.resolve();
        await this.releaseInterrupt.promise;
        throw new Error("interrupt publication unavailable");
      }
    }
    return await super.publish(message, options);
  }
  override async openTestSubscription(
    topic: string,
    options: SubscriptionOptions,
    handler: TestRawMessageHandler,
  ) {
    const subscription = await super.openTestSubscription(topic, options, handler);
    if (topic === "evt.workflow") return subscription;
    return {
      stop: async () => {
        this.requestSubscriptionStops += 1;
        return await subscription.stop();
      },
    };
  }
}
export function createApprovedRun(
  store: DurableWorkflowStore,
  runId = "run-1",
  options: {
    args?: Record<string, boolean>;
    maxOutputBytes?: number;
    maxTotalAgents?: number;
    completionTarget?: WorkflowCompletionTarget;
    progressTarget?: WorkflowRun["progressTarget"];
    canonicalWorkspaceRoot?: string;
    operationIdleTimeoutMs?: number;
    originUserId?: string | null;
  } = {},
) {
  const {
    args = {},
    maxOutputBytes = 10000,
    maxTotalAgents = 4,
    completionTarget = { kind: "detached" },
    progressTarget = null,
    canonicalWorkspaceRoot = process.cwd(),
    operationIdleTimeoutMs = 2000,
    originUserId = "user-1",
  } = options;
  const inputSchema = {
    type: "object",
    additionalProperties: false,
    properties: { timeout: { type: "boolean" } },
  };
  const resources = normalizeWorkflowResourcePolicy({
    agents: { maxConcurrent: 2, maxTotal: maxTotalAgents },
    maxNestingDepth: 4,
    operationIdleTimeoutMs,
    waits: ["reply", "sleep"],
  });
  const base = revision();
  const limits = {
    ...base.limits,
    maxOperationOutputBytes: maxOutputBytes,
    maxResultBytes: maxOutputBytes,
  };
  return store.createInvocation({
    revision: {
      ...base,
      canonicalWorkspaceRoot,
      inputSchemaSha256: canonicalJsonSha256(inputSchema),
      resourcePolicySha256: canonicalJsonSha256({ resources, limits }),
      inputSchema,
      resources,
      limits,
      createdAt: 1,
    },
    run: {
      ...run(runId, base.revisionId),
      inputSchemaSnapshot: inputSchema,
      args,
      argsSha256: canonicalJsonSha256(args),
      origin: {
        requestId: "origin-1",
        sessionId: "channel-1",
        client: "discord",
        userId: originUserId,
        projectCwd: canonicalWorkspaceRoot,
      },
      completionTarget,
      progressTarget,
      createdAt: 1,
      updatedAt: 1,
    },
  });
}
type AgentDispatch = Parameters<
  NonNullable<ConstructorParameters<typeof WorkflowEngine>[0]["dispatchAgentRequest"]>
>[0];

export function claimDispatch(
  store: DurableWorkflowStore,
  { requestId, dispatchEpoch, run, operation }: AgentDispatch,
  ownerId: string,
  now: number,
) {
  const { runId } = run;
  const { operationId } = operation;
  const runOwnerId = store.getRun(runId).unwrap()?.claimedBy;
  if (!runOwnerId) throw new Error("Missing run owner");
  expect(
    store.claimWorkflowRequestPromptPublication({ requestId, runId, operationId, runOwnerId, now }),
  ).toBe(true);
  expect(store.claimWorkflowRequest({ requestId, dispatchEpoch, ownerId, now })).toBe(true);
  return { requestId, runId, operationId, dispatchEpoch };
}

export function cancelledOnAbort(
  signal: AbortSignal,
  detail: string,
): ReturnType<
  NonNullable<ConstructorParameters<typeof WorkflowEngine>[0]["dispatchAgentRequest"]>
> {
  return new Promise((resolve) => {
    signal.addEventListener(
      "abort",
      () => resolve({ state: "cancelled", output: "", detail, usage: null }),
      { once: true },
    );
  });
}

export function persistedAgentInput(prompt: string) {
  return { prompt, options: { profile: "explore", cwd: process.cwd() } };
}
export function workflowSource(bindings: string, body: string): string {
  return `import { defineWorkflow } from "@lilac/workflow";
export default defineWorkflow({
  async run({ ${bindings} }) {
    ${body}
  },
});
`;
}
export function compileTestWorkflow(source: string) {
  return compileWorkflowSourceResult(source, sha256(source)).unwrap();
}
export function agentWorkflowSource(
  prompt = "inspect",
  options = '{ profile: "explore" }',
): string {
  return workflowSource("agent", `return await agent(${JSON.stringify(prompt)}, ${options});`);
}
export function firstOperationId(source: string): string {
  const callSite = compileTestWorkflow(source).callSites[0];
  if (!callSite) throw new Error("Test workflow has no host call");
  return `wfop:${sha256(`root:${callSite.callSiteId}:0`).slice(0, 40)}`;
}
