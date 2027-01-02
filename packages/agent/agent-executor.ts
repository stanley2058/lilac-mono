import { groupToolCalls } from "./tool-call-scheduling";
import { projectAgentOutput } from "./agent-output-projection";
import { commitMessage, snapshotAgentMessage } from "./message-clone";
import { asSchema } from "ai";
import { isDeepStrictEqual } from "node:util";
import type {
  AssistantModelMessage,
  FinishReason,
  LanguageModelUsage,
  ModelMessage,
  ToolModelMessage,
  ToolSet,
} from "ai";
import { Panic, Result, type Result as ResultType } from "better-result";
import { errorMessage } from "@stanley2058/lilac-utils/runtime-utils";
import { isTelemetryErrorCaptureActive } from "@stanley2058/lilac-utils/telemetry";
import type { ModelViewWireContext } from "./agent-execution-host";
import {
  normalizeReplayMessages,
  normalizeAssistantToolCallInputMessage,
  normalizeToolCallInputValue,
} from "@stanley2058/lilac-utils/tool-call-input-normalization";
import {
  captureAgentOperation,
  captureAgentPromise,
  rethrowAgentPanic,
  type OpaqueAgentValue,
} from "./failure-adapters";
import {
  AgentToolHost,
  ToolBatchExecutionFailed,
  type StepToolSnapshot,
  type ExternalToolExecutionOutcome,
} from "./agent-tool-host";
import {
  AgentAttempt,
  AgentAdapterFailure,
  type AgentAdapter,
  type AgentExecution,
  type AgentExecutionEvent,
  type AgentPreparedContext,
  type AgentToolContextProjection,
} from "./agent-adapter";
import {
  type SystemPrompt,
  type SteeringMode,
  type FollowUpMode,
  type SteeringQueueId,
  type SteeringDeliveryEntry,
  type AsyncInterruptQueuedSteeringResult,
  type TurnAbortReason,
  type AgentState,
  type TransformMessagesContext,
  type PrepareFullModelView,
  type PrepareFullBudgetView,
  type CanonicalModelCallPreflight,
  type DecorateRequestPayload,
  type IdleRecoveryDecisionHandler,
  type IdleRecoveryResult,
  type TurnRetrySafety,
  type TurnErrorPhase,
  type TurnErrorHandler,
  type TurnBoundaryHandler,
  type BeforeStepHandler,
  type AgentInputQueueId,
  type RecoveryCheckpointHandler,
  type AgentOptions,
  cloneMessage,
  AgentStateTransitionFailed,
  AgentExternalHostFailed,
  signalExternalToolCallHost,
  signalAgentStateHost,
  resultOutcome,
  cloneQueuedMessage,
  sumLanguageModelUsage,
  takeQueued,
  peekQueued,
  type FollowUpQueueEntry,
  type SteeringDeliverySelection,
  type AwaitedSteeringInterruptRequest,
  type IdleRecoveryRequest,
  makeUserMessage,
  mergeUserMessages,
  canonicalSteeringMessages,
  upsertTextPart,
  TurnAbortedError,
  getUnresolvedAssistantToolCallIds,
  truncatedToolCallResultMessage,
  completedAssistantPrefix,
  type RecoveryCheckpoint,
  cloneMessages,
  recoveryCheckpointForMessages,
  hasInlineToolResult,
  truncateToLastValidBoundary,
  type AgentEvent,
  stripToolExecuteForModel,
} from "./agent-runtime-support";
import { buildSafeRecoveryCheckpoint } from "./recovery-checkpoint";
import type {
  AgentExecutionHost,
  AgentExecutionState,
  PreparedExecutionRequest,
  ExecutionRequestSelection,
  ExecutionTurn,
  ExecutionBoundaryInput,
  ExecutionFailureContext,
} from "./agent-execution-host";

export type AgentExecutorOptions<TOOLS extends ToolSet = ToolSet> = AgentOptions<TOOLS> & {
  adapter: AgentAdapter<AgentExecutionHost<TOOLS>>;
};

type RetiredExecution = {
  readonly attemptId: string;
  readonly retryOwner: "host" | "adapter";
  readonly unresolvedInputIds: readonly string[];
  readonly cleanupComplete: boolean;
  readonly hasLateInputs: boolean;
  readonly phase: TurnErrorPhase;
};

export class AgentExecutor<TOOLS extends ToolSet = ToolSet> {
  private activeAdapterFailure: OpaqueAgentValue;
  private retiredExecution: RetiredExecution | undefined;
  private activeExecutionFailurePhase: TurnErrorPhase = "before-step";
  private readonly adapter: AgentAdapter<AgentExecutionHost<TOOLS>>;
  private pendingAdapterRebind = false;
  private adapterRebindContinuation = false;

  requestAdapterRebind(): void {
    if (this.execution) this.pendingAdapterRebind = true;
  }
  private finishAdapterBoundary(decision: "continue" | "break"): "continue" | "break" {
    if (decision === "break" || !this.pendingAdapterRebind) return decision;
    this.adapterRebindContinuation = true;
    return "break";
  }
  private closeCompletedAdapterBoundary(decision: "continue" | "break"): "continue" | "break" {
    const action = this.finishAdapterBoundary(decision);
    if (action === "continue") return action;
    this.executionTerminated = true;
    this.completedBoundaryInputIds = new Set(
      [...this.steeringQueue, ...this.followUpQueue].map((entry) => entry.id),
    );
    return action;
  }
  private readonly toolHost: AgentToolHost<TOOLS>;
  private execution: AgentExecution | undefined;
  private attempt: AgentAttempt | undefined;
  private attemptCounter = 0;
  private runTotalUsage: LanguageModelUsage | undefined;
  private externalToolStarted: (() => void) | undefined;

  private listeners = new Set<(event: AgentEvent<TOOLS>) => void>();
  private abortController: AbortController | undefined;
  private running: Promise<void> | undefined;

  private turnCounter = 0;
  private readonly captureModelViewMessages: boolean;
  private latestModelView: {
    readonly messages: readonly ModelMessage[];
    readonly preProjectionMessages?: readonly ModelMessage[];
    readonly step: number;
    readonly wireContext?: ModelViewWireContext;
  } | null = null;
  private lastExecutionTransport: "ai-sdk" | "openai-responses" | undefined;

  private readonly deferredToolNames: (() => readonly string[]) | undefined;
  /** `null` authorizes every tool in the current toolset. */
  private activeToolNames: ReadonlySet<string> | null = null;
  private lastStepToolSnapshot: StepToolSnapshot<TOOLS> | null = null;

  private steeringMode: SteeringMode = "one-at-a-time";
  private followUpMode: FollowUpMode = "one-at-a-time";
  private nextSteeringId = 1;
  private steeringQueue: (SteeringDeliveryEntry & { canApply?: () => boolean })[] = [];
  private followUpQueue: (FollowUpQueueEntry & { canApply?: () => boolean })[] = [];
  private nextFollowUpId = 1;
  private canonicalInputIdsSinceCheckpoint: AgentInputQueueId[] = [];
  private recoveryCheckpoint: RecoveryCheckpoint | null = null;

  private pendingInterrupt: ModelMessage | null = null;
  private awaitedSteeringInterrupt: AwaitedSteeringInterruptRequest | null = null;
  private cancelResetPending = false;
  private abortRequestedReason: TurnAbortReason | null = null;
  private idleRecoveryRequest: IdleRecoveryRequest | null = null;

  private prepareFullModelView: PrepareFullModelView | undefined;
  private prepareFullBudgetView: PrepareFullBudgetView | undefined;
  private canonicalModelCallPreflight: CanonicalModelCallPreflight | undefined;
  private decorateRequestPayload: DecorateRequestPayload | undefined;
  private turnErrorHandler: TurnErrorHandler | undefined;
  private turnBoundaryHandler: TurnBoundaryHandler | undefined;
  private beforeStep: BeforeStepHandler | undefined;
  private recoveryCheckpointHandler: RecoveryCheckpointHandler | undefined;

  private context?: OpaqueAgentValue;

  readonly state: AgentState<TOOLS>;

  constructor(options: AgentExecutorOptions<TOOLS>) {
    this.deferredToolNames = options.deferredToolNames;
    this.prepareFullModelView = options.prepareFullModelView;
    this.prepareFullBudgetView = options.prepareFullBudgetView;
    this.canonicalModelCallPreflight = options.canonicalModelCallPreflight;
    this.decorateRequestPayload = options.decorateRequestPayload;
    this.turnErrorHandler = options.turnErrorHandler;
    this.turnBoundaryHandler = options.turnBoundaryHandler;
    this.beforeStep = options.beforeStep;
    this.recoveryCheckpointHandler = options.recoveryCheckpointHandler;

    this.captureModelViewMessages = options.debug?.captureModelViewMessages === true;

    this.state = {
      system: options.system,
      modelSpecifier: options.modelSpecifier,
      tools: (options.tools ?? ({} as TOOLS)) as TOOLS,
      messages: normalizeReplayMessages(options.messages ?? []).map(commitMessage),
      providerOptions: options.providerOptions,
      reasoning: options.reasoning,
      isStreaming: false,
      streamMessage: null,
      pendingToolCalls: new Set<string>(),
      debug: this.captureModelViewMessages ? {} : undefined,
    };
    this.adapter = options.adapter;
    this.toolHost = new AgentToolHost({
      readState: () => this.state,
      readContext: () => this.context,
      readAbortSignal: () => this.abortController?.signal,
      assertNotAborted: (signal) => this.assertToolNotAborted(signal),
      makeAbortError: () => new TurnAbortedError({ reason: this.getAbortReason(), phase: "tools" }),
      readLastStepSnapshot: () => this.lastStepToolSnapshot,
      readToolExchangeBaseLength: () =>
        truncateToLastValidBoundary(this.state.messages).messages.length,
      emit: (event) => this.emit(event),
      checkpointMessages: (messages) => {
        this.recoveryCheckpoint = recoveryCheckpointForMessages(messages ?? this.state.messages);
      },
      normalizeToolResultOutput: options.normalizeToolResultOutput,
      genericOutputNormalizerBypassTools: options.genericOutputNormalizerBypassTools,
      aggregateOutputBudgetExemptTools: options.aggregateOutputBudgetExemptTools,
    });
  }

  subscribe(listener: (event: AgentEvent<TOOLS>) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: AgentEvent<TOOLS>) {
    for (const listener of Array.from(this.listeners)) listener(event);
  }

  setSystem(system: SystemPrompt) {
    this.state.system = system;
  }

  setTools(tools: TOOLS) {
    this.state.tools = tools;
  }

  setActiveTools(names: ReadonlySet<string>) {
    this.activeToolNames = new Set(names);
  }

  getLatestModelView(): {
    readonly messages: readonly ModelMessage[];
    readonly preProjectionMessages?: readonly ModelMessage[];
    readonly step: number;
    readonly wireContext?: ModelViewWireContext;
  } | null {
    if (!this.captureModelViewMessages && !isTelemetryErrorCaptureActive()) {
      this.latestModelView = null;
      return null;
    }
    return this.latestModelView;
  }

  getLastExecutionTransport(): "ai-sdk" | "openai-responses" | undefined {
    return this.lastExecutionTransport;
  }

  getLastStepToolSnapshot(): StepToolSnapshot<TOOLS> | null {
    return this.lastStepToolSnapshot;
  }

