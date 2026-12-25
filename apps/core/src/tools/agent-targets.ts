import fs from "node:fs/promises";
import path from "node:path";
import type { AdapterPlatform } from "@stanley2058/lilac-event-bus";
import type { Level1ExecutionRequestContext } from "@stanley2058/lilac-plugin-runtime";
import { Result, TaggedError, type Result as ResultType } from "better-result";

import { isAdapterPlatform } from "@stanley2058/lilac-event-bus/is-adapter-platform";
import type { NativeSearchService } from "@stanley2058/lilac-surface-native/search";
import type { SurfaceThreadControlResolver } from "@stanley2058/lilac-surface-contracts/runtime-descriptor";
import type {
  SurfaceThreadControlPort,
  ThreadControlCaller,
} from "@stanley2058/lilac-surface-contracts/thread-control";
import type { RegisteredSurfacePlatform } from "@stanley2058/lilac-surface-contracts/types";
import type { DurableWorkflowStore } from "@stanley2058/lilac-workflow/durable-workflow-store";
import { sha256 } from "@stanley2058/lilac-workflow/workflow-definition";
import type { WorkflowOperation, WorkflowRun } from "@stanley2058/lilac-workflow/workflow-domain";
import { preserveToolPanic } from "@stanley2058/lilac-utils/tool-result-adapters";

export class TargetInputInvalid extends TaggedError("TargetInputInvalid")<{
  readonly message: string;
}> {}

export class TargetUnavailable extends TaggedError("TargetUnavailable")<{
  readonly message: string;
}> {}

export class TargetDenied extends TaggedError("TargetDenied")<{
  readonly message: string;
}> {}

export class TargetOperationFailed extends TaggedError("TargetOperationFailed")<{
  readonly message: string;
}> {}

export type TargetError =
  | TargetInputInvalid
  | TargetUnavailable
  | TargetDenied
  | TargetOperationFailed;

export const TERMINAL_RUN_STATES: ReadonlySet<WorkflowRun["state"]> = new Set([
  "succeeded",
  "failed",
  "cancelled",
]);

export function invalid(message: string) {
  return Result.err(new TargetInputInvalid({ message }));
}

export function unavailable(message: string) {
  return Result.err(new TargetUnavailable({ message }));
}

export function denied(message: string) {
  return Result.err(new TargetDenied({ message }));
}

export function storeFailure(error: Error): TargetOperationFailed {
  return new TargetOperationFailed({ message: preserveToolPanic(error).message });
}

export type ThreadAccess = {
  readonly port: SurfaceThreadControlPort;
  readonly caller: ThreadControlCaller;
};

export type RunIdentity = {
  readonly platform: AdapterPlatform;
  readonly userId: string;
};

export type AgentTargetsOptions = {
  readonly cwd: string;
  /** "primary" or the calling run's permission profile name. */
  readonly runProfile: string;
  readonly canControl: boolean;
  readonly requestContext: Level1ExecutionRequestContext<RegisteredSurfacePlatform>;
  readonly workflows?: DurableWorkflowStore;
  readonly threadControl?: SurfaceThreadControlResolver;
  readonly native?: Pick<NativeSearchService, "linkedDiscordIds">;
};

/**
 * `context` and `orchestrate` share these rules, so a target one of them can act on is the same
 * target the other can read.
 */
