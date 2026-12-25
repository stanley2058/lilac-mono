import { tool } from "ai";
import { z } from "zod";
import { lilacEventTypes, type LilacBus } from "@stanley2058/lilac-event-bus";
import {
  createLogger,
  formatTaggedErrorForLog,
  MODEL_REASONING_EFFORTS,
  resolveSubagentPermissionProfileName,
  type CoreConfig,
} from "@stanley2058/lilac-utils";
import type { Level1ExecutionRequestContext } from "@stanley2058/lilac-plugin-runtime";
import { Result, type Result as ResultType } from "better-result";

import { deriveRequestDeliveryId } from "@stanley2058/lilac-event-bus/request-delivery-id";
import type { SurfaceThreadControlResolver } from "@stanley2058/lilac-surface-contracts/runtime-descriptor";
import type {
  ThreadInterruptResult,
  ThreadSendResult,
} from "@stanley2058/lilac-surface-contracts/thread-control";
import {
  formatThreadRef,
  parseThreadRef,
  type ThreadRef,
} from "@stanley2058/lilac-surface-contracts/thread-ref";
import type { RegisteredSurfacePlatform } from "@stanley2058/lilac-surface-contracts/types";
import type { SubagentReader } from "@stanley2058/lilac-surface-native/subagents";
import type { DurableWorkflowStore } from "@stanley2058/lilac-workflow/durable-workflow-store";
import { followUpRunSettings } from "@stanley2058/lilac-workflow/subagent-follow-up";
import { sha256 } from "@stanley2058/lilac-workflow/workflow-definition";
import {
  SUBAGENT_RUN_ID_PREFIX,
  type WorkflowOperation,
  type WorkflowRun,
} from "@stanley2058/lilac-workflow/workflow-domain";
import type { WorkflowProgressCardService } from "@stanley2058/lilac-workflow/workflow-progress-projector";
import { cancelWorkflowRun } from "@stanley2058/lilac-workflow/workflow-run-cancel";
import {
  createAgentTargets,
  denied,
  invalid,
  storeFailure,
  TargetDenied,
  TargetInputInvalid,
  TargetOperationFailed,
  TERMINAL_RUN_STATES,
  unavailable,
  type AgentTargetsOptions,
  type TargetError,
  type ThreadAccess,
} from "./agent-targets";
import {
  buildSubagentDelegationRegistration,
  type SubagentDelegationHandle,
  type SubagentDelegationRegistration,
} from "@stanley2058/lilac-workflow/subagent-delegation";
import {
  delegablePermissionProfiles,
  modelProviderOptionsInputSchema,
  parseSubagentDepth,
  subagentModelSelectionIssue,
} from "./subagent";
import { adaptToolResultToHost } from "@stanley2058/lilac-utils/tool-result-adapters";
import { parseDiscordMessageTarget } from "@stanley2058/lilac-surface-contracts/discord/discord-tool-targets";

export const orchestrateActions = ["send", "interrupt", "create"] as const;
export type OrchestrateAction = (typeof orchestrateActions)[number];
const CONTROL_ACTIONS = ["send", "interrupt"] as const satisfies readonly OrchestrateAction[];

function orchestrateModeDescription(options: {
  readonly isPrimary: boolean;
  readonly canRelayDiscord: boolean;
}): string {
  if (!options.isPrimary) {
    return "send: 'auto' (default: steer live subagent or start idle follow-up), 'queue' (wait for active run), or 'steer' (steer live subagent; idle subagent gets follow-up).";
  }
  if (options.canRelayDiscord) {
    return "send: 'auto' (default: steer live or start idle on subagents/native; normal admission on Discord, which may queue), 'queue' (wait for active run; unavailable on Discord), or 'steer' (steer live; idle subagent gets follow-up; idle native thread may start a run per deployment policy).";
  }
  return "send: 'auto' (default: steer live or start idle), 'queue' (wait for active run), or 'steer' (steer live; idle subagent gets follow-up; idle native thread may start a run per deployment policy).";
}