  private createStepToolSnapshot(step: number): StepToolSnapshot<TOOLS> {
    const entries = Object.entries(this.state.tools).filter(
      ([name]) => this.activeToolNames === null || this.activeToolNames.has(name),
    );
    const tools = Object.freeze(
      Object.fromEntries(
        entries.map(([name, definition]) => [name, Object.freeze({ ...definition })]),
      ),
    ) as TOOLS;

    return Object.freeze({
      step,
      tools,
      names: Object.freeze(entries.map(([name]) => name)),
    });
  }

  setContext(context: OpaqueAgentValue) {
    this.context = context;
  }

  /** Includes completed provider-executed tool activity. */
  getRecoverableMessages(): ModelMessage[] {
    const checkpoint = this.recoveryCheckpoint;
    if (!checkpoint) return cloneMessages(this.state.messages);
    return cloneMessages([
      ...checkpoint.baseMessages,
      ...buildSafeRecoveryCheckpoint(checkpoint.suffixMessages),
    ]);
  }

  /** Keeps a tool call open, so that its result can follow in the next checkpoint. */
  private checkpointMessages(): ModelMessage[] {
    const checkpoint = this.recoveryCheckpoint;
    if (!checkpoint) return cloneMessages(this.state.messages);
    return cloneMessages([...checkpoint.baseMessages, ...checkpoint.suffixMessages]);
  }

  private async persistRecoveryCheckpoint(): Promise<void> {
    this.synchronizeCanonicalHistory();
    const canonicalInputCount = this.canonicalInputIdsSinceCheckpoint.length;
    const canonicalInputIds = this.canonicalInputIdsSinceCheckpoint.slice(0, canonicalInputCount);
    await this.recoveryCheckpointHandler?.(this.checkpointMessages(), canonicalInputIds);
    this.canonicalInputIdsSinceCheckpoint.splice(0, canonicalInputCount);
    const recovery = this.state.recoveryRequired;
    if (recovery) {
      const inputIds = recovery.inputIds.filter((id) => !canonicalInputIds.includes(id));
      this.state.recoveryRequired = inputIds.length > 0 ? { ...recovery, inputIds } : undefined;
    }
  }

  /** A host does not store input that no model has read, so what came before it is stored first. */
  private async persistBeforeQueuedInputs(): Promise<void> {
    if (this.steeringQueue.length === 0 && this.followUpQueue.length === 0) return;
    await this.persistRecoveryCheckpoint();
  }

  private recordCanonicalInputs(entries: readonly { readonly id: AgentInputQueueId }[]): void {
    this.markInputsCanonical(
      entries.map((entry) => entry.id),
      false,
    );
  }

  private markInputsCanonical(inputIds: readonly AgentInputQueueId[], read: boolean): void {
    if (inputIds.length === 0) return;
    this.canonicalInputIdsSinceCheckpoint.push(...inputIds);
    this.emit({ type: "inputs_applied", inputIds: [...inputIds], read });
  }

  setPrepareFullModelView(prepareFullModelView: PrepareFullModelView | undefined) {
    this.prepareFullModelView = prepareFullModelView;
  }

  setPrepareFullBudgetView(prepareFullBudgetView: PrepareFullBudgetView | undefined) {
    this.prepareFullBudgetView = prepareFullBudgetView;
  }

  setCanonicalModelCallPreflight(
    canonicalModelCallPreflight: CanonicalModelCallPreflight | undefined,
  ) {
    this.canonicalModelCallPreflight = canonicalModelCallPreflight;
  }

  setDecorateRequestPayload(decorateRequestPayload: DecorateRequestPayload | undefined) {
    this.decorateRequestPayload = decorateRequestPayload;
  }

  setTurnErrorHandler(turnErrorHandler: TurnErrorHandler | undefined) {
    this.turnErrorHandler = turnErrorHandler;
  }

  setGenericOutputNormalizerBypassTools(toolNames: ReadonlySet<string>) {
    this.toolHost.setGenericOutputNormalizerBypassTools(toolNames);
  }

  setAggregateOutputBudgetExemptTools(toolNames: ReadonlySet<string>) {
    this.toolHost.setAggregateOutputBudgetExemptTools(toolNames);
  }

  setTurnBoundaryHandler(turnBoundaryHandler: TurnBoundaryHandler | undefined) {
    this.turnBoundaryHandler = turnBoundaryHandler;
  }

  replaceMessages(
    messages: ModelMessage[],
    options?: {
      reason?: "replace" | "compaction";
      /** Rebuild an existing crash-recovery checkpoint against the replacement transcript. */
      preserveRecoveryCheckpoint?: boolean;
    },
  ): ResultType<void, AgentStateTransitionFailed> {
    if (this.state.streamMessage || this.state.pendingToolCalls.size > 0) {
      return Result.err(
        new AgentStateTransitionFailed({
          message:
            "Cannot replace messages during a turn. Wait for the current model/tool step to finish.",
        }),
      );
    }

    const previousMessageCount = this.state.messages.length;
    const hadRecoveryCheckpoint = this.recoveryCheckpoint !== null;
    this.state.messages = normalizeReplayMessages(messages).map(commitMessage);
    this.state.streamMessage = null;
    this.state.pendingToolCalls = new Set();
    this.recoveryCheckpoint =
      options?.preserveRecoveryCheckpoint && hadRecoveryCheckpoint
        ? recoveryCheckpointForMessages(this.state.messages)
        : null;
    this.toolHost.clearNormalizedCalls();

    this.emit({
      type: "messages_reset",
      reason: options?.reason ?? "replace",
      messages: this.state.messages.map(cloneMessage),
      previousMessageCount,
    });
    return Result.ok(undefined);
  }

  appendMessages(messages: ModelMessage[]): ResultType<void, AgentStateTransitionFailed> {
    if (this.state.streamMessage || this.state.pendingToolCalls.size > 0) {
      return Result.err(
        new AgentStateTransitionFailed({
          message:
            "Cannot append messages during a turn. Wait for the current model/tool step to finish.",
        }),
      );
    }

    for (const message of messages) {
      this.appendMessage(message);
    }
    return Result.ok(undefined);
  }

  setSteeringMode(mode: SteeringMode) {
    this.steeringMode = mode;
  }

  setFollowUpMode(mode: FollowUpMode) {
    this.followUpMode = mode;
  }

  /**
   * Steering is checked at turn boundaries. If a turn is executing tools, queued steering messages
   * are injected after the current tool phase completes.
   */
  steer(message: string | ModelMessage, canApply?: () => boolean): SteeringQueueId {
    const queuedMessage = cloneQueuedMessage(makeUserMessage(message), "queue");
    const id = `steering-${this.nextSteeringId++}`;
    this.steeringQueue.push({
      id,
      message: queuedMessage,
      canApply,
    });
    this.scheduleNativeDelivery();
    return id;
  }

  getQueuedSteeringIds(): SteeringQueueId[] {
    return this.steeringQueue.map((entry) => entry.id);
  }

  /** Follow-ups are only injected when a turn finishes without tool calls. */
  followUp(message: string | ModelMessage, canApply?: () => boolean): AgentInputQueueId {
    const id = `follow-up-${this.nextFollowUpId++}`;
    this.followUpQueue.push({
      id,
      message: cloneQueuedMessage(makeUserMessage(message), "queue"),
      canApply,
    });
    return id;
  }

  getQueuedFollowUpIds(): AgentInputQueueId[] {
    return this.followUpQueue.map((entry) => entry.id);
  }

  /**
   * The active model/tool phase is aborted and settled first. The run loop then rewinds to a valid
   * boundary, creates a fresh abort controller, and only there delivers the steering/follow-up
   * prefixes.
   */
  async interruptQueuedSteeringAsync(): Promise<AsyncInterruptQueuedSteeringResult> {
    if (this.steeringQueue.length === 0) return { status: "empty" };
    if (
      !this.state.isStreaming ||
      this.cancelResetPending ||
      this.pendingInterrupt ||
      this.awaitedSteeringInterrupt
    ) {
      return { status: "inactive" };
    }

    return new Promise<AsyncInterruptQueuedSteeringResult>((resolve) => {
      this.awaitedSteeringInterrupt = { settled: false, resolve };
      this.requestAbort("interrupt");
    });
  }

  private requestAbort(reason: TurnAbortReason, signalReason?: Error) {
    this.toolHost.clearNormalizedCalls();
    if (reason === "cancel") {
      this.abortRequestedReason = "cancel";
    } else if (reason === "interrupt" && this.abortRequestedReason !== "cancel") {
      this.abortRequestedReason = "interrupt";
    } else if (
      reason === "manual" &&
      this.abortRequestedReason !== "cancel" &&
      this.abortRequestedReason !== "interrupt"
    ) {
      this.abortRequestedReason = "manual";
    } else if (reason === "recovery" && !this.abortRequestedReason) {
      this.abortRequestedReason = "recovery";
    }

    this.abortController?.abort(signalReason);
    const execution = this.execution;
    if (execution && reason === "cancel") this.controlWork = execution.cancel();
    else if (execution && execution.capabilities.interruption === "native")
      this.controlWork = execution.interrupt();
  }

  private takePendingInterrupt(): ModelMessage | null {
    const message = this.pendingInterrupt;
    this.pendingInterrupt = null;
    return message;
  }

  /** Ends the agent loop without rewinding the transcript. */
  abort(signalReason?: Error) {
    const awaitedInterrupt = this.awaitedSteeringInterrupt;
    if (awaitedInterrupt) {
      this.settleAwaitedSteeringInterrupt(awaitedInterrupt, { status: "inactive" });
      this.abortRequestedReason = "manual";
      this.abortController?.abort(signalReason);
      return;
    }
    this.requestAbort("manual", signalReason);
  }

  /**
   * Clears queued work and rewinds the transcript to its last valid boundary. A `messages_reset`
   * event with reason `cancel` is authoritative.
   */
  cancel() {
    this.steeringQueue.length = 0;
    this.followUpQueue.length = 0;
    this.pendingInterrupt = null;

    if (!this.state.isStreaming) {
      this.finishCancellation();
      return;
    }

    this.cancelResetPending = true;
    this.requestAbort("cancel");
  }

  /** Falls back to `prompt(message)` when idle. Only one interrupt may be pending at a time. */
  async interruptResult(
    message: string | ModelMessage,
  ): Promise<ResultType<void, AgentStateTransitionFailed>> {
    if (!this.state.isStreaming) {
      await this.prompt(message);
      return Result.ok(undefined);
    }

    if (this.pendingInterrupt) {
      return Result.err(
        new AgentStateTransitionFailed({
          message: "Interrupt already pending",
        }),
      );
    }
    if (this.awaitedSteeringInterrupt) {
      return Result.err(
        new AgentStateTransitionFailed({
          message: "Queued steering interrupt already pending",
        }),
      );
    }

    this.pendingInterrupt = makeUserMessage(message);
    this.requestAbort("interrupt");
    return Result.ok(undefined);
  }

  async interrupt(message: string | ModelMessage): Promise<void> {
    const result = await this.interruptResult(message);
    if (result.isErr()) signalAgentStateHost(result.error);
  }