export function createAgentTargets(options: AgentTargetsOptions) {
  const { requestContext } = options;

  /**
   * A primary run's initiator is trusted only after its ingress was verified. A child's initiator
   * comes from its durable workflow origin, which Core wrote.
   */
  function identity(): RunIdentity | null {
    const initiator = requestContext.requestInitiator;
    if (!initiator || !isAdapterPlatform(initiator.platform)) return null;
    if (options.runProfile === "primary" && requestContext.serverOwnedRequest !== true) return null;
    return { platform: initiator.platform, userId: initiator.userId };
  }

  /** Links are looked up on each use, so an unlinked account stops working. */
  async function userIdsOn(
    known: RunIdentity,
    platform: AdapterPlatform,
  ): Promise<ResultType<readonly string[], TargetError>> {
    if (platform === known.platform) return Result.ok([known.userId]);
    const native = options.native;
    if (platform !== "discord" || known.platform !== "native" || !native) return Result.ok([]);
    const linked = await native.linkedDiscordIds(known.userId);
    return linked.mapError(
      () =>
        new TargetUnavailable({
          message: "The account provider is unavailable, so linked accounts are unknown; try again",
        }),
    );
  }

  async function threadAccess(
    platform?: AdapterPlatform,
  ): Promise<ResultType<ThreadAccess | null, TargetError>> {
    const known = identity();
    const resolver = options.threadControl;
    if (!known || !resolver) return Result.ok(null);
    const surface = platform ?? known.platform;
    const userIds = await userIdsOn(known, surface);
    return userIds.map(([userId]) => {
      const port = userId ? resolver.resolve(surface) : null;
      if (!userId || !port) return null;
      return {
        port,
        caller: {
          userId,
          sourceThreadId: requestContext.requestInitiatorSessionId ?? requestContext.sessionId,
          ...(surface !== known.platform && known.platform === "native"
            ? { source: { platform: "native" as const, userId: known.userId } }
            : {}),
        },
      };
    });
  }

  /**
   * A Discord run may read a native thread that relayed into its own channel, as that thread's
   * user. Discord runs have no verified initiator, so the relay record is the only authority.
   */
  function relayedThreadAccess(threadId: string): ThreadAccess | null {
    if (requestContext.requestClient !== "discord") return null;
    const resolver = options.threadControl;
    const channelId = requestContext.requestInitiatorSessionId ?? requestContext.sessionId;
    const sources = resolver?.resolve("discord")?.relaySources?.(channelId) ?? [];
    const source = sources.find((candidate) => candidate.threadId === threadId);
    const port = source ? resolver?.resolve(source.platform) : null;
    if (!source || !port) return null;
    return {
      port,
      caller: { userId: source.userId, sourceThreadId: source.threadId, relayed: true },
    };
  }

  async function requireThreadAccess(
    platform: AdapterPlatform,
  ): Promise<ResultType<ThreadAccess, TargetError>> {
    return (await threadAccess(platform)).andThen((access) => {
      if (access) return Result.ok(access);
      if (platform !== "discord") return unavailable(`This run cannot reach ${platform} threads`);
      return unavailable(
        "This run cannot reach Discord threads; a native user reaches them only through a linked Discord account",
      );
    });
  }

  function runSurface(run: WorkflowRun): AdapterPlatform | undefined {
    const client = run.origin.client;
    return client && client !== "unknown" && isAdapterPlatform(client) ? client : undefined;
  }

  function requireWorkflows(): ResultType<DurableWorkflowStore, TargetError> {
    return options.workflows
      ? Result.ok(options.workflows)
      : unavailable("Workflows are unavailable");
  }

  function loadRun(id: string): ResultType<WorkflowRun, TargetError> {
    return Result.gen(function* () {
      const workflows = yield* requireWorkflows();
      const run = yield* workflows.getRun(id).mapError(storeFailure);
      if (!run) return unavailable(`No workflow run has id ${id}`);
      return Result.ok(run);
    });
  }

  function operations(run: WorkflowRun): ResultType<WorkflowOperation[], TargetError> {
    return Result.gen(function* () {
      const workflows = yield* requireWorkflows();
      return workflows.listOperations(run.runId, { limit: 1_000 }).mapError(storeFailure);
    });
  }

  function latestAgentOperation(run: WorkflowRun) {
    return operations(run).map(
      (listed) =>
        listed.filter((operation) => operation.kind === "agent" && operation.requestId).at(-1) ??
        null,
    );
  }

  function rootSession(run: WorkflowRun): ResultType<string, TargetError> {
    return Result.gen(function* () {
      const workflows = yield* requireWorkflows();
      const visited = new Set<string>();
      let current = run;
      while (current.completionTarget.kind === "live_parent") {
        if (visited.has(current.runId)) break;
        visited.add(current.runId);
        const target = current.completionTarget;
        const parentOperation = yield* workflows
          .getOperationByRequestId(target.parentRequestId)
          .mapError(storeFailure);
        if (!parentOperation) return Result.ok(target.parentSessionId);
        const parent = yield* workflows.getRun(parentOperation.runId).mapError(storeFailure);
        if (!parent) return Result.ok(target.parentSessionId);
        current = parent;
      }
      return Result.ok(current.origin.sessionId ?? "");
    });
  }

  function callerRootSession(): ResultType<string, TargetError> {
    return Result.gen(function* () {
      if (options.runProfile === "primary" || !options.workflows)
        return Result.ok(requestContext.sessionId);
      const operation = yield* options.workflows
        .getOperationByRequestId(requestContext.requestId)
        .mapError(storeFailure);
      if (!operation) return Result.ok(requestContext.sessionId);
      return rootSession(yield* loadRun(operation.runId));
    });
  }

  async function projectScope(): Promise<ResultType<string, TargetError>> {
    const resolved = await Result.tryPromise({
      try: () => fs.realpath(path.resolve(options.cwd)),
      catch: (cause) =>
        new TargetUnavailable({
          message: `Workflow project root is unavailable: ${String(cause)}`,
        }),
    });
    return resolved.map((root) => `project:${sha256(root)}`);
  }

  async function authorizeWorkflowRead(run: WorkflowRun) {
    return Result.gen(async function* () {
      const workflows = yield* requireWorkflows();
      const revision = yield* workflows.getRevision(run.revisionId).mapError(storeFailure);
      const scope = yield* Result.await(projectScope());
      if (revision?.canonicalProjectId !== scope)
        return denied("The workflow run is outside this run's project");
      return Result.ok(revision);
    });
  }

  async function authorizeSubagentRead(run: WorkflowRun) {
    return Result.gen(async function* () {
      const root = yield* rootSession(run);
      if (root === (yield* callerRootSession())) return Result.ok(undefined);
      // The run's own surface decides; a thread id on another surface could name a different thread.
      const access = yield* Result.await(threadAccess(runSurface(run)));
      const readable = access
        ? await access.port.read(access.caller, root, {
            view: "messages",
            limit: 1,
            maxCharsPerItem: 1,
          })
        : null;
      const allowed = readable?.match({ ok: () => true, err: () => false }) ?? false;
      if (allowed) return Result.ok(undefined);
      return denied("The subagent belongs to a conversation this run cannot read");
    });
  }

  function callerRunId(): ResultType<string | null, TargetError> {
    if (options.runProfile === "primary" || !options.workflows) return Result.ok(null);
    return options.workflows
      .getOperationByRequestId(requestContext.requestId)
      .mapError(storeFailure)
      .map((operation) => operation?.runId ?? null);
  }

  function authorizeSubagentControl(
    run: WorkflowRun,
  ): ResultType<Extract<WorkflowRun["completionTarget"], { kind: "live_parent" }>, TargetError> {
    if (!options.canControl) return denied("This run can only read targets");
    if (
      run.completionTarget.kind !== "live_parent" ||
      run.completionTarget.parentSessionId !== requestContext.sessionId
    )
      return denied("Only the conversation that launched this subagent can control it");
    return Result.ok(run.completionTarget);
  }

  return {
    identity,
    userIdsOn,
    threadAccess,
    relayedThreadAccess,
    requireThreadAccess,
    requireWorkflows,
    loadRun,
    latestAgentOperation,
    callerRootSession,
    projectScope,
    authorizeWorkflowRead,
    authorizeSubagentRead,
    authorizeSubagentControl,
    callerRunId,
  };
}
