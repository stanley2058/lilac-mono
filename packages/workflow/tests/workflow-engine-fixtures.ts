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
import {
  createWorkflowTestBlobStore,
  workflowArtifactReferenceForTest,
} from "./workflow-test-blob-store";
import { canonicalJsonSha256, sha256 } from "../src/workflow-definition";
import { type WorkflowCompletionTarget } from "../src/workflow-domain";
import {
  compileWorkflowSourceResult,
  parseWorkflowCallSiteManifestUnchecked,
} from "../src/workflow-source-compiler";

export function compileWorkflowSource(source: string, sourceSha256: string): string {
  const result = compileWorkflowSourceResult(source, sourceSha256);
  if (result.status === "error") throw result.error;
  return result.value;
}

export function parseWorkflowCallSiteManifest(source: string) {
  const result = parseWorkflowCallSiteManifestUnchecked(source);
  if (result.status === "error") throw result.error;
  return result.value;
}
export const HASH_A = "a".repeat(64);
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
  async retireConsumerGroup() {
    return "absent" as const;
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
  async retireConsumerGroup() {
    return "absent" as const;
  }
  async close() {
    this.subscriptions.clear();
  }
}
export class OutageRawBus extends LiveCapturingRawBus {
  readonly failedPublications: string[] = [];
  failedFetches = 0;
  outputSubscriptions = 0;
  failedOutputSubscriptions = 0;
  private away: PromiseWithResolvers<never> | null = null;
  private outage = Promise.withResolvers<never>();
  goAway(): void {
    this.away = this.outage;
    this.outage.promise.catch(() => undefined);
    this.outage.reject(new Error("Connection is closed."));
  }
  comeBack(): void {
    this.away = null;
    this.outage = Promise.withResolvers<never>();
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
  /** The engine reports a broken lifecycle as fatal, so only the output ends here. */
  override async openTestSubscription(
    topic: string,
    options: SubscriptionOptions,
    handler: TestRawMessageHandler,
  ) {
    if (this.away && topic.startsWith("out.req.")) {
      this.failedOutputSubscriptions += 1;
      return await this.away.promise;
    }
    const subscription = await super.openTestSubscription(topic, options, handler);
    if (!topic.startsWith("out.req.")) return subscription;
    this.outputSubscriptions += 1;
    return { ...subscription, done: this.outage.promise };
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
export function createTrustedRun(
  store: DurableWorkflowStore,
  runId = "run-1",
  args: Record<string, boolean> = {},
  outputLimits: {
    operation: number;
    result: number;
  } = { operation: 10000, result: 10000 },
  completionTarget: WorkflowCompletionTarget = { kind: "detached" },
  editing = false,
  canonicalWorkspaceRoot = process.cwd(),
  mixedEditing = false,
  operationIdleTimeoutMs = 2000,
  originUserId: string | null = "user-1",
) {
  const inputSchema = {
    type: "object",
    additionalProperties: false,
    properties: { timeout: { type: "boolean" } },
  };
  const resources = normalizeWorkflowResourcePolicy({
    agents: {
      maxConcurrent: mixedEditing ? 3 : editing ? 1 : 2,
      maxTotal: 4,
    },
    maxNestingDepth: 4,
    operationIdleTimeoutMs,
    waits: ["reply", "sleep"],
  });
  const limits = {
    maxSourceBytes: 100000,
    maxInputBytes: 10000,
    maxOperationOutputBytes: outputLimits.operation,
    maxResultBytes: outputLimits.result,
  };
  const revision = {
    revisionId: "revision-1",
    canonicalProjectId: "project-1",
    canonicalWorkspaceRoot,
    scope: "project" as const,
    normalizedPath: "audit.js",
    name: "audit",
    snapshotArtifact: workflowArtifactReferenceForTest(`workflow-source:${HASH_A}`),
    sourceSha256: HASH_A,
    inputSchemaSha256: canonicalJsonSha256(inputSchema),
    resourcePolicySha256: canonicalJsonSha256({ resources, limits }),
    metadata: { name: "audit", description: "Audit" },
    inputSchema,
    resources,
    limits,
    runtimeVersion: "lilac-workflow-js-v4",
    createdAt: 1,
  };
  const invocation = store.createInvocation({
    revision,
    run: {
      runId,
      revisionId: revision.revisionId,
      state: "queued",
      inputSchemaSnapshot: revision.inputSchema,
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
      progressTarget: null,
      terminalDetail: null,
      result: null,
      resultArtifact: null,
      claimedBy: null,
      claimedAt: null,
      createdAt: 1,
      startedAt: null,
      updatedAt: 1,
      terminalAt: null,
    },
  });
  return invocation;
}
export const createApprovedRun = createTrustedRun;
export async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for workflow state");
    // test-wait-justification: polls workflow state produced by the engine's independently scheduled worker loop
    await Bun.sleep(10);
  }
}
export function persistedAgentInput(prompt: string, editing = false, cwd = process.cwd()) {
  return {
    prompt,
    options: {
      profile: editing ? "general" : "explore",
      cwd,
    },
  };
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
export function compileTestWorkflow(source: string): string {
  return compileWorkflowSource(source, sha256(source));
}
export function agentWorkflowSource(
  prompt = "inspect",
  options = '{ profile: "explore" }',
): string {
  return workflowSource("agent", `return await agent(${JSON.stringify(prompt)}, ${options});`);
}
export function firstOperationId(source: string): string {
  const callSite = parseWorkflowCallSiteManifest(compileTestWorkflow(source))[0];
  if (!callSite) throw new Error("Test workflow has no host call");
  return `wfop:${sha256(`root:${callSite.callSiteId}:0`).slice(0, 40)}`;
}