  /** The decision runs only after the model and tools have cooperatively settled. */
  async requestIdleRecovery(
    error: unknown,
    decideRetry: IdleRecoveryDecisionHandler,
  ): Promise<IdleRecoveryResult> {
    if (!this.state.isStreaming) return Promise.resolve({ status: "inactive" });
    if (this.idleRecoveryRequest) {
      return signalAgentStateHost(
        new AgentStateTransitionFailed({
          message: "Idle recovery already pending",
        }),
      );
    }
    if (this.cancelResetPending) {
      return Promise.resolve({ status: "superseded", reason: "cancel" });
    }
    if (this.pendingInterrupt || this.awaitedSteeringInterrupt) {
      return Promise.resolve({ status: "superseded", reason: "interrupt" });
    }
    if (
      this.abortController?.signal.aborted &&
      this.abortRequestedReason &&
      this.abortRequestedReason !== "recovery"
    ) {
      return Promise.resolve({ status: "superseded", reason: this.abortRequestedReason });
    }

    return new Promise<IdleRecoveryResult>((resolve) => {
      this.idleRecoveryRequest = {
        error,
        decideRetry,
        resolve,
        settled: false,
      };
      this.requestAbort("recovery");
    });
  }

  async waitForIdle() {
    await this.running;
  }

  async prompt(input: string | ModelMessage | ModelMessage[]) {
    const valid = this.validateRunStart("prompt");
    if (valid.isErr()) signalAgentStateHost(valid.error);

    let newMessages: ModelMessage[];
    if (Array.isArray(input)) newMessages = input;
    else if (typeof input === "string") newMessages = [makeUserMessage(input)];
    else newMessages = [input];

    await this.runLoop({ newMessages });
  }

  /** The last message must not be an assistant message. */
  async continue() {
    const valid = this.validateRunStart("continue");
    if (valid.isErr()) signalAgentStateHost(valid.error);

    await this.runLoop({ newMessages: undefined });
  }

  private validateRunStart(
    operation: "prompt" | "continue",
  ): ResultType<void, AgentStateTransitionFailed> {
    if (this.state.isStreaming) {
      const message =
        operation === "prompt"
          ? "Agent is already processing. Use steer() or followUp(), or waitForIdle()."
          : "Agent is already processing. Wait for completion before continuing.";
      return Result.err(new AgentStateTransitionFailed({ message }));
    }
    if (operation === "continue") {
      const last = this.state.messages.at(-1);
      if (!last) {
        return Result.err(
          new AgentStateTransitionFailed({ message: "No messages to continue from" }),
        );
      }
      if (last.role === "assistant") {
        return Result.err(
          new AgentStateTransitionFailed({
            message: "Cannot continue from assistant message",
          }),
        );
      }
    }
    return Result.ok(undefined);
  }

  private appendMessage(message: ModelMessage) {
    const committed = commitMessage(normalizeAssistantToolCallInputMessage(message));
    this.state.messages.push(committed);
    this.emit({ type: "message_start", message: cloneMessage(committed) });
    this.emit({ type: "message_end", message: cloneMessage(committed) });
  }

  /** The host still owns skipped inputs. */
  private discardExpiredInputs(): void {
    const keep = (input: { canApply?: () => boolean }) => input.canApply?.() !== false;
    this.steeringQueue = this.steeringQueue.filter(keep);
    this.followUpQueue = this.followUpQueue.filter(keep);
  }

  private selectSteeringDelivery(mode: SteeringMode): SteeringDeliverySelection | undefined {
    this.discardExpiredInputs();
    const firstState = this.attempt?.inputState(this.steeringQueue[0]?.id ?? "");
    if (firstState === "reserved" || firstState === "provider-owned" || firstState === "unresolved")
      return undefined;
    const steeringEntries = Object.freeze(peekQueued(mode, this.steeringQueue));
    if (steeringEntries.length === 0) return undefined;
    const followUpEntries = Object.freeze(this.followUpQueue.slice());
    const canonicalMessages = Object.freeze(
      canonicalSteeringMessages(followUpEntries, steeringEntries).map((message) =>
        cloneQueuedMessage(normalizeAssistantToolCallInputMessage(message), "deliver"),
      ),
    );
    return Object.freeze({
      steeringEntries,
      followUpEntries,
      canonicalMessages,
    });
  }

  private deliverQueuedSteering(mode: SteeringMode): SteeringQueueId[] | undefined {
    const selection = this.selectSteeringDelivery(mode);
    if (!selection) return undefined;
    const entries = [...selection.followUpEntries, ...selection.steeringEntries];
    this.prepareInputBatch(entries, selection.canonicalMessages);
    this.steeringQueue.splice(0, selection.steeringEntries.length);
    this.followUpQueue.splice(0, selection.followUpEntries.length);
    for (const message of selection.canonicalMessages) this.appendMessage(message);
    this.recordCanonicalInputs(entries);
    return selection.steeringEntries.map((entry) => entry.id);
  }

  private settleAwaitedSteeringInterrupt(
    request: AwaitedSteeringInterruptRequest,
    result: AsyncInterruptQueuedSteeringResult,
  ): void {
    if (request.settled) return;
    request.settled = true;
    if (this.awaitedSteeringInterrupt === request) this.awaitedSteeringInterrupt = null;
    request.resolve(result);
  }

  private deliverAwaitedSteeringInterrupt(request: AwaitedSteeringInterruptRequest): void {
    if (request.settled || this.awaitedSteeringInterrupt !== request) return;
    if (this.cancelResetPending) {
      this.settleAwaitedSteeringInterrupt(request, { status: "inactive" });
      return;
    }

    const steeringIds = this.deliverQueuedSteering("all");
    this.settleAwaitedSteeringInterrupt(
      request,
      steeringIds ? { status: "interrupted", steeringIds } : { status: "empty" },
    );
  }

  private beginFreshPostInterruptPhase(): AbortSignal {
    this.abortController = new AbortController();
    this.abortRequestedReason = null;
    return this.abortController.signal;
  }

  private resetMessagesAfterAbort(reason: "cancel" | "interrupt" | "recovery") {
    const truncated = truncateToLastValidBoundary(this.state.messages);
    const checkpoint = this.recoveryCheckpoint;
    const checkpointSuffix =
      checkpoint === null
        ? []
        : cloneMessages(buildSafeRecoveryCheckpoint(checkpoint.suffixMessages));
    const retryableSuffix =
      reason === "recovery" &&
      checkpointSuffix.at(-1)?.role === "assistant" &&
      !hasInlineToolResult(checkpointSuffix.at(-1)!)
        ? []
        : checkpointSuffix;
    this.state.messages = [
      ...(checkpoint === null ? truncated.messages : cloneMessages(checkpoint.baseMessages)),
      ...retryableSuffix,
    ].map(commitMessage);
    this.state.streamMessage = null;
    this.state.pendingToolCalls = new Set();
    this.recoveryCheckpoint = null;
    this.toolHost.clearNormalizedCalls();

    this.emit({
      type: "messages_reset",
      reason,
      messages: this.state.messages.map(cloneMessage),
      droppedMessageCount: truncated.droppedMessageCount,
    });
  }

  private settleIdleRecovery(request: IdleRecoveryRequest, result: IdleRecoveryResult): void {
    if (request.settled) return;
    request.settled = true;
    if (this.idleRecoveryRequest === request) this.idleRecoveryRequest = null;
    request.resolve(result);
  }

  private idleRecoverySupersedingReason(): Exclude<TurnAbortReason, "recovery"> | null {
    if (this.cancelResetPending) return "cancel";
    if (this.pendingInterrupt || this.awaitedSteeringInterrupt) return "interrupt";
    if (!this.abortController?.signal.aborted) return null;
    const reason = this.abortRequestedReason;
    return reason && reason !== "recovery" ? reason : null;
  }

  private async finishIdleRecovery(request: IdleRecoveryRequest): Promise<void> {
    const beforeResetReason = this.idleRecoverySupersedingReason();
    if (beforeResetReason) {
      this.settleIdleRecovery(request, { status: "superseded", reason: beforeResetReason });
      return;
    }

    this.resetMessagesAfterAbort("recovery");
    const abortSignal = this.beginFreshPostInterruptPhase();

    const decided = await captureAgentPromise(
      async () =>
        await request.decideRetry(request.error, {
          abortSignal,
        }),
    );
    if (decided.isErr()) rethrowAgentPanic(decided.error);
    // A failed retry decision refuses recovery; the original idle error remains authoritative.
    const decision = decided.unwrapOr("fail");

    const supersedingReason = this.idleRecoverySupersedingReason();
    if (supersedingReason) {
      this.settleIdleRecovery(request, { status: "superseded", reason: supersedingReason });
      return;
    }
    if (decision === "retry") {
      this.settleIdleRecovery(request, { status: "retried" });
      return;
    }

    this.settleIdleRecovery(request, { status: "failed" });
    throw request.error;
  }

  private checkpointRecoveryDraft(message: AssistantModelMessage): void {
    const checkpoint = completedAssistantPrefix(message);
    if (checkpoint === null) return;
    this.recoveryCheckpoint = {
      baseMessages: cloneMessages(truncateToLastValidBoundary(this.state.messages).messages),
      suffixMessages: [checkpoint],
    };
  }

  private checkpointCurrentToolExchange(): void {
    this.recoveryCheckpoint = recoveryCheckpointForMessages(this.state.messages);
  }

  private finishCancellation() {
    const recoveryRequest = this.idleRecoveryRequest;
    if (recoveryRequest) {
      this.settleIdleRecovery(recoveryRequest, { status: "superseded", reason: "cancel" });
    }
    const awaitedInterrupt = this.awaitedSteeringInterrupt;
    if (awaitedInterrupt) {
      this.settleAwaitedSteeringInterrupt(awaitedInterrupt, { status: "inactive" });
    }
    this.resetMessagesAfterAbort("cancel");
    this.steeringQueue.length = 0;
    this.followUpQueue.length = 0;
    this.pendingInterrupt = null;
    this.cancelResetPending = false;
  }