function createOrchestrateInputSchema(
  actions: readonly [OrchestrateAction, ...OrchestrateAction[]],
  options: { readonly isPrimary: boolean; readonly canRelayDiscord: boolean } = {
    isPrimary: true,
    canRelayDiscord: true,
  },
) {
  return z.strictObject({
    action: z.enum(actions),
    ref: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .optional()
      .describe("send/interrupt: ref from context or subagent_delegate."),
    message: z
      .string()
      .min(1)
      .max(65_536)
      .optional()
      .describe("send: body. create: first message."),
    title: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe("create: optional title (auto-titled only if first message starts a run)."),
    mode: z
      .enum(["auto", "queue", "steer"])
      .optional()
      .describe(orchestrateModeDescription(options)),
    model: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe("subagent send: alias or provider/model (omit to keep current)."),
    reasoning: z
      .enum(MODEL_REASONING_EFFORTS)
      .optional()
      .describe("subagent send: reasoning override (carries over if model unchanged)."),
    options: modelProviderOptionsInputSchema
      .optional()
      .describe(
        "subagent send: provider options JSON (replaces prior; {} clears; carries over on same provider). See model_catalog.",
      ),
    commandId: z.string().min(1).max(128).optional().describe("send/create: idempotency key."),
    runId: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe("interrupt (threads): stop only if this run is active."),
  });
}

export type OrchestrateInput = z.output<ReturnType<typeof createOrchestrateInputSchema>>;
type SendInput = OrchestrateInput & { readonly message: string };

export function formatOrchestrateToolArgs(input: unknown): string {
  const decoded = createOrchestrateInputSchema(orchestrateActions).safeParse(input);
  if (!decoded.success) return "orchestrate";
  const { action, ref, title } = decoded.data;
  return [action, ref ?? title].filter(Boolean).join(" ");
}

type DelegateHandler = (
  registration: SubagentDelegationRegistration,
) => Promise<SubagentDelegationHandle>;

export type OrchestrateToolOptions = {
  readonly config: CoreConfig;
  readonly cwd: string;
  /** "primary" or the calling run's permission profile name. */
  readonly runProfile: string;
  readonly idleTimeoutMs: number;
  readonly maxDepth: number;
  readonly requestContext: Level1ExecutionRequestContext<RegisteredSurfacePlatform>;
  readonly workflows?: DurableWorkflowStore;
  readonly liveSubagents?: () => SubagentReader | undefined;
  readonly threadControl?: SurfaceThreadControlResolver;
  /** Whether a request delivery was already accepted, so a keyed retry is not sent twice. */
  readonly requestDeliveryKnown?: (requestDeliveryId: string) => boolean;
  readonly bus?: LilacBus;
  readonly progressCards?: Pick<WorkflowProgressCardService, "requestProjection">;
  readonly native?: AgentTargetsOptions["native"];
  readonly delegate?: DelegateHandler;
  readonly now?: () => number;
};

const logger = createLogger({ module: "tool:orchestrate" });

type SurfaceThreadRef = ThreadRef & { readonly kind: "native" | "discord" };

function isThreadRef(ref: ThreadRef): ref is SurfaceThreadRef {
  return ref.kind !== "run";
}

/** A send with model settings starts a new run on them instead of steering the current one. */
function changesModelSettings(input: OrchestrateInput): boolean {
  return input.model !== undefined || input.reasoning !== undefined || input.options !== undefined;
}

type OrchestrateOutcome = {
  readonly kind: "subagent" | "workflow" | "thread";
  readonly ref?: string;
  readonly runId?: string;
} & (Pick<ThreadSendResult, "disposition"> | Pick<ThreadInterruptResult, "status">);