  private getAbortReason(): TurnAbortReason {
    return this.abortRequestedReason ?? (this.pendingInterrupt ? "interrupt" : "manual");
  }
  private assertToolNotAborted(signal?: AbortSignal): void {
    if (signal && !signal.aborted) return;
    if (this.abortController?.signal.aborted) {
      signalAgentStateHost(new TurnAbortedError({ reason: this.getAbortReason(), phase: "tools" }));
    }
    signal?.throwIfAborted();
  }
  async executeExternalToolCall(
    input: Parameters<AgentToolHost<TOOLS>["executeExternalToolCall"]>[0],
  ): Promise<ExternalToolExecutionOutcome> {
    this.externalToolStarted?.();
    return await this.toolHost.executeExternalToolCall(input);
  }
  private normalizeNewToolMessage(message: ToolModelMessage): Promise<ToolModelMessage> {
    return this.toolHost.normalizeNewToolMessage(message);
  }
  private async checkControlBoundary(): Promise<"stop" | "again" | "ready"> {
    if (this.cancelResetPending) {
      this.emit({ type: "turn_abort", reason: "cancel", phase: "tools" });
      this.finishCancellation();
      return "stop";
    }

    const idleRecoveryRequest = this.idleRecoveryRequest;
    if (idleRecoveryRequest) {
      const supersedingReason = this.idleRecoverySupersedingReason();
      if (supersedingReason) {
        this.settleIdleRecovery(idleRecoveryRequest, {
          status: "superseded",
          reason: supersedingReason,
        });
      } else {
        this.emit({ type: "turn_abort", reason: "recovery", phase: "tools" });
        await this.finishIdleRecovery(idleRecoveryRequest);
        return "again";
      }
    }

    // Awaited steering interrupts deliver only after the active phase has settled.
    const awaitedInterrupt = this.awaitedSteeringInterrupt;
    if (awaitedInterrupt) {
      this.emit({
        type: "turn_abort",
        reason: "interrupt",
        phase: "tools",
      });
      this.resetMessagesAfterAbort("interrupt");
      this.beginFreshPostInterruptPhase();
      await this.persistBeforeQueuedInputs();
      this.deliverAwaitedSteeringInterrupt(awaitedInterrupt);
      if (this.cancelResetPending) {
        this.finishCancellation();
        return "stop";
      }
      if (this.abortController?.signal.aborted) {
        const reason = this.abortRequestedReason ?? "manual";
        this.emit({ type: "turn_abort", reason, phase: "tools" });
        return "stop";
      }
      return "again";
    }

    // `interrupt()` can arrive between awaited operations.
    if (this.pendingInterrupt) {
      const pendingInterrupt = this.takePendingInterrupt();
      if (!pendingInterrupt) return "again";

      this.emit({
        type: "turn_abort",
        reason: "interrupt",
        phase: "tools",
      });

      this.resetMessagesAfterAbort("interrupt");
      if (this.cancelResetPending) {
        this.finishCancellation();
        return "stop";
      }
      this.appendMessage(pendingInterrupt);

      this.beginFreshPostInterruptPhase();
    } else if (this.abortController?.signal.aborted) {
      const reason: TurnAbortReason = this.abortRequestedReason ?? "manual";
      this.emit({ type: "turn_abort", reason, phase: "tools" });
      return "stop";
    }

    return "ready";
  }
  private async prepareExecutionRequest(
    request: Parameters<AgentExecutionHost<TOOLS>["prepareRequest"]>[0],
  ): Promise<PreparedExecutionRequest> {
    this.activeExecutionFailurePhase = "before-step";
    request.onErrorPhase("before-step");
    const inherited = request.preparation === "continuation";
    if (!inherited) {
      await this.persistRecoveryCheckpoint();
      this.emit({ type: "turn_start" });
    }
    const turnIndex = inherited ? this.turnCounter + 1 : ++this.turnCounter;

    if (this.beforeStep) {
      const preStepSignal = request.signal ?? this.abortController?.signal;
      if (preStepSignal?.aborted) {
        signalAgentStateHost(
          new TurnAbortedError({
            reason: this.abortRequestedReason ?? (this.pendingInterrupt ? "interrupt" : "manual"),
            phase: "model",
          }),
        );
      }
      await this.beforeStep({
        step: turnIndex,
        ...(preStepSignal ? { abortSignal: preStepSignal } : {}),
      });
      if (preStepSignal?.aborted) {
        signalAgentStateHost(
          new TurnAbortedError({
            reason: this.abortRequestedReason ?? (this.pendingInterrupt ? "interrupt" : "manual"),
            phase: "model",
          }),
        );
      }
    }

    const toolSnapshot = this.createStepToolSnapshot(turnIndex);
    this.lastStepToolSnapshot = toolSnapshot;
    const allModelTools = stripToolExecuteForModel(toolSnapshot.tools);
    const deferredTools = stripToolExecuteForModel(
      Object.fromEntries(
        (this.deferredToolNames?.() ?? []).flatMap((name) =>
          this.state.tools[name] ? [[name, this.state.tools[name]]] : [],
        ),
      ),
    );

    const getAbortReason = (): TurnAbortReason =>
      this.abortRequestedReason ?? (this.pendingInterrupt ? "interrupt" : "manual");

    const abortSignal = request.signal ?? this.abortController?.signal;

    this.activeExecutionFailurePhase = "transform-messages";
    request.onErrorPhase("transform-messages");
    const throwIfPreparationAborted = () => {
      if (!abortSignal?.aborted) return;
      signalAgentStateHost(new TurnAbortedError({ reason: getAbortReason(), phase: "model" }));
    };
    const contextForMode = (
      executionMode: ExecutionRequestSelection["executionMode"],
    ): TransformMessagesContext => ({
      system: this.state.system,
      tools: executionMode === "local-tools" ? allModelTools : {},
      abortSignal,
    });
    const initialRuntime = { executionMode: request.executionMode };
    let canonicalMessages: ModelMessage[] = [];
    let preparedCanonical: ModelMessage[] = [];
    let preparationContext = contextForMode(initialRuntime.executionMode);
    throwIfPreparationAborted();
    canonicalMessages = normalizeReplayMessages(this.state.messages.map(cloneMessage));
    await this.canonicalModelCallPreflight?.(canonicalMessages, preparationContext);
    canonicalMessages = normalizeReplayMessages(this.state.messages.map(cloneMessage));
    if (this.prepareFullBudgetView) {
      preparedCanonical = await this.prepareFullBudgetView(canonicalMessages, {
        ...preparationContext,
        canonicalStartIndex: 0,
      });
    } else if (this.prepareFullModelView) {
      preparedCanonical = await this.prepareFullModelView(canonicalMessages, preparationContext);
    } else {
      preparedCanonical = canonicalMessages;
    }
    preparedCanonical = normalizeReplayMessages(preparedCanonical);
    throwIfPreparationAborted();

    const callPreparation = await request.selectRequest({
      canonicalMessages,
      fullBudgetView: preparedCanonical,
      transformContext: preparationContext,
    });
    throwIfPreparationAborted();

    const seededMessages =
      request.seedToolContext?.({
        messages: canonicalMessages,
        tools: allModelTools,
        deferredTools,
      }) ?? canonicalMessages;
    if (seededMessages !== canonicalMessages)
      this.state.messages = seededMessages.map(commitMessage);
    canonicalMessages = seededMessages;

    const suffixStart =
      callPreparation.payload.mode === "full" ? 0 : callPreparation.payload.startIndex;
    if (
      !Number.isInteger(suffixStart) ||
      suffixStart < 0 ||
      suffixStart > canonicalMessages.length
    ) {
      signalAgentStateHost(
        new AgentStateTransitionFailed({
          message: `prepareModelCall selected invalid canonical suffix index ${suffixStart}`,
        }),
      );
    }
    preparationContext = contextForMode(callPreparation.executionMode);
    const selectedCanonical = canonicalMessages.slice(suffixStart);
    let messagesForModel = this.prepareFullModelView
      ? await this.prepareFullModelView(selectedCanonical, preparationContext)
      : selectedCanonical;
    messagesForModel = normalizeReplayMessages(messagesForModel);
    const preparedLastMessage = messagesForModel.at(-1);
    if (preparedLastMessage?.role === "assistant" && !hasInlineToolResult(preparedLastMessage)) {
      signalAgentStateHost(
        new AgentStateTransitionFailed({
          message: `Prepared model view ends with an assistant message (suffixStart=${suffixStart}, canonicalMessageCount=${canonicalMessages.length})`,
        }),
      );
    }
    if (this.decorateRequestPayload) {
      messagesForModel = normalizeReplayMessages(
        await this.decorateRequestPayload(messagesForModel, preparationContext),
      );
    }
    throwIfPreparationAborted();

    if (this.captureModelViewMessages) {
      const cloned = messagesForModel.map(cloneMessage);
      this.state.debug ??= {};
      this.state.debug.lastModelViewMessages = cloned;
      this.state.debug.lastModelViewTurn = turnIndex;
      this.state.debug.lastModelViewCapturedAt = Date.now();
    }

    const lastMessage =
      messagesForModel.length > 0 ? messagesForModel[messagesForModel.length - 1] : undefined;
    if (lastMessage?.role === "assistant" && !hasInlineToolResult(lastMessage)) {
      signalAgentStateHost(
        new AgentStateTransitionFailed({
          message:
            "Request preparation produced an invalid outbound context: last message is assistant.",
        }),
      );
    }

    return {
      scopeId: String(++this.scopeCounter),
      step: turnIndex,
      system: this.state.system,
      messages: messagesForModel,
      canonicalMessages: canonicalMessages.map(cloneMessage),
      tools: allModelTools,
      deferredTools,
      selection: callPreparation,
    };
  }
  private async commitExecutionTurn(turn: ExecutionTurn): Promise<void> {
    if (this.cancelResetPending)
      signalAgentStateHost(new TurnAbortedError({ reason: "cancel", phase: "model" }));
    const truncatedToolResult =
      turn.finishReason === "length" ? truncatedToolCallResultMessage(turn.toolCalls) : null;
    const normalizedTruncatedToolResult = truncatedToolResult
      ? await this.normalizeNewToolMessage(truncatedToolResult)
      : null;
    for (const added of turn.newMessages) {
      this.state.messages.push(commitMessage(added));
    }
    if (normalizedTruncatedToolResult) {
      this.appendMessage(normalizedTruncatedToolResult);
    }
    const newMessages = normalizedTruncatedToolResult
      ? [...turn.newMessages, normalizedTruncatedToolResult]
      : turn.newMessages;
    this.recoveryCheckpoint = null;
    for (const added of newMessages) {
      if (added.role === "assistant" && getUnresolvedAssistantToolCallIds(added).length > 0) {
        this.checkpointCurrentToolExchange();
      }
    }
    if (truncateToLastValidBoundary(this.state.messages).droppedMessageCount === 0) {
      this.recoveryCheckpoint = null;
    }

    this.emit({
      type: "turn_end",
      finishReason: turn.finishReason,
      newMessages: newMessages.map(cloneMessage),
      usage: turn.usage,
      totalUsage: turn.totalUsage,
    });
    await this.persistRecoveryCheckpoint();
  }
  private async finishExecutionBoundary(
    input: ExecutionBoundaryInput,
  ): Promise<"continue" | "break"> {
    const recoverFromLength = input.continuationMessage !== undefined;
    const boundaryDecision = await this.applyTurnBoundary({
      finishReason: input.finishReason,
      modelInputMessages: input.modelInputMessages,
      executedToolCallCount: input.executedToolCallCount,
      signal: input.signal,
    });
    if (recoverFromLength) {
      this.appendMessage(input.continuationMessage!);
    }
    await this.persistBeforeQueuedInputs();

    if (this.cancelResetPending) {
      return signalAgentStateHost(new TurnAbortedError({ reason: "cancel", phase: "tools" }));
    }
    if (this.awaitedSteeringInterrupt) return "continue" as const;
    if (this.pendingInterrupt) return "continue" as const;

    // Steering should pick up any buffered follow-ups and remains ahead of
    // the normal tool-result continuation decision.
    if (this.deliverQueuedSteering(this.steeringMode)) return "continue" as const;
    if (this.abortController?.signal.aborted) return "continue" as const;

    const naturallyRequiresNextTurn =
      (input.naturallyRequiresContinuation && !boundaryDecision.endAfterTools) ||
      boundaryDecision.requiresNextTurn ||
      recoverFromLength;
    if (input.finishReason !== "tool-calls" || boundaryDecision.endAfterTools) {
      const followUps = takeQueued(this.followUpMode, this.followUpQueue);
      if (followUps.length > 0) {
        const merged = mergeUserMessages(followUps.map((entry) => entry.message));
        this.prepareInputBatch(followUps, merged);
        for (const msg of merged) {
          this.appendMessage(msg);
        }
        this.recordCanonicalInputs(followUps);
        return "continue" as const;
      }
    }

    if (input.unfinished) {
      return signalExternalToolCallHost(
        new AgentExternalHostFailed({
          cause: input.unfinished,
          message: input.unfinished.message,
        }),
      );
    }
    if (naturallyRequiresNextTurn) {
      return "continue" as const;
    }

    // A normally completed run persists its finalized messages. The
    // checkpoint is only authoritative when the active block aborts.
    this.recoveryCheckpoint = null;
    return "break" as const;
  }
  private async settleExecutionFailure(
    err: OpaqueAgentValue,
    context: ExecutionFailureContext,
  ): Promise<"continue" | "break"> {
    rethrowAgentPanic(err);
    if (err instanceof TurnAbortedError) {
      const idleRecoveryRequest = this.idleRecoveryRequest;
      if (idleRecoveryRequest && err.reason !== "recovery") {
        this.settleIdleRecovery(idleRecoveryRequest, {
          status: "superseded",
          reason: err.reason,
        });
      }
      this.emit({
        type: "turn_abort",
        reason: err.reason,
        phase: err.phase,
        detail: err.detail,
      });

      if (err.reason === "recovery" && idleRecoveryRequest) {
        await this.finishIdleRecovery(idleRecoveryRequest);
        return "continue";
      }

      if (this.cancelResetPending && err.reason !== "cancel") {
        this.finishCancellation();
        return "break";
      }

      if (err.reason === "interrupt") {
        const awaitedInterrupt = this.awaitedSteeringInterrupt;
        if (awaitedInterrupt) {
          this.resetMessagesAfterAbort("interrupt");
          this.beginFreshPostInterruptPhase();
          this.deliverAwaitedSteeringInterrupt(awaitedInterrupt);
          if (this.cancelResetPending) {
            this.finishCancellation();
            return "break";
          }
          if (this.abortController?.signal.aborted) {
            const reason = this.abortRequestedReason ?? "manual";
            this.emit({ type: "turn_abort", reason, phase: "tools" });
            return "break";
          }
          return "continue";
        }

        const interruptMessage = this.takePendingInterrupt();

        if (!interruptMessage) {
          return "break";
        }

        this.resetMessagesAfterAbort("interrupt");
        if (this.cancelResetPending) {
          this.finishCancellation();
          return "break";
        }
        this.appendMessage(interruptMessage);

        this.beginFreshPostInterruptPhase();

        return "continue";
      }

      if (err.reason === "cancel") {
        this.finishCancellation();
        return "break";
      }

      return "break";
    }

    if (this.cancelResetPending) {
      this.emit({
        type: "turn_abort",
        reason: "cancel",
        phase: this.state.pendingToolCalls.size > 0 ? "tools" : "model",
        detail: err instanceof Error ? err.message : String(err),
      });
      this.finishCancellation();
      return "break";
    }

    if (this.turnErrorHandler) {
      const lastMessage = this.state.messages.at(-1);
      let retrySafety: TurnRetrySafety;
      if (context.modelTurnCompleted) {
        retrySafety = { canRetry: false, reason: "post-model-phase" };
      } else if (context.providerExecutedTool) {
        retrySafety = { canRetry: false, reason: "provider-executed-tool" };
      } else if (lastMessage?.role === "assistant" || this.state.pendingToolCalls.size > 0) {
        retrySafety = { canRetry: false, reason: "invalid-transcript-boundary" };
      } else {
        retrySafety = { canRetry: true };
      }
      const handled = await captureAgentPromise(
        async () =>
          await this.turnErrorHandler!(err, {
            abortSignal: this.abortController?.signal,
            retrySafety,
            phase: context.phase,
          }),
      );
      if (handled.isErr()) {
        rethrowAgentPanic(handled.error);
        if (
          !this.cancelResetPending &&
          !this.pendingInterrupt &&
          !this.abortController?.signal.aborted
        ) {
          return signalExternalToolCallHost(
            new AgentExternalHostFailed({
              cause: handled.error,
              message: "Turn error handler failed",
            }),
          );
        }
      }
      const decision = handled.unwrapOr(undefined);
      if (this.cancelResetPending) {
        this.emit({
          type: "turn_abort",
          reason: "cancel",
          phase: this.state.pendingToolCalls.size > 0 ? "tools" : "model",
        });
        this.finishCancellation();
        return "break";
      }
      if (this.pendingInterrupt || this.abortController?.signal.aborted) {
        return "continue";
      }
      if (decision === "retry" && retrySafety.canRetry) {
        const hadPartialOutput = this.state.streamMessage !== null;
        this.state.streamMessage = null;
        this.emit({
          type: "turn_retry",
          hadPartialOutput,
        });
        return "continue";
      }
    }

    return signalExternalToolCallHost(
      new AgentExternalHostFailed({ cause: err, message: "Agent turn failed" }),
    );
  }
  private async runLoop(options: { newMessages: ModelMessage[] | undefined }) {
    this.state.isStreaming = true;
    this.state.streamMessage = null;
    this.state.pendingToolCalls = new Set();
    this.recoveryCheckpoint = null;
    this.state.error = undefined;
    this.state.recoveryRequired = undefined;

    this.abortController = new AbortController();
    this.abortRequestedReason = null;

    this.running = (async () => {
      this.emit({ type: "agent_start" });

      this.runTotalUsage = undefined;

      const runAttempt = await captureAgentPromise(async () => {
        if (options.newMessages) {
          for (const msg of options.newMessages) {
            this.appendMessage(msg);
          }
        }

        await this.runAdapterExecution();
        await this.persistRecoveryCheckpoint();
        this.emit({
          type: "agent_end",
          messages: this.getRecoverableMessages().map(cloneMessage),
          totalUsage: this.runTotalUsage,
        });
      });
      let runError: OpaqueAgentValue;
      if (runAttempt.isErr()) {
        const err = runAttempt.error;
        if (err instanceof Panic) {
          runError = err;
        } else {
          const handled = captureAgentOperation(() => {
            this.state.error = err instanceof Error ? err.message : String(err);
            this.emit({
              type: "agent_end",
              messages: this.getRecoverableMessages().map(cloneMessage),
              totalUsage: this.runTotalUsage,
            });
          });
          runError = err;
          if (handled.isErr()) runError = handled.error;
        }
      }
      const cleanupAttempt = captureAgentOperation(() => {
        const awaitedInterrupt = this.awaitedSteeringInterrupt;
        if (awaitedInterrupt) {
          this.settleAwaitedSteeringInterrupt(awaitedInterrupt, { status: "inactive" });
        }
        const idleRecoveryRequest = this.idleRecoveryRequest;
        if (idleRecoveryRequest) {
          this.settleIdleRecovery(idleRecoveryRequest, { status: "inactive" });
        }
        this.state.isStreaming = false;
        this.state.streamMessage = null;
        this.state.pendingToolCalls = new Set();
        this.abortController = undefined;
        this.abortRequestedReason = null;
        this.pendingInterrupt = null;
        this.canonicalInputIdsSinceCheckpoint.length = 0;
        this.toolHost.clearNormalizedCalls();
        if (this.cancelResetPending) {
          this.steeringQueue.length = 0;
          this.followUpQueue.length = 0;
        }
        this.cancelResetPending = false;
      });
      if (cleanupAttempt.isErr()) throw cleanupAttempt.error;
      if (runAttempt.isErr()) throw runError;
    })();

    await this.running;
  }

  private controlWork: Promise<ResultType<void, AgentAdapterFailure>> | undefined;
  private nativeDeliveryWork: Promise<ResultType<void, OpaqueAgentValue>> | undefined;
  private readonly boundaryReturnedInputIds = new Set<string>();
  private nativeDeliveryFailure: OpaqueAgentValue;
  private readonly nativeInputGroups = new Map<string, readonly string[]>();
  private nativeDeliveryRequested = false;
  private nativeDeliveryScheduled = false;
  private executionTerminated = false;
  private completedBoundaryInputIds: Set<string> | undefined;
  private scheduleNativeDelivery(): void {
    if (this.execution?.capabilities.steering !== "native" || this.executionTerminated) return;
    this.nativeDeliveryRequested = true;
    if (this.nativeDeliveryWork || this.nativeDeliveryScheduled) return;
    this.nativeDeliveryScheduled = true;
    queueMicrotask(() => this.beginNativeDelivery());
  }
  private beginNativeDelivery(): void {
    this.nativeDeliveryScheduled = false;
    if (!this.nativeDeliveryRequested || this.executionTerminated || this.nativeDeliveryWork)
      return;
    this.nativeDeliveryRequested = false;
    const work = captureAgentPromise(() => this.transferNativeInput());
    this.nativeDeliveryWork = work;
    void work.then((result) => this.settleNativeDelivery(work, result));
  }
  private settleNativeDelivery(
    work: Promise<ResultType<void, OpaqueAgentValue>>,
    result: ResultType<void, OpaqueAgentValue>,
  ): void {
    if (this.nativeDeliveryWork !== work) return;
    this.nativeDeliveryWork = undefined;
    if (result.isErr()) {
      this.nativeDeliveryFailure = result.error;
      this.abortController?.abort();
      const execution = this.execution;
      if (execution) this.controlWork = execution.cancel();
      return;
    }
    if (this.nativeDeliveryRequested) this.scheduleNativeDelivery();
  }
  private async transferNativeInput(): Promise<void> {
    const execution = this.execution;
    const attempt = this.attempt;
    if (!execution || !attempt || this.cancelResetPending || this.executionTerminated) return;
    // Native adapters may hold or return accepted input after its deadline. Keep the batch
    // at the step boundary so later steers cannot overtake the time-limited input.
    this.discardExpiredInputs();
    if (
      this.steeringQueue.some(
        (entry) => entry.canApply || this.boundaryReturnedInputIds.has(entry.id),
      ) ||
      this.followUpQueue.some((entry) => entry.canApply)
    )
      return;
    const batch = this.selectSteeringDelivery(this.steeringMode);
    if (!batch) return;
    this.requireActiveAttempt(execution.attemptId);
    const entries = [...batch.followUpEntries, ...batch.steeringEntries];
    this.prepareInputBatch(entries, batch.canonicalMessages);
    const first = entries[0];
    if (!first) return;
    this.nativeInputGroups.set(
      first.id,
      entries.map((entry) => entry.id),
    );
    const submitted = execution.submitInput({
      id: first.id,
      intent: "steer",
      messages: batch.canonicalMessages,
    });
    if (submitted.isErr()) {
      if (submitted.error.replaySafety !== "safe") return this.failAdapter(submitted.error);
      this.nativeInputGroups.delete(first.id);
      const returned = attempt.returnPrepared(entries.map((entry) => entry.id));
      if (returned.isErr()) this.failAdapter(returned.error);
      for (const entry of entries) this.boundaryReturnedInputIds.add(entry.id);
    }
  }
  private adapterSequence = 0;
  private acceptedAdapterSequence = -1;
  private readonly eventWaiters = new Map<
    number,
    Array<(result: ResultType<void, AgentAdapterFailure>) => void>
  >();
  private readonly scopes = new Map<string, StepToolSnapshot<TOOLS>>();
  private scopeCounter = 0;
  private activeExecutionScopeId: string | undefined;
  private readonly continuationScopes = new Map<
    string,
    {
      parentScopeId: string;
      step: number;
      settings: Pick<
        AgentExecutionState<TOOLS>,
        "system" | "providerOptions" | "reasoning" | "modelSpecifier"
      >;
    }
  >();