export function createOrchestrateTool(options: OrchestrateToolOptions) {
  const requestContext = options.requestContext;
  const targets = createAgentTargets({ ...options, canControl: true });
  const { authorizeSubagentControl, latestAgentOperation, loadRun, requireWorkflows } = targets;
  const isPrimary = options.runProfile === "primary";
  const canRelayDiscord = isPrimary && requestContext.requestClient === "native";
  // Only a native primary run acts for a native user who can own a new thread.
  const canCreate = canRelayDiscord;
  const inputSchema = createOrchestrateInputSchema(
    canCreate ? orchestrateActions : CONTROL_ACTIONS,
    { isPrimary, canRelayDiscord },
  );
  const now = options.now ?? Date.now;

  async function steerSubagent(
    run: WorkflowRun,
    operation: WorkflowOperation,
    input: SendInput,
    toolCallId: string,
  ) {
    return Result.gen(async function* () {
      const target = run.completionTarget;
      if (target.kind !== "live_parent" || !operation.requestId)
        return unavailable("Not a subagent run");
      if (!options.bus) return unavailable("Messaging is unavailable in this runtime");
      yield* Result.await(
        options.bus
          .publish(
            lilacEventTypes.CmdRequestMessage,
            {
              // The durable bus publishes a delivery ID once, so a keyed retry is not sent twice.
              requestDeliveryId: input.commandId
                ? keyedSteerDeliveryId(run, input.commandId)
                : crypto.randomUUID(),
              queue: "steer",
              messages: [{ role: "user", content: input.message }],
              raw: {
                requiresActive: true,
                // The runner sends an automatic steer that misses the run as a follow-up.
                ...((input.mode ?? "auto") === "auto"
                  ? {
                      autoFollowUp: {
                        parentRequestId: requestContext.requestId,
                        parentToolCallId: toolCallId,
                      },
                    }
                  : {}),
                subagent: { profile: target.profile, depth: target.depth },
              },
            },
            {
              headers: {
                request_id: operation.requestId,
                session_id: target.childSessionId,
                request_client: "unknown",
              },
            },
          )
          .then((published) => published.mapError(storeFailure)),
      );
      return Result.ok({
        kind: "subagent" as const,
        disposition: "steered" as const,
        runId: run.runId,
      });
    });
  }

  function keyedSteerDeliveryId(run: WorkflowRun, commandId: string): string {
    return deriveRequestDeliveryId(
      "orchestrate.subagent-steer",
      requestContext.sessionId,
      run.runId,
      commandId,
    );
  }

  /** A keyed follow-up's child request ID ends with this, so a retry finds the run it started. */
  function followUpKeySuffix(commandId: string): string {
    return `:cmd-${sha256(`${requestContext.sessionId}:${commandId}`).slice(0, 40)}`;
  }

  function existingFollowUp(
    childSessionId: string,
    commandId: string,
  ): ResultType<WorkflowRun | null, TargetError> {
    return Result.gen(function* () {
      const workflows = yield* requireWorkflows();
      const suffix = followUpKeySuffix(commandId);
      // Each page holds up to 100 runs plus one that signals another page.
      for (let offset = 0; ; offset += 100) {
        const runs = yield* workflows
          .listSubagentRuns(requestContext.sessionId, offset)
          .mapError(storeFailure);
        const found = runs
          .slice(0, 100)
          .find(
            (candidate) =>
              candidate.completionTarget.kind === "live_parent" &&
              candidate.completionTarget.childSessionId === childSessionId &&
              candidate.completionTarget.childRequestId.endsWith(suffix),
          );
        if (found) return Result.ok(found);
        if (runs.length <= 100) return Result.ok(null);
      }
    });
  }

  /**
   * Its running run, or else its newest queued one. Follow-ups on one child run one at a time, so
   * at most one is running.
   */
  function liveSuccessor(
    childSessionId: string,
    runId: string,
  ): ResultType<WorkflowRun | null, TargetError> {
    return Result.gen(function* () {
      const workflows = yield* requireWorkflows();
      let newest: WorkflowRun | null = null;
      // Each page holds up to 100 runs plus one that signals another page.
      for (let offset = 0; ; offset += 100) {
        const runs = yield* workflows
          .listSubagentRuns(requestContext.sessionId, offset)
          .mapError(storeFailure);
        for (const candidate of runs.slice(0, 100)) {
          if (candidate.runId === runId || TERMINAL_RUN_STATES.has(candidate.state)) continue;
          if (candidate.completionTarget.kind !== "live_parent") continue;
          if (candidate.completionTarget.childSessionId !== childSessionId) continue;
          if (candidate.state === "running") return Result.ok(candidate);
          if (!newest || candidate.createdAt > newest.createdAt) newest = candidate;
        }
        if (runs.length <= 100) return Result.ok(newest);
      }
    });
  }

  function replayKeyedSend(run: WorkflowRun, commandId: string | undefined) {
    return Result.gen(function* () {
      if (!commandId || run.completionTarget.kind !== "live_parent") return Result.ok(null);
      if (options.requestDeliveryKnown?.(keyedSteerDeliveryId(run, commandId)))
        return Result.ok({
          kind: "subagent" as const,
          disposition: "steered" as const,
          runId: run.runId,
        });
      const followUp = yield* existingFollowUp(run.completionTarget.childSessionId, commandId);
      if (!followUp) return Result.ok(null);
      return Result.ok({
        kind: "subagent" as const,
        disposition: "started" as const,
        runId: followUp.runId,
        previousRunId: run.runId,
      });
    });
  }

  async function followUpSubagent(
    run: WorkflowRun,
    operation: WorkflowOperation | null,
    input: SendInput,
    toolCallId: string,
  ) {
    return Result.gen(async function* () {
      const target = run.completionTarget;
      if (target.kind !== "live_parent") return unavailable("Not a subagent run");
      if (!options.delegate) return unavailable("Subagent delegation is unavailable in this run");
      const allowed = delegablePermissionProfiles(options.config, options.runProfile);
      // Runs recorded before permission profiles carry retired role names.
      const profileName =
        resolveSubagentPermissionProfileName(options.config, target.profile) ?? target.profile;
      if (!allowed.some((profile) => profile.name === profileName))
        return denied(`Permission profile '${target.profile}' is not within this run's authority`);
      const ctx = {
        requestId: requestContext.requestId,
        sessionId: requestContext.sessionId,
        requestClient: requestContext.requestClient,
        subagentDepth: requestContext.subagentDepth,
        ...(requestContext.requestInitiator
          ? { requestInitiator: requestContext.requestInitiator }
          : {}),
        ...(requestContext.requestInitiatorSessionId
          ? { requestInitiatorSessionId: requestContext.requestInitiatorSessionId }
          : {}),
      };
      const depth = parseSubagentDepth(ctx);
      if (depth >= options.maxDepth)
        return denied("This run cannot start subagents (depth limit reached)");
      const policy = operation?.requestId
        ? yield* requireWorkflows().andThen((workflows) =>
            workflows.getWorkflowRequestDispatchPolicy(operation.requestId!).mapError(storeFailure),
          )
        : null;
      const settings = followUpRunSettings({
        policy,
        targetReasoning: target.reasoning,
        requested: {
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.reasoning !== undefined ? { reasoning: input.reasoning } : {}),
          ...(input.options !== undefined ? { options: input.options } : {}),
        },
        config: options.config,
      });
      if (changesModelSettings(input)) {
        const issue = subagentModelSelectionIssue(options.config, {
          ...(settings.modelOverride ? { model: settings.modelOverride } : {}),
          ...(input.reasoning !== undefined ? { reasoning: input.reasoning } : {}),
          ...(input.options !== undefined ? { options: input.options } : {}),
        });
        if (issue) return invalid(issue);
      }
      const registration = buildSubagentDelegationRegistration({
        ctx,
        toolCallId,
        mode: "deferred",
        profile: target.profile,
        sessionName: target.sessionName,
        task: input.message,
        ...(input.commandId
          ? {
              childRequestId: `sub:${requestContext.requestId}${followUpKeySuffix(input.commandId)}`,
            }
          : {}),
        ...(target.title ? { title: target.title } : {}),
        idleTimeoutMs: options.idleTimeoutMs,
        depth: depth + 1,
        ...settings,
      });
      if (registration.childSessionId !== target.childSessionId)
        return denied("Only the conversation that launched this subagent can continue it");
      const handle = yield* Result.await(
        Result.tryPromise({
          try: () => options.delegate!(registration),
          catch: (cause) =>
            new TargetOperationFailed({
              message: cause instanceof Error ? cause.message : "Subagent follow-up failed",
            }),
        }),
      );
      return Result.ok({
        kind: "subagent" as const,
        disposition: "started" as const,
        runId: handle.runId,
        previousRunId: run.runId,
      });
    });
  }

  /**
   * A child is steerable only while the runner holds its request as the session's active run.
   * Without a live reader, the stored operation state decides.
   */
  function isLive(run: WorkflowRun, operation: WorkflowOperation | null): boolean {
    if (TERMINAL_RUN_STATES.has(run.state) || operation?.state !== "running") return false;
    if (run.completionTarget.kind !== "live_parent" || !operation.requestId) return false;
    const reader = options.liveSubagents?.();
    if (!options.liveSubagents) return true;
    return (
      reader?.readSubagentSnapshot(run.completionTarget.childSessionId, operation.requestId) !==
      undefined
    );
  }

  async function sendSubagent(run: WorkflowRun, input: SendInput, toolCallId: string) {
    return Result.gen(async function* () {
      yield* authorizeSubagentControl(run);
      const mode = input.mode ?? "auto";
      const operation = yield* latestAgentOperation(run);
      // A keyed retry returns what the first attempt did, even if the child has changed state.
      const replayed = yield* replayKeyedSend(run, input.commandId);
      if (replayed) return Result.ok(replayed);
      const live = mode !== "queue" && operation && isLive(run, operation) ? operation : null;
      if (live && changesModelSettings(input) && mode === "steer")
        return invalid("model, reasoning, and options apply to a new run; use mode auto or queue");
      if (live && !changesModelSettings(input))
        return Result.ok(yield* Result.await(steerSubagent(run, live, input, toolCallId)));
      // A follow-up on the same child session waits for any unfinished run there.
      return Result.ok(yield* Result.await(followUpSubagent(run, operation, input, toolCallId)));
    });
  }

  async function threadTarget(
    ref: SurfaceThreadRef,
  ): Promise<ResultType<ThreadAccess, TargetError>> {
    if (options.runProfile !== "primary")
      return denied("Only a primary run can message or stop another thread");
    return await targets.requireThreadAccess(ref.kind);
  }

  async function sendThread(ref: SurfaceThreadRef, input: SendInput) {
    return Result.gen(async function* () {
      const access = yield* Result.await(threadTarget(ref));
      const sent = yield* Result.await(
        access.port
          .send(access.caller, ref.id, {
            text: input.message,
            mode: input.mode ?? "auto",
            ...(input.commandId ? { commandId: input.commandId } : {}),
          })
          .then((value) => value.mapError((error) => new TargetDenied({ message: error.message }))),
      );
      return Result.ok({ kind: "thread" as const, ...sent });
    });
  }

  async function createThread(input: OrchestrateInput) {
    switch (true) {
      case input.ref !== undefined:
        return invalid("create does not take a ref");
      case !input.message:
        return invalid("create requires message");
      case changesModelSettings(input):
        return invalid("model, reasoning, and options apply only to send to a subagent");
      case !canCreate:
        return denied("Only a native primary run can start a thread");
    }
    return Result.gen(async function* () {
      const access = yield* Result.await(targets.threadAccess("native"));
      const create = access?.port.create?.bind(access.port);
      if (!access || !create) return unavailable("This run cannot start native threads");
      const created = yield* Result.await(
        create(access.caller, {
          ...(input.title ? { title: input.title } : {}),
          ...(input.commandId ? { commandId: input.commandId } : {}),
        }).then((value) => value.mapError((error) => new TargetDenied({ message: error.message }))),
      );
      // Send keys are scoped to the user, so the new thread's id keeps this key from colliding
      // with the same key used to create a thread from another source thread.
      const sent = yield* Result.await(
        access.port
          .send(access.caller, created.threadId, {
            text: input.message!,
            mode: input.mode ?? "auto",
            ...(input.commandId
              ? { commandId: `create:${created.threadId}:${input.commandId}` }
              : {}),
          })
          .then((value) =>
            value.mapError(
              (error) =>
                new TargetOperationFailed({
                  message: `Started thread ${formatThreadRef("native", created.threadId)}, but its first message failed: ${error.message}. Send the message to that ref.`,
                }),
            ),
          ),
      );
      return Result.ok({
        kind: "thread" as const,
        ref: formatThreadRef("native", created.threadId),
        title: created.title,
        ...sent,
      });
    });
  }

  async function interruptRun(run: WorkflowRun) {
    return Result.gen(async function* () {
      if (run.completionTarget.kind === "live_parent") yield* authorizeSubagentControl(run);
      else {
        if (options.runProfile !== "primary")
          return denied("Only a primary run can interrupt a workflow run");
        yield* Result.await(targets.authorizeWorkflowRead(run));
      }
      const workflows = yield* requireWorkflows();
      const cancelled = yield* Result.await(
        cancelWorkflowRun({
          store: workflows,
          ...(options.bus ? { bus: options.bus } : {}),
          ...(options.progressCards ? { progressCards: options.progressCards } : {}),
          run,
          detail: "Interrupted by the agent that controls it",
          now: now(),
        }).then((value) => value.mapError(storeFailure)),
      );
      const successor =
        !cancelled.changed && run.completionTarget.kind === "live_parent"
          ? yield* liveSuccessor(run.completionTarget.childSessionId, run.runId)
          : null;
      return Result.ok({
        kind:
          run.completionTarget.kind === "live_parent"
            ? ("subagent" as const)
            : ("workflow" as const),
        ref: run.runId,
        status: cancelled.changed ? ("cancelled" as const) : ("ended" as const),
        state: cancelled.run?.state ?? run.state,
        ...(successor
          ? {
              liveRunId: successor.runId,
              hint: "This run had already ended. liveRunId is the subagent's current run; interrupt that ref to stop it.",
            }
          : {}),
      });
    });
  }

  async function interruptThread(ref: SurfaceThreadRef, input: OrchestrateInput) {
    return Result.gen(async function* () {
      const access = yield* Result.await(threadTarget(ref));
      const interrupted = yield* Result.await(
        access.port
          .interrupt(access.caller, ref.id, input.runId ? { runId: input.runId } : {})
          .then((value) => value.mapError((error) => new TargetDenied({ message: error.message }))),
      );
      return Result.ok({ kind: "thread" as const, ...interrupted });
    });
  }

  /** The position in a ref does not change the target. */
  function parseTarget(ref: string | undefined): ResultType<ThreadRef, TargetError> {
    if (!ref) return invalid("send and interrupt require ref");
    return parseThreadRef(ref)
      .mapError((error) => new TargetInputInvalid({ message: error.message }))
      .andThen((target) => {
        if (target.kind !== "discord" || target.itemId === undefined) return Result.ok(target);
        if (parseDiscordMessageTarget(target.id)) return Result.ok(target);
        return invalid(
          `${ref} is a place in a channel. Use discord:<channelId> for the channel, or discord:<channelId>:<messageId> to continue the thread through that message`,
        );
      });
  }

  async function execute(
    input: OrchestrateInput,
    toolCallId: string,
  ): Promise<ResultType<OrchestrateOutcome, TargetError>> {
    if (input.action === "create") return await createThread(input);
    return Result.gen(async function* () {
      if (input.title !== undefined) return invalid("title applies only to create");
      const target = yield* parseTarget(input.ref);
      return input.action === "send"
        ? await send(target, input, toolCallId)
        : await interrupt(target, input);
    });
  }

  async function send(
    target: ThreadRef,
    input: OrchestrateInput,
    toolCallId: string,
  ): Promise<ResultType<OrchestrateOutcome, TargetError>> {
    if (!input.message) return invalid("send requires message");
    const message = input.message;
    if (changesModelSettings(input) && !target.id.startsWith(SUBAGENT_RUN_ID_PREFIX))
      return invalid("model, reasoning, and options apply only to send to a subagent");
    if (isThreadRef(target)) return await sendThread(target, { ...input, message });
    return Result.gen(async function* () {
      const run = yield* loadRun(target.id);
      if (run.completionTarget.kind !== "live_parent")
        return invalid(
          "Workflow runs do not accept messages; read them with context or interrupt them",
        );
      return await sendSubagent(run, { ...input, message }, toolCallId);
    });
  }

  async function interrupt(
    target: ThreadRef,
    input: OrchestrateInput,
  ): Promise<ResultType<OrchestrateOutcome, TargetError>> {
    if (changesModelSettings(input))
      return invalid("model, reasoning, and options apply only to send to a subagent");
    if (isThreadRef(target)) return await interruptThread(target, input);
    return Result.gen(async function* () {
      return await interruptRun(yield* loadRun(target.id));
    });
  }

  return tool({
    description: [
      isPrimary
        ? `Message or interrupt subagents and threads, interrupt workflow runs${canCreate ? ", or create a native thread" : ""}. Find refs with context; start subagents with subagent_delegate.`
        : "Message or interrupt this conversation's subagents. Find refs with context; start subagents with subagent_delegate.",
      isPrimary
        ? "- send: returns on acceptance. On subagents and native threads, steers a live target or starts a subagent follow-up (reports as subagent_result). Changing model/reasoning/options while a child is live requires mode='auto' or 'queue' and waits for that run (mode='steer' is rejected while live). Native threads may only post (disposition:'posted')."
        : "- send: returns on acceptance. Steers a live subagent or starts an idle follow-up (reports as subagent_result). Changing model/reasoning/options while a child is live requires mode='auto' or 'queue' and waits for that run (mode='steer' is rejected while live).",
      `- interrupt: stop active run.${isPrimary ? " Workflows accept interrupt only." : ""}`,
      ...(canCreate ? ["- create: start a native thread with message and return its ref."] : []),
      ...(canRelayDiscord
        ? [
            "Discord (needs linked account): send posts a mention (discord:<channelId> starts/joins; discord:<channelId>:<messageId> continues reply thread; mode='auto' uses normal Discord admission and may queue, mode='steer' steers active channel run, mode='queue' unavailable); interrupt cancels active run.",
          ]
        : []),
    ].join("\n"),
    inputSchema,
    execute: async (input, { toolCallId }) => {
      const startedAt = Date.now();
      const fields = {
        action: input.action,
        requestId: requestContext.requestId,
        sessionId: requestContext.sessionId,
        requestClient: requestContext.requestClient,
        toolCallId,
      };
      logger.info("orchestrate start", {
        ...fields,
        ref: input.ref,
        mode: input.mode,
        model: input.model,
        reasoning: input.reasoning,
        hasOptions: input.options !== undefined,
        commandId: input.commandId,
        targetRunId: input.runId,
        messageChars: input.message?.length,
      });
      const result = (await execute(input, toolCallId))
        .tap((outcome) => {
          logger.info("orchestrate done", {
            ...fields,
            durationMs: Date.now() - startedAt,
            kind: outcome.kind,
            outcome: "disposition" in outcome ? outcome.disposition : outcome.status,
            ref: outcome.ref ?? input.ref,
            runId: outcome.runId,
          });
        })
        .tapError((error) => {
          logger.warn("orchestrate failed", {
            ...fields,
            durationMs: Date.now() - startedAt,
            ...formatTaggedErrorForLog(error),
          });
        });
      return adaptToolResultToHost(result);
    },
  });
}