  private failAdapter(error: AgentAdapterFailure): never {
    this.activeAdapterFailure = error;
    rethrowAgentPanic(error.cause);
    return signalExternalToolCallHost(
      new AgentExternalHostFailed({
        cause: error.cause instanceof Error ? error.cause : error,
        message: error.message,
      }),
    );
  }
  private rethrowExecutionPanic(error: OpaqueAgentValue): void {
    rethrowAgentPanic(error);
    if (error instanceof AgentAdapterFailure) rethrowAgentPanic(error.cause);
  }
  private requireSuppliedAttempt(expected: string, supplied: string): void {
    if (expected === supplied) return;
    this.failAdapter(
      new AgentAdapterFailure({
        reason: "invalid-state",
        message: "Host request belongs to a different attempt",
        replaySafety: "safe",
      }),
    );
  }
  private requireActiveAttempt(attemptId: string): void {
    if (this.attempt?.attemptId === attemptId && this.execution?.attemptId === attemptId) return;
    this.failAdapter(
      new AgentAdapterFailure({
        reason: "invalid-state",
        message: "Execution attempt is retired",
        replaySafety: "reconcile",
      }),
    );
  }
  private acceptAttemptEvent(event: AgentExecutionEvent): void {
    const attempt = this.attempt;
    if (!attempt)
      return this.failAdapter(
        new AgentAdapterFailure({
          reason: "invalid-state",
          message: "Execution attempt is missing",
          replaySafety: "reconcile",
        }),
      );
    const accepted = attempt.accept(event);
    if (accepted.isErr()) return this.failAdapter(accepted.error);
  }
  private synchronizeCanonicalHistory(): void {
    const attempt = this.attempt;
    if (!attempt) return;
    const canonical = truncateToLastValidBoundary(this.state.messages).messages;
    const previous = attempt.messages;
    const prefixMatches = previous.every(
      (message, index) =>
        message === canonical[index] || isDeepStrictEqual(message, canonical[index]),
    );
    const inputIds = this.canonicalInputIdsSinceCheckpoint.filter((id) => {
      const state = attempt.inputState(id);
      return state === "reserved" || state === "provider-owned";
    });
    if (!prefixMatches) {
      const rebased = attempt.rebase(canonical, inputIds);
      if (rebased.isErr()) this.failAdapter(rebased.error);
      return;
    }
    const added = canonical.slice(previous.length);
    if (added.length === 0) return;
    this.acceptAttemptEvent({
      attemptId: attempt.attemptId,
      sequence: 0,
      type: "history-commit",
      messages: added,
      inputIds,
    });
  }
  private prepareInputBatch(
    entries: readonly SteeringDeliveryEntry[],
    messages: readonly ModelMessage[],
  ): void {
    const attempt = this.attempt;
    if (!attempt || entries.length === 0) return;
    for (const entry of entries) {
      if (attempt.inputState(entry.id) !== undefined) continue;
      const registered = attempt.register({
        id: entry.id,
        intent: entry.id.startsWith("follow-up-") ? "follow-up" : "steer",
        messages: [entry.message],
      });
      if (registered.isErr()) this.failAdapter(registered.error);
    }
    const ids = entries.map((entry) => entry.id);
    const reserved = attempt.reserve(ids);
    if (reserved.isErr()) this.failAdapter(reserved.error);
    const prepared = attempt.preparedBatch(ids, messages);
    if (prepared.isErr()) this.failAdapter(prepared.error);
  }
  private async hostResult<T>(
    operation: () => Promise<T>,
  ): Promise<ResultType<T, AgentAdapterFailure>> {
    const result = await captureAgentPromise(operation);
    if (result.isErr()) {
      rethrowAgentPanic(result.error);
      return Result.err(
        new AgentAdapterFailure({
          reason: "unavailable",
          message: errorMessage(result.error),
          replaySafety: "reconcile",
          cause: result.error,
        }),
      );
    }
    return Result.ok(result.value);
  }
  private snapshotSystemPrompt(system: SystemPrompt): SystemPrompt {
    if (typeof system === "string") return system;
    const sourceSystem = Array.isArray(system) ? system : [system];
    const systemMessages = sourceSystem.map((message) => {
      const snapshot = snapshotAgentMessage(message);
      if (snapshot.role === "system") return snapshot;
      return signalAgentStateHost(
        new AgentStateTransitionFailed({
          message: "System snapshot has a different role",
        }),
      );
    });
    if (Array.isArray(system)) return systemMessages;
    return systemMessages[0]!;
  }
  private snapshotExecutionState(): AgentExecutionState<TOOLS> {
    const options = snapshotAgentMessage({
      role: "system",
      content: "",
      providerOptions: this.state.providerOptions,
    });
    const partial = this.state.streamMessage
      ? snapshotAgentMessage(this.state.streamMessage)
      : null;
    const debug = this.state.debug;
    return Object.freeze({
      system: this.snapshotSystemPrompt(this.state.system),
      modelSpecifier: this.state.modelSpecifier,
      messages: this.state.messages.map(snapshotAgentMessage),
      isStreaming: this.state.isStreaming,
      streamMessage: partial?.role === "assistant" ? partial : null,
      pendingToolCalls: new Set(this.state.pendingToolCalls),
      error: this.state.error,
      providerOptions: options.providerOptions,
      reasoning: this.state.reasoning,
      debug: debug
        ? Object.freeze({
            ...debug,
            lastModelViewMessages: debug.lastModelViewMessages?.map(snapshotAgentMessage),
          })
        : undefined,
    });
  }
  private awaitAdapterEvent(
    attemptId: string,
    context: { attemptId: string; sequence: number },
  ): Promise<ResultType<void, AgentAdapterFailure>> {
    const invalid =
      context.attemptId !== attemptId ||
      this.execution?.attemptId !== attemptId ||
      !Number.isInteger(context.sequence) ||
      context.sequence < 0;
    if (invalid)
      return Promise.resolve(
        Result.err(
          new AgentAdapterFailure({
            reason: "invalid-state",
            message: "Event acknowledgement belongs to an invalid execution",
            replaySafety: "reconcile",
          }),
        ),
      );
    if (context.sequence <= this.acceptedAdapterSequence)
      return Promise.resolve(Result.ok(undefined));
    if (this.executionTerminated)
      return Promise.resolve(
        Result.err(
          new AgentAdapterFailure({
            reason: "invalid-state",
            message: "Execution ended before event acceptance",
            replaySafety: "reconcile",
          }),
        ),
      );
    return new Promise((resolve) => {
      const waiters = this.eventWaiters.get(context.sequence) ?? [];
      waiters.push(resolve);
      this.eventWaiters.set(context.sequence, waiters);
    });
  }
  private settleAdapterEvent(sequence: number): void {
    this.acceptedAdapterSequence = sequence;
    for (const [pendingSequence, waiters] of this.eventWaiters) {
      if (pendingSequence > sequence) continue;
      this.eventWaiters.delete(pendingSequence);
      for (const resolve of waiters) resolve(Result.ok(undefined));
    }
  }
  private rejectEventWaiters(): void {
    this.executionTerminated = true;
    const failure = new AgentAdapterFailure({
      reason: "invalid-state",
      message: "Execution ended before event acceptance",
      replaySafety: "reconcile",
    });
    for (const waiters of this.eventWaiters.values()) {
      for (const resolve of waiters) resolve(Result.err(failure));
    }
    this.eventWaiters.clear();
  }
  private requireCurrentScope(scopeId: string): void {
    if (this.activeExecutionScopeId === scopeId && this.scopes.has(scopeId)) return;
    this.failAdapter(
      new AgentAdapterFailure({
        reason: "invalid-state",
        message: "Execution scope is no longer current",
        replaySafety: "reconcile",
      }),
    );
  }
  private inheritedSettings() {
    const state = this.snapshotExecutionState();
    return {
      system: state.system,
      providerOptions: state.providerOptions,
      reasoning: state.reasoning,
      modelSpecifier: state.modelSpecifier,
    };
  }
  private async prepareNativeContext(
    attemptId: string,
    signal: AbortSignal,
    inherited: boolean,
    projectToolContext?: AgentToolContextProjection,
  ): Promise<AgentPreparedContext> {
    signal.throwIfAborted();
    const prepared = await this.prepareExecutionRequest({
      executionMode: "local-tools",
      signal: AbortSignal.any([
        signal,
        ...(this.abortController ? [this.abortController.signal] : []),
      ]),
      ...(inherited ? { preparation: "continuation" as const } : {}),
      onErrorPhase: () => {},
      selectRequest: async () => ({ executionMode: "local-tools", payload: { mode: "full" } }),
    });
    this.requireActiveAttempt(attemptId);
    this.scopes.set(prepared.scopeId, this.lastStepToolSnapshot!);
    const deferredNames = new Set(Object.keys(prepared.deferredTools ?? {}));
    const declarations = projectToolContext
      ? {
          ...prepared.tools,
          ...prepared.deferredTools,
        }
      : prepared.tools;
    const definitions = await Promise.all(
      Object.entries(declarations).map(async ([name, definition]) => ({
        name,
        description:
          typeof definition.description === "function"
            ? definition.description({ context: this.context })
            : (definition.description ?? ""),
        inputSchemaJson: JSON.stringify(await asSchema(definition.inputSchema).jsonSchema),
        strict: definition.strict,
        providerOptions: snapshotAgentMessage({
          role: "system",
          content: "",
          providerOptions: definition.providerOptions,
        }).providerOptions,
        ...(definition.outputSchema === undefined
          ? {}
          : {
              outputSchemaJson: JSON.stringify(await asSchema(definition.outputSchema).jsonSchema),
            }),
      })),
    );
    const tools = definitions.filter((tool) => tool.name in prepared.tools);
    const context: AgentPreparedContext = {
      scopeId: prepared.scopeId,
      step: prepared.step,
      messages: prepared.messages,
      canonicalMessages: this.state.messages.map(cloneMessage),
      system: this.snapshotSystemPrompt(prepared.system),
      tools,
      ...(projectToolContext
        ? {
            deferredTools: definitions.filter((tool) => deferredNames.has(tool.name)),
          }
        : {}),
    };
    const seeded = projectToolContext ? projectToolContext(context) : Result.ok(context);
    if (seeded.isErr()) this.failAdapter(seeded.error);
    if (!inherited) this.state.messages = seeded.value.canonicalMessages.map(commitMessage);
    this.synchronizeCanonicalHistory();
    this.activeExecutionFailurePhase = "model-call";
    return seeded.value;
  }
  private createExecutionHost(attemptId: string): AgentExecutionHost<TOOLS> {
    const active = () => this.requireActiveAttempt(attemptId);
    return {
      awaitEvent: (context) => this.awaitAdapterEvent(attemptId, context),
      refreshContinuationPayload: ({ scopeId, messages, signal }) =>
        this.hostResult(async () => {
          active();
          this.requireCurrentScope(scopeId);
          signal.throwIfAborted();
          if (!this.decorateRequestPayload) return messages;
          const decorated = await this.decorateRequestPayload(messages, {
            system: this.state.system,
            tools: stripToolExecuteForModel(this.scopes.get(scopeId)!.tools),
            abortSignal: signal,
          });
          active();
          this.requireCurrentScope(scopeId);
          signal.throwIfAborted();
          return decorated;
        }),
      prepareContinuation: (context) =>
        this.hostResult(async () => {
          active();
          this.requireSuppliedAttempt(attemptId, context.attemptId);
          this.requireCurrentScope(context.scopeId);
          const prepared = await this.prepareNativeContext(
            attemptId,
            context.signal,
            true,
            context.projectToolContext,
          );
          this.requireCurrentScope(context.scopeId);
          this.continuationScopes.set(prepared.scopeId, {
            parentScopeId: context.scopeId,
            step: prepared.step,
            settings: this.inheritedSettings(),
          });
          return prepared;
        }),
      beginContinuation: (context) =>
        this.hostResult(async () => {
          active();
          this.requireSuppliedAttempt(attemptId, context.attemptId);
          context.signal.throwIfAborted();
          const candidate = this.continuationScopes.get(context.scopeId);
          const snapshot = this.scopes.get(context.scopeId);
          if (!candidate || !snapshot || candidate.step !== this.turnCounter + 1)
            this.failAdapter(
              new AgentAdapterFailure({
                reason: "invalid-state",
                message: "Continuation scope is not reserved for the next step",
                replaySafety: "reconcile",
              }),
            );
          this.requireCurrentScope(candidate.parentScopeId);
          if (
            !isDeepStrictEqual(candidate.settings, this.inheritedSettings()) ||
            !isDeepStrictEqual(snapshot, this.createStepToolSnapshot(candidate.step))
          )
            this.failAdapter(
              new AgentAdapterFailure({
                reason: "invalid-state",
                message: "Inherited execution settings changed after preparation",
                replaySafety: "reconcile",
              }),
            );
          this.turnCounter = candidate.step;
          this.activeExecutionScopeId = context.scopeId;
          this.lastStepToolSnapshot = snapshot;
          this.continuationScopes.clear();
          this.emit({ type: "turn_start" });
        }),
      controlBoundary: async () => {
        active();
        if (this.pendingAdapterRebind) {
          this.adapterRebindContinuation = true;
          return "stop";
        }
        return await this.checkControlBoundary();
      },
      prepareRequest: async (request) => {
        active();
        const prepared = await this.prepareExecutionRequest(request);
        active();
        this.scopes.set(prepared.scopeId, this.lastStepToolSnapshot!);
        this.synchronizeCanonicalHistory();
        return prepared;
      },
      commitTurn: async (turn) => {
        active();
        await this.commitExecutionTurn(turn);
        active();
      },
      finishBoundary: async (input) => {
        active();
        const result = await this.finishExecutionBoundary(input);
        active();
        this.synchronizeCanonicalHistory();
        return this.closeCompletedAdapterBoundary(result);
      },
      settleFailure: async (error, context) => {
        active();
        const decision = await this.settleExecutionFailure(error, context);
        return this.finishAdapterBoundary(decision);
      },
      executeToolBatch: async (calls, scopeId, projectResult) => {
        active();
        const snapshot = this.scopes.get(scopeId);
        if (!snapshot)
          return Result.err(
            new ToolBatchExecutionFailed({
              cause: new Error("Unknown tool authority scope"),
              message: "Unknown tool authority scope",
            }),
          );
        const result = await this.toolHost.executeToolCalls(calls, snapshot, projectResult);
        active();
        if (result.isErr()) {
          this.synchronizeCanonicalHistory();
          return result;
        }
        this.recoveryCheckpoint = null;
        this.synchronizeCanonicalHistory();
        return result;
      },
      readState: () => {
        active();
        return this.snapshotExecutionState();
      },
      recordExecutionTransport: (transport) => {
        active();
        this.lastExecutionTransport = transport;
      },
      recordModelView: (messages, step, preProjectionMessages, wireContext) => {
        active();
        if (wireContext?.adapterTransport) {
          this.lastExecutionTransport = wireContext.adapterTransport;
        }
        if (this.captureModelViewMessages || isTelemetryErrorCaptureActive()) {
          this.latestModelView = {
            messages,
            ...(preProjectionMessages ? { preProjectionMessages } : {}),
            step,
            ...(wireContext ? { wireContext } : {}),
          };
        } else {
          this.latestModelView = null;
        }
        if (!this.captureModelViewMessages) return;
        this.state.debug ??= {};
        this.state.debug.lastModelViewMessages = messages.map(snapshotAgentMessage);
        this.state.debug.lastModelViewTurn = step;
        this.state.debug.lastModelViewCapturedAt = Date.now();
      },
      signal: () => this.abortController?.signal,
      abortReason: () => this.getAbortReason(),
      publish: (event) => {
        active();
        this.emit(event);
      },
      checkpointDraft: (message) => {
        active();
        this.checkpointRecoveryDraft(message);
      },
      setStreamMessage: (message) => {
        active();
        this.state.streamMessage = message;
      },
      normalizeToolMessage: (message) => this.toolHost.normalizeNewToolMessage(message),
      normalizeAssistantMessage: (message) => this.toolHost.normalizeNewAssistantMessage(message),
      clearNormalizedCalls: () => this.toolHost.clearNormalizedCalls(),
      observeExternalTools: (handler) => {
        active();
        this.externalToolStarted = handler;
      },
      prepareContext: (context) =>
        this.hostResult(async () => {
          active();
          this.requireSuppliedAttempt(attemptId, context.attemptId);
          const prepared = await this.prepareNativeContext(
            attemptId,
            context.signal,
            false,
            context.projectToolContext,
          );
          this.activeExecutionScopeId = prepared.scopeId;
          this.continuationScopes.clear();
          return prepared;
        }),
      executeTools: (context) =>
        this.hostResult(async () => {
          active();
          if (context.attemptId !== attemptId)
            this.failAdapter(
              new AgentAdapterFailure({
                reason: "invalid-state",
                message: "Tool request belongs to another attempt",
                replaySafety: "safe",
              }),
            );
          const snapshot = this.scopes.get(context.scopeId);
          if (!snapshot)
            this.failAdapter(
              new AgentAdapterFailure({
                reason: "invalid-state",
                message: "Tool authority scope is unknown",
                replaySafety: "safe",
              }),
            );
          const executeCall = async (call: (typeof context.calls)[number]) => {
            const outcome = await this.toolHost.executeExternalToolCall(
              {
                toolCallId: call.callId,
                toolName: call.name,
                input: normalizeToolCallInputValue(call.inputJson),
                abortSignal: context.signal,
              },
              snapshot,
            );
            active();
            const settled = {
              callId: call.callId,
              executedCallCount: 1,
              message: {
                role: "tool" as const,
                content: [
                  {
                    type: "tool-result" as const,
                    toolCallId: call.callId,
                    toolName: call.name,
                    output: outcome.toolOutput,
                  },
                ],
              },
            };
            await context.onSettled?.(settled, outcome);
            return settled;
          };
          const results = [];
          for (const group of groupToolCalls(context.calls, (call) => call.name)) {
            const completed = await Promise.all(
              group.map((call) => captureAgentPromise(() => executeCall(call))),
            );
            for (const captured of completed) {
              const outcome = resultOutcome(captured);
              if (!outcome.ok)
                this.failAdapter(
                  new AgentAdapterFailure({
                    reason: "unavailable",
                    message: errorMessage(outcome.error),
                    replaySafety: "reconcile",
                    cause: outcome.error,
                  }),
                );
              results.push(outcome.value);
            }
          }
          return results;
        }),
      boundary: (context) =>
        this.hostResult(async () => {
          active();
          this.requireSuppliedAttempt(attemptId, context.attemptId);
          context.signal.throwIfAborted();
          const result = await this.finishExecutionBoundary(context);
          active();
          this.synchronizeCanonicalHistory();
          const action = this.closeCompletedAdapterBoundary(result);
          return action === "continue"
            ? {
                action: "continue" as const,
                inputs: [],
                messages: this.state.messages.map(cloneMessage),
              }
            : { action: "complete" as const, messages: this.state.messages.map(cloneMessage) };
        }),
    };
  }
  private hasPendingExecutionControl(): boolean {
    return (
      this.pendingInterrupt !== null ||
      this.awaitedSteeringInterrupt !== null ||
      this.idleRecoveryRequest !== null
    );
  }
  private async prepareControlReplacement(): Promise<boolean> {
    while (true) {
      const control = await this.checkControlBoundary();
      if (control === "ready") return true;
      if (control === "stop") return false;
    }
  }
  private async prepareReplacementInputs(): Promise<void> {
    await this.persistBeforeQueuedInputs();
    if (this.deliverQueuedSteering(this.steeringMode)) {
      await this.persistRecoveryCheckpoint();
      return;
    }
    if (this.steeringQueue.length > 0) {
      return signalAgentStateHost(
        new AgentStateTransitionFailed({
          message: "Uncommitted steering could not be prepared for the next execution",
        }),
      );
    }
    const followUps = takeQueued(this.followUpMode, this.followUpQueue);
    if (followUps.length === 0) return;
    const messages = mergeUserMessages(followUps.map((entry) => entry.message));
    this.prepareInputBatch(followUps, messages);
    for (const message of messages) this.appendMessage(message);
    this.recordCanonicalInputs(followUps);
    await this.persistRecoveryCheckpoint();
  }
  private async runAdapterExecution(): Promise<void> {
    let setup: "none" | "inputs" | "controls" = "none";
    while (true) {
      const outcome = resultOutcome(
        await captureAgentPromise(() => this.runSingleAdapterExecution(setup)),
      );
      const retired = this.retiredExecution;
      if (!outcome.ok) rethrowAgentPanic(outcome.error);
      if (this.cancelResetPending) {
        this.finishCancellation();
        return;
      }
      if (retired?.cleanupComplete && this.hasPendingExecutionControl()) {
        setup = "controls";
        continue;
      }
      if (outcome.ok) {
        if (
          retired?.cleanupComplete &&
          this.adapterRebindContinuation &&
          this.abortRequestedReason !== "manual"
        ) {
          setup = "inputs";
          continue;
        }
        if (
          retired?.cleanupComplete &&
          retired.hasLateInputs &&
          this.abortRequestedReason !== "manual"
        ) {
          setup = "inputs";
          continue;
        }
        return;
      }
      if (!retired || retired.retryOwner === "adapter") {
        return signalExternalToolCallHost(
          new AgentExternalHostFailed({
            cause: outcome.error,
            message: errorMessage(outcome.error),
          }),
        );
      }
      const failure =
        this.activeAdapterFailure instanceof AgentAdapterFailure
          ? this.activeAdapterFailure
          : new AgentAdapterFailure({
              reason: "unavailable",
              message: errorMessage(outcome.error),
              replaySafety: "reconcile",
              cause: outcome.error,
            });
      if (retired.unresolvedInputIds.length > 0) {
        this.state.recoveryRequired = {
          attemptId: retired.attemptId,
          inputIds: [...retired.unresolvedInputIds],
        };
      }
      const handler = this.turnErrorHandler;
      if (!handler || !retired.cleanupComplete || this.abortRequestedReason === "manual") {
        return signalExternalToolCallHost(
          new AgentExternalHostFailed({
            cause: outcome.error,
            message: errorMessage(outcome.error),
          }),
        );
      }
      const hadPartialOutput = this.state.streamMessage !== null;
      this.resetMessagesAfterAbort("recovery");
      const lastMessage = this.state.messages.at(-1);
      const canRetry =
        lastMessage?.role !== "assistant" ||
        hasInlineToolResult(lastMessage) ||
        this.steeringQueue.length > 0 ||
        this.followUpQueue.length > 0;
      const retrySafety: TurnRetrySafety = canRetry
        ? { canRetry: true }
        : { canRetry: false, reason: "invalid-transcript-boundary" };
      const abortSignal = this.beginFreshPostInterruptPhase();
      await this.persistRecoveryCheckpoint();
      const handled = await captureAgentPromise(
        async () => await handler(failure, { abortSignal, retrySafety, phase: retired.phase }),
      );
      if (handled.isErr()) rethrowAgentPanic(handled.error);
      if (this.cancelResetPending) {
        this.finishCancellation();
        return;
      }
      if (this.hasPendingExecutionControl()) {
        setup = "controls";
        continue;
      }
      if (handled.isErr()) {
        return signalExternalToolCallHost(
          new AgentExternalHostFailed({
            cause: handled.error,
            message: "Turn error handler failed",
          }),
        );
      }
      if (handled.value === "retry" && canRetry && !abortSignal.aborted) {
        this.emit({ type: "turn_retry", hadPartialOutput });
        setup = "inputs";
        continue;
      }
      return signalExternalToolCallHost(
        new AgentExternalHostFailed({ cause: outcome.error, message: errorMessage(outcome.error) }),
      );
    }
  }

  private async runSingleAdapterExecution(setup: "none" | "inputs" | "controls"): Promise<void> {
    const attemptId = `execution-${++this.attemptCounter}`;
    this.attempt = new AgentAttempt(attemptId, this.state.messages);
    this.adapterSequence = 0;
    this.acceptedAdapterSequence = -1;
    this.executionTerminated = false;
    this.pendingAdapterRebind = false;
    this.adapterRebindContinuation = false;
    this.completedBoundaryInputIds = undefined;
    this.nativeDeliveryFailure = undefined;
    this.activeAdapterFailure = undefined;
    this.retiredExecution = undefined;
    this.lastExecutionTransport = undefined;
    this.latestModelView = null;
    this.activeExecutionFailurePhase = "before-step";
    const constructed = await captureAgentPromise(async () => {
      if (setup === "controls") {
        const ready = await this.prepareControlReplacement();
        if (!ready) return undefined;
        await this.persistRecoveryCheckpoint();
      }
      if (setup === "inputs") await this.prepareReplacementInputs();
      return this.adapter.createExecution({
        attemptId,
        messages: this.state.messages.map(cloneMessage),
        host: this.createExecutionHost(attemptId),
      });
    });
    if (constructed.isErr()) {
      this.attempt.retire();
      this.attempt = undefined;
      return signalExternalToolCallHost(
        new AgentExternalHostFailed({
          cause: constructed.error,
          message: errorMessage(constructed.error),
        }),
      );
    }
    const execution = constructed.value;
    if (!execution) {
      this.attempt.retire();
      this.attempt = undefined;
      return;
    }
    this.execution = execution;
    let completedInputIds: Set<string> | undefined;
    const outcome = await captureAgentPromise(async () => {
      this.activeExecutionFailurePhase = "model-call";
      const started = execution.start();
      if (started.isErr()) this.failAdapter(started.error);
      for await (const received of execution.events) {
        const event = this.commitEventMessages(this.expandNativeInputIds(received));
        this.requireActiveAttempt(attemptId);
        if (event.sequence !== this.adapterSequence)
          this.failAdapter(
            new AgentAdapterFailure({
              reason: "protocol",
              message: "Adapter event is out of order",
              replaySafety: "reconcile",
            }),
          );
        this.adapterSequence += 1;
        if (event.type === "terminal") this.executionTerminated = true;
        this.acceptAttemptEvent(event);
        if (event.type === "terminal") {
          if (event.outcome.status === "completed") {
            completedInputIds =
              this.completedBoundaryInputIds ??
              new Set([...this.steeringQueue, ...this.followUpQueue].map((entry) => entry.id));
          }
          this.settleAdapterEvent(event.sequence);
          if (event.outcome.status === "failed") this.failAdapter(event.outcome.error);
          if (this.cancelResetPending) this.finishCancellation();
          return;
        }
        await this.projectExecutionEvent(event);
        this.settleAdapterEvent(event.sequence);
      }
      this.failAdapter(
        new AgentAdapterFailure({
          reason: "protocol",
          message: "Adapter ended without a terminal event",
          replaySafety: "reconcile",
        }),
      );
    });
    this.rejectEventWaiters();
    const nativeWork = this.nativeDeliveryWork;
    if (nativeWork) {
      const delivered = await nativeWork;
      if (delivered.isErr()) this.nativeDeliveryFailure = delivered.error;
    }
    const controlled = resultOutcome(
      await captureAgentPromise(async () =>
        this.controlWork ? await this.controlWork : Result.ok<void, AgentAdapterFailure>(undefined),
      ),
    );
    const disposed = resultOutcome(await captureAgentPromise(() => execution.dispose()));
    this.attempt.retire();
    const disposeOutcome = disposed.ok ? resultOutcome(disposed.value) : undefined;
    this.retiredExecution = {
      attemptId,
      retryOwner: execution.retryOwner ?? "host",
      unresolvedInputIds: this.attempt.pendingInputs
        .filter((input) => this.attempt?.inputState(input.id) === "unresolved")
        .map((input) => input.id),
      cleanupComplete: disposeOutcome?.ok === true,
      hasLateInputs:
        completedInputIds !== undefined &&
        [...this.steeringQueue, ...this.followUpQueue].some(
          (entry) => !completedInputIds?.has(entry.id),
        ),
      phase: this.activeExecutionFailurePhase,
    };
    this.attempt = undefined;
    this.execution = undefined;
    this.controlWork = undefined;
    this.nativeDeliveryWork = undefined;
    this.nativeDeliveryRequested = false;
    this.externalToolStarted = undefined;
    this.scopes.clear();
    this.continuationScopes.clear();
    this.activeExecutionScopeId = undefined;
    this.nativeInputGroups.clear();
    this.boundaryReturnedInputIds.clear();
    const controlResult = controlled.ok ? resultOutcome(controlled.value) : undefined;
    if (outcome.isErr()) this.rethrowExecutionPanic(outcome.error);
    this.rethrowExecutionPanic(this.nativeDeliveryFailure);
    if (!controlled.ok) this.rethrowExecutionPanic(controlled.error);
    if (controlResult && !controlResult.ok) this.rethrowExecutionPanic(controlResult.error);
    if (!disposed.ok) this.rethrowExecutionPanic(disposed.error);
    if (disposeOutcome && !disposeOutcome.ok) this.rethrowExecutionPanic(disposeOutcome.error);
    if (outcome.isErr())
      return signalExternalToolCallHost(
        new AgentExternalHostFailed({ cause: outcome.error, message: errorMessage(outcome.error) }),
      );
    if (this.nativeDeliveryFailure !== undefined)
      return signalExternalToolCallHost(
        new AgentExternalHostFailed({
          cause: this.nativeDeliveryFailure,
          message: errorMessage(this.nativeDeliveryFailure),
        }),
      );
    if (!controlled.ok)
      return signalExternalToolCallHost(
        new AgentExternalHostFailed({
          cause: controlled.error,
          message: errorMessage(controlled.error),
        }),
      );
    if (controlResult && !controlResult.ok) this.failAdapter(controlResult.error);
    if (!disposed.ok)
      return signalExternalToolCallHost(
        new AgentExternalHostFailed({
          cause: disposed.error,
          message: errorMessage(disposed.error),
        }),
      );
    if (disposeOutcome && !disposeOutcome.ok) this.failAdapter(disposeOutcome.error);
  }

  private expandNativeInputIds(event: AgentExecutionEvent): AgentExecutionEvent {
    if (event.type !== "delivery" && event.type !== "history-commit") return event;
    const inputIds = [
      ...new Set(event.inputIds.flatMap((id) => this.nativeInputGroups.get(id) ?? [id])),
    ];
    return { ...event, inputIds };
  }
  /** The attempt and the history then hold the same messages. */
  private commitEventMessages(event: AgentExecutionEvent): AgentExecutionEvent {
    if (event.type !== "history-commit") return event;
    return { ...event, messages: event.messages.map(commitMessage) };
  }
  private async projectExecutionEvent(event: AgentExecutionEvent): Promise<void> {
    switch (event.type) {
      case "history-commit":
        for (const message of event.messages) this.appendMessage(message);
        this.recoveryCheckpoint = null;
        this.markInputsCanonical(event.inputIds, true);
        this.steeringQueue = this.steeringQueue.filter(
          (entry) => !event.inputIds.includes(entry.id),
        );
        this.followUpQueue = this.followUpQueue.filter(
          (entry) => !event.inputIds.includes(entry.id),
        );
        this.state.streamMessage = null;
        await this.persistRecoveryCheckpoint();
        this.scheduleNativeDelivery();
        return;
      case "history-checkpoint": {
        this.recoveryCheckpoint = recoveryCheckpointForMessages(event.messages);
        const last = event.messages.at(-1);
        const toolsStart = last && getUnresolvedAssistantToolCallIds(last).length > 0;
        if (toolsStart) await this.persistRecoveryCheckpoint();
        return;
      }
      case "usage":
        this.runTotalUsage = sumLanguageModelUsage(this.runTotalUsage, event.usage);
        return;
      case "message":
        this.emit({
          type: event.phase === "start" ? "message_start" : "message_end",
          message: cloneMessage(event.message),
        });
        return;
      case "output": {
        const output = event.output;
        const partial = this.state.streamMessage ?? { role: "assistant" as const, content: [] };
        if (!this.state.streamMessage)
          this.emit({ type: "message_start", message: cloneMessage(partial) });
        if (
          Array.isArray(partial.content) &&
          output.phase === "delta" &&
          output.kind !== "tool-input"
        )
          upsertTextPart(partial.content, output.kind, output.delta ?? "");
        this.state.streamMessage = partial;
        this.emit({
          type: "message_update",
          message: cloneMessage(partial),
          assistantMessageEvent: projectAgentOutput(output),
        });
        if (output.phase === "end")
          this.emit({ type: "message_end", message: cloneMessage(partial) });
        return;
      }
      case "turn-end":
        this.emit({
          type: "turn_end",
          finishReason: event.finishReason,
          newMessages: [...event.messages],
          usage: event.usage,
          totalUsage: event.totalUsage,
        });
        return;
      case "delivery":
        if (event.status === "returned") {
          for (const id of event.inputIds) this.boundaryReturnedInputIds.add(id);
        }
        return;
      case "terminal":
        return;
    }
  }

  private async applyTurnBoundary(input: {
    finishReason: FinishReason;
    modelInputMessages: readonly ModelMessage[];
    executedToolCallCount: number;
    signal?: AbortSignal;
  }): Promise<{ requiresNextTurn: boolean; endAfterTools?: boolean }> {
    if (!this.turnBoundaryHandler) return { requiresNextTurn: false };

    const getAbortReason = (): TurnAbortReason =>
      this.abortRequestedReason ?? (this.pendingInterrupt ? "interrupt" : "manual");
    const assertNotAborted = () => {
      if ((input.signal ?? this.abortController?.signal)?.aborted) {
        signalAgentStateHost(new TurnAbortedError({ reason: getAbortReason(), phase: "tools" }));
      }
    };

    assertNotAborted();
    const decision = await this.turnBoundaryHandler({
      finishReason: input.finishReason,
      modelInputMessages: input.modelInputMessages.map(cloneMessage),
      executedToolCallCount: input.executedToolCallCount,
      abortSignal: input.signal ?? this.abortController?.signal,
    });
    assertNotAborted();

    const appended: ModelMessage[] = [];
    for (const message of decision.append ?? []) {
      appended.push(
        message.role === "tool" ? await this.normalizeNewToolMessage(message) : message,
      );
    }
    assertNotAborted();
    for (const message of appended) this.appendMessage(message);
    return {
      endAfterTools: decision.endAfterTools,
      requiresNextTurn: appended.length > 0 || decision.forceNextTurn === true,
    };
  }
}
