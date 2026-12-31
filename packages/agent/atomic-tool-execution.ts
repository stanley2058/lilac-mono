import { OperationAndCleanupFailed } from "@stanley2058/lilac-utils/error-capture";
import {
  asSchema,
  InvalidToolInputError,
  type ModelMessage,
  type ToolModelMessage,
  type ToolSet,
} from "ai";
import { Result, TaggedError, type Panic, type Result as ResultType } from "better-result";
import { createLogger } from "@stanley2058/lilac-utils/logging";
import { errorMessage } from "@stanley2058/lilac-utils/runtime-utils";

import {
  captureAgentOperation,
  captureAgentPromise,
  isAgentPanic,
  rethrowAgentPanic,
  type OpaqueAgentValue,
} from "./failure-adapters";
import type { AgentToolCall } from "./tool-call";

const logger = createLogger({ module: "atomic-tool-execution" });
const UNSERIALIZABLE_TOOL_RESULT = "[tool result is not JSON-serializable]";
/** How long a tool may take to stop. */
export const TOOL_STOP_GRACE_MS = 5_000;
export const UNSTOPPED_TOOL_CALL_ERROR =
  "This tool call was told to stop but did not. It may still be running and may still take effect. Check before you repeat it.";

export type ToolResultOutput = Extract<
  ToolModelMessage["content"][number],
  { type: "tool-result" }
>["output"];

export type NormalizeToolResultOutputFn = (
  output: ToolResultOutput,
  context: {
    toolCallId: string;
    toolName: string;
    bypassGenericOutputNormalizer?: boolean;
    aggregateOutputBudgetExempt?: boolean;
  },
) => ToolResultOutput | Promise<ToolResultOutput>;

export type SettledToolResultOutputEntry = {
  output: ToolResultOutput;
  context: Parameters<NormalizeToolResultOutputFn>[1];
};

export type NormalizeSettledToolResultOutputsFn = (
  entries: readonly SettledToolResultOutputEntry[],
  normalizeUnspilled?: NormalizeToolResultOutputFn,
) => Promise<ToolResultOutput[]>;

export type AtomicToolInputValidation =
  | { type: "prevalidated" }
  | { type: "invalid"; error?: OpaqueAgentValue }
  | { type: "validate" };

export type AtomicToolExecutionOutcomeKind = "success" | "invalid-input" | "denied" | "error";

export type AtomicToolExecutionOutcome = {
  result: unknown;
  isError: boolean;
  toolOutput: ToolResultOutput;
  outcome: AtomicToolExecutionOutcomeKind;
};

export class AtomicToolStreamFailed extends TaggedError("AtomicToolStreamFailed")<{
  readonly cause: unknown;
  readonly message: string;
}> {}

export class AtomicToolStreamCleanupFailed extends TaggedError("AtomicToolStreamCleanupFailed")<{
  readonly cause: unknown;
  readonly message: string;
}> {}

export type AtomicToolStreamError =
  | AtomicToolStreamFailed
  | AtomicToolStreamCleanupFailed
  | OperationAndCleanupFailed;

export class AtomicToolTerminalCleanupFailed extends TaggedError(
  "AtomicToolTerminalCleanupFailed",
)<{
  readonly cause: OpaqueAgentValue;
  readonly message: string;
}> {}

export class AtomicToolOperationAndCleanupError extends Error {
  constructor(
    readonly operationError: OpaqueAgentValue,
    readonly cleanupError: AtomicToolTerminalCleanupFailed,
  ) {
    super(
      `Atomic tool operation failed: ${errorMessage(operationError)}; terminal cleanup failed: ${cleanupError.message}`,
      { cause: cleanupError },
    );
    this.name = "AtomicToolOperationAndCleanupError";
  }
}

export class AtomicToolExecutionFailed extends TaggedError("AtomicToolExecutionFailed")<{
  readonly cause: OpaqueAgentValue;
  readonly message: string;
}> {}

export type AtomicToolExecutionEvent =
  | {
      type: "tool_execution_start";
      toolCallId: string;
      toolName: string;
      args: unknown;
    }
  | {
      type: "tool_execution_update";
      toolCallId: string;
      toolName: string;
      args: unknown;
      partialResult: unknown;
    }
  | {
      type: "tool_execution_end";
      toolCallId: string;
      toolName: string;
      args: unknown;
      result: unknown;
      isError: boolean;
      output: ToolResultOutput;
      outcome: AtomicToolExecutionOutcomeKind;
    };

export type ExecuteAtomicToolCallOptions = {
  call: AgentToolCall;
  tools: ToolSet;
  messages: ModelMessage[];
  context?: unknown;
  abortSignal?: AbortSignal;
  pendingToolCalls: Set<string>;
  inputValidation: AtomicToolInputValidation;
  normalizeToolResultOutput?: NormalizeToolResultOutputFn;
  bypassGenericOutputNormalizer?: boolean;
  aggregateOutputBudgetExempt?: boolean;
  executionRejection?: string;
  assertNotAborted?: () => void;
  onEvent?: (event: AtomicToolExecutionEvent) => void;
};

type JsonToolOutputValue = Extract<ToolResultOutput, { type: "json" }>["value"];

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    Symbol.asyncIterator in value &&
    typeof value[Symbol.asyncIterator] === "function"
  );
}

function isInvalidToolInputError(error: unknown): boolean {
  if (InvalidToolInputError.isInstance(error)) return true;
  if (!(error instanceof Error)) return false;
  if (error.name === "ZodError") return true;
  return isInvalidToolInputError(error.cause);
}

function isJsonToolOutputValue(value: unknown): value is JsonToolOutputValue {
  return isJsonToolOutputValueInner(value, new WeakSet<object>());
}

function isJsonToolOutputValueInner(
  value: unknown,
  activeObjects: WeakSet<object>,
): value is JsonToolOutputValue {
  if (value === null) return true;

  switch (typeof value) {
    case "string":
    case "boolean":
      return true;
    case "number":
      return Number.isFinite(value);
    case "object": {
      if (activeObjects.has(value)) return false;
      activeObjects.add(value);
      const inspected = captureAgentOperation(() => {
        const values = Array.isArray(value) ? value : Object.values(value);
        return values.every((item) => isJsonToolOutputValueInner(item, activeObjects));
      });
      activeObjects.delete(value);
      if (inspected.isErr()) {
        rethrowAgentPanic(inspected.error);
        return false;
      }
      return inspected.value;
    }
    default:
      return false;
  }
}

function toJsonToolOutputValue(value: unknown): JsonToolOutputValue {
  if (typeof value === "undefined") return null;
  if (isJsonToolOutputValue(value)) return value;

  const serialized = captureAgentOperation(() => {
    const parsed: unknown = JSON.parse(JSON.stringify(value));
    return isJsonToolOutputValue(parsed) ? parsed : undefined;
  });
  if (serialized.isErr()) {
    rethrowAgentPanic(serialized.error);
    return String(value);
  }
  return serialized.value === undefined ? String(value) : serialized.value;
}

function stringifyToolInput(value: OpaqueAgentValue): string {
  const serialized = captureAgentOperation(() => JSON.stringify(value) ?? errorMessage(value));
  if (serialized.isErr()) {
    rethrowAgentPanic(serialized.error);
    return errorMessage(value);
  }
  return serialized.value;
}

function capturedToolError(cause: OpaqueAgentValue, message: string): Error {
  return cause instanceof Error ? cause : new Error(message, { cause });
}

function invalidInputMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error) return stringifyToolInput(error);
  return "Invalid tool input.";
}

export async function consumeAtomicToolResultStream(
  stream: AsyncIterable<unknown>,
  onUpdate: (value: unknown) => void,
): Promise<ResultType<unknown, AtomicToolStreamError>> {
  const iterator = stream[Symbol.asyncIterator]();
  let last: unknown;
  let completed = false;
  let streamError: AtomicToolStreamFailed | undefined;
  let streamPanic: Panic | undefined;

  while (!completed && streamError === undefined && streamPanic === undefined) {
    const attemptedNext = await captureAgentPromise(() => iterator.next());
    if (attemptedNext.isErr()) {
      if (isAgentPanic(attemptedNext.error)) streamPanic = attemptedNext.error;
      else {
        streamError = new AtomicToolStreamFailed({
          cause: capturedToolError(attemptedNext.error, "Tool result stream failed"),
          message: `Tool result stream failed: ${errorMessage(attemptedNext.error)}`,
        });
      }
      break;
    }
    const next = attemptedNext.value;
    if (next.done) {
      completed = true;
      last = next.value === undefined ? last : next.value;
      break;
    }
    last = next.value;
    const attemptedUpdate = captureAgentOperation(() => onUpdate(next.value));
    if (attemptedUpdate.isErr()) {
      if (isAgentPanic(attemptedUpdate.error)) streamPanic = attemptedUpdate.error;
      else {
        streamError = new AtomicToolStreamFailed({
          cause: capturedToolError(attemptedUpdate.error, "Tool result update failed"),
          message: `Tool result update failed: ${errorMessage(attemptedUpdate.error)}`,
        });
      }
    }
  }

  let cleanupError: AtomicToolStreamCleanupFailed | undefined;
  if (!completed && iterator.return) {
    const attemptedReturn = await captureAgentPromise(() => iterator.return!());
    if (attemptedReturn.isErr()) {
      if (isAgentPanic(attemptedReturn.error)) {
        if (streamPanic === undefined) rethrowAgentPanic(attemptedReturn.error);
      } else {
        cleanupError = new AtomicToolStreamCleanupFailed({
          cause: capturedToolError(attemptedReturn.error, "Tool result stream cleanup failed"),
          message: `Tool result stream cleanup failed: ${errorMessage(attemptedReturn.error)}`,
        });
      }
    }
  }

  if (streamPanic) rethrowAgentPanic(streamPanic);
  if (streamError && cleanupError) {
    return Result.err(
      new OperationAndCleanupFailed({
        message: `${streamError.message}; ${cleanupError.message}`,
      }),
    );
  }
  if (cleanupError) return Result.err(cleanupError);
  if (streamError) return Result.err(streamError);
  return Result.ok(last);
}

async function validateInput(
  options: ExecuteAtomicToolCallOptions,
  tool: ToolSet[string],
): Promise<ResultType<unknown, InvalidToolInputError>> {
  if (options.inputValidation.type === "prevalidated") return Result.ok(options.call.input);
  const schema = asSchema(tool.inputSchema);
  if (!schema.validate) return Result.ok(options.call.input);

  const attemptedValidation = await captureAgentPromise(
    async () => await schema.validate!(options.call.input),
  );
  if (attemptedValidation.isErr()) {
    rethrowAgentPanic(attemptedValidation.error);
    return Result.err(
      new InvalidToolInputError({
        toolName: options.call.toolName,
        toolInput: stringifyToolInput(options.call.input),
        cause: attemptedValidation.error,
      }),
    );
  }
  const validation = attemptedValidation.value;
  if (!validation.success) {
    return Result.err(
      new InvalidToolInputError({
        toolName: options.call.toolName,
        toolInput: stringifyToolInput(options.call.input),
        cause: validation.error,
      }),
    );
  }
  return Result.ok(validation.value);
}

export async function normalizeToolResultOutput(
  output: ToolResultOutput,
  context: Parameters<NormalizeToolResultOutputFn>[1],
  normalize?: NormalizeToolResultOutputFn,
): Promise<ToolResultOutput> {
  if (!normalize) return output;

  const attempted = await captureAgentPromise(async () => await normalize(output, context));
  if (attempted.isErr()) {
    rethrowAgentPanic(attempted.error);
    logger.warn("tool result normalization failed", {
      toolCallId: context.toolCallId,
      toolName: context.toolName,
      error: errorMessage(attempted.error),
    });
    return { type: "error-text", value: UNSERIALIZABLE_TOOL_RESULT };
  }
  return attempted.value;
}

async function settleAtomicToolCallImpl(
  options: ExecuteAtomicToolCallOptions,
): Promise<AtomicToolExecutionOutcome> {
  const { call } = options;
  const tool = options.tools[call.toolName];
  const assertNotAborted =
    options.assertNotAborted ?? (() => options.abortSignal?.throwIfAborted());

  options.pendingToolCalls.add(call.toolCallId);
  options.onEvent?.({
    type: "tool_execution_start",
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    args: call.input,
  });
  assertNotAborted();

  const attempted = await captureAgentPromise(async () => {
    let result: unknown;
    let isError = false;
    let toolOutput: ToolResultOutput;
    let outcome: AtomicToolExecutionOutcomeKind = "success";

    if (options.executionRejection) {
      isError = true;
      outcome = "error";
      result = options.executionRejection;
      toolOutput = { type: "error-text", value: options.executionRejection };
    } else if (options.inputValidation.type === "invalid") {
      isError = true;
      outcome = "invalid-input";
      const message = invalidInputMessage(options.inputValidation.error);
      result = message;
      toolOutput = { type: "error-text", value: message };
    } else if (!tool) {
      const message = `Tool not found: ${call.toolName}`;
      isError = true;
      outcome = "error";
      result = message;
      toolOutput = { type: "error-text", value: message };
    } else {
      assertNotAborted();
      const validatedInput = await validateInput(options, tool);
      if (validatedInput.isErr()) {
        isError = true;
        outcome = "invalid-input";
        result = validatedInput.error.message;
        toolOutput = { type: "error-text", value: validatedInput.error.message };
      } else {
        const input = validatedInput.value;
        assertNotAborted();

        if (!tool.execute) {
          const message = `Tool has no execute(): ${call.toolName}`;
          isError = true;
          outcome = "error";
          result = message;
          toolOutput = { type: "error-text", value: message };
        } else {
          const raw = tool.execute(input, {
            toolCallId: call.toolCallId,
            messages: options.messages,
            abortSignal: options.abortSignal,
            context: options.context,
          });

          let rawResult: unknown;
          let streamFailure: AtomicToolStreamError | undefined;
          if (isAsyncIterable(raw)) {
            const streamed = await consumeAtomicToolResultStream(raw, (partialResult) => {
              assertNotAborted();
              options.onEvent?.({
                type: "tool_execution_update",
                toolCallId: call.toolCallId,
                toolName: call.toolName,
                args: call.input,
                partialResult,
              });
              assertNotAborted();
            });
            streamed.match({
              err: (error) => {
                streamFailure = error;
              },
              ok: (value) => {
                rawResult = value;
              },
            });
          } else {
            rawResult = await raw;
          }
          assertNotAborted();

          if (streamFailure) {
            isError = true;
            outcome = "error";
            result = streamFailure.message;
            toolOutput = { type: "error-text", value: streamFailure.message };
          } else {
            result = rawResult;
            toolOutput = tool.toModelOutput
              ? await tool.toModelOutput({
                  toolCallId: call.toolCallId,
                  input,
                  output: result,
                })
              : { type: "json", value: toJsonToolOutputValue(result) };
            assertNotAborted();
          }
        }
      }
    }

    assertNotAborted();
    if (
      outcome === "success" &&
      (toolOutput.type === "error-text" || toolOutput.type === "error-json")
    ) {
      isError = true;
      outcome = "error";
    }

    return {
      result,
      isError,
      toolOutput,
      outcome,
    };
  });
  if (attempted.isErr()) {
    rethrowAgentPanic(attempted.error);
    assertNotAborted();
    const message = errorMessage(attempted.error);
    const outcome =
      isInvalidToolInputError(attempted.error) || message.includes("AI_InvalidToolInputError")
        ? "invalid-input"
        : "error";
    return {
      result: message,
      isError: true,
      toolOutput: { type: "error-text", value: message },
      outcome,
    };
  }
  return attempted.value;
}

function cleanupFailedAtomicToolCall(
  options: ExecuteAtomicToolCallOptions,
  error: unknown,
): ResultType<void, AtomicToolTerminalCleanupFailed> {
  if (!options.pendingToolCalls.delete(options.call.toolCallId)) return Result.ok(undefined);

  const message = errorMessage(error);
  const attempted = captureAgentOperation(() => {
    options.onEvent?.({
      type: "tool_execution_end",
      toolCallId: options.call.toolCallId,
      toolName: options.call.toolName,
      args: options.call.input,
      result: message,
      isError: true,
      output: { type: "error-text", value: message },
      outcome: "error",
    });
  });
  if (attempted.isErr()) {
    return Result.err(
      new AtomicToolTerminalCleanupFailed({
        cause: attempted.error,
        message: `Atomic tool terminal event failed: ${errorMessage(attempted.error)}`,
      }),
    );
  }
  return Result.ok(undefined);
}

type AtomicToolFailureAfterCleanup =
  | { readonly type: "panic"; readonly panic: Panic }
  | { readonly type: "error"; readonly error: OpaqueAgentValue };

function resolveAtomicToolFailureAfterCleanup(
  options: ExecuteAtomicToolCallOptions,
  operationError: OpaqueAgentValue,
): AtomicToolFailureAfterCleanup {
  const cleanup = cleanupFailedAtomicToolCall(options, operationError);
  if (isAgentPanic(operationError)) return { type: "panic", panic: operationError };
  return cleanup.match({
    ok: () => ({ type: "error", error: operationError }),
    err: (error): AtomicToolFailureAfterCleanup =>
      isAgentPanic(error.cause)
        ? { type: "panic", panic: error.cause }
        : {
            type: "error",
            error: new AtomicToolOperationAndCleanupError(operationError, error),
          },
  });
}

/** Execute through raw output conversion, leaving normalization and the terminal event deferred. */
export async function settleAtomicToolCallResult(
  options: ExecuteAtomicToolCallOptions,
): Promise<ResultType<AtomicToolExecutionOutcome, AtomicToolExecutionFailed>> {
  const attempted = await captureAgentPromise(() => settleAtomicToolCallImpl(options));
  if (attempted.isErr()) {
    const failure = resolveAtomicToolFailureAfterCleanup(options, attempted.error);
    if (failure.type === "panic") rethrowAgentPanic(failure.panic);
    return Result.err(
      new AtomicToolExecutionFailed({
        cause: failure.error,
        message: errorMessage(failure.error),
      }),
    );
  }
  return Result.ok(attempted.value);
}

function signalAtomicToolExecutionHost(error: AtomicToolExecutionFailed): never {
  throw error.cause;
}

/** Compatibility adapter for callers bound to the AI SDK's rejecting tool contract. */
export async function settleAtomicToolCall(
  options: ExecuteAtomicToolCallOptions,
): Promise<AtomicToolExecutionOutcome> {
  const result = await settleAtomicToolCallResult(options);
  if (result.isErr()) return signalAtomicToolExecutionHost(result.error);
  return result.value;
}

export function finalizeSettledAtomicToolCall(
  options: ExecuteAtomicToolCallOptions,
  settled: AtomicToolExecutionOutcome,
  toolOutput: ToolResultOutput,
): AtomicToolExecutionOutcome {
  options.pendingToolCalls.delete(options.call.toolCallId);
  options.onEvent?.({
    type: "tool_execution_end",
    toolCallId: options.call.toolCallId,
    toolName: options.call.toolName,
    args: options.call.input,
    result: settled.result,
    isError: settled.isError,
    output: toolOutput,
    outcome: settled.outcome,
  });

  return { ...settled, toolOutput };
}

function toolStopDeadline(signal: AbortSignal) {
  const expired = Promise.withResolvers<"expired">();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const start = () => {
    timer = setTimeout(() => expired.resolve("expired"), TOOL_STOP_GRACE_MS);
  };
  if (signal.aborted) start();
  else signal.addEventListener("abort", start, { once: true });
  return {
    expired: expired.promise,
    clear: () => {
      signal.removeEventListener("abort", start);
      clearTimeout(timer);
    },
  };
}

/** Gives up on a tool that does not stop, so that it cannot hold its run for ever. */
export async function executeAtomicToolCallResult(
  options: ExecuteAtomicToolCallOptions,
): Promise<ResultType<AtomicToolExecutionOutcome, AtomicToolExecutionFailed>> {
  const { abortSignal, call } = options;
  if (!abortSignal) return executeToCompletion(options);

  let isAbandoned = false;
  const execution = executeToCompletion({
    ...options,
    onEvent: (event) => {
      if (!isAbandoned) options.onEvent?.(event);
    },
    assertNotAborted: () => {
      // The run can have another signal by now.
      if (isAbandoned) abortSignal.throwIfAborted();
      (options.assertNotAborted ?? (() => abortSignal.throwIfAborted()))();
    },
  });
  const deadline = toolStopDeadline(abortSignal);
  const first = await Promise.race([execution, deadline.expired]).finally(deadline.clear);
  if (first !== "expired") return first;

  isAbandoned = true;
  const context = { toolCallId: call.toolCallId, toolName: call.toolName };
  logger.warn("tool did not stop; its run goes on without it", {
    ...context,
    graceMs: TOOL_STOP_GRACE_MS,
  });
  void execution.then(() => logger.info("abandoned tool has ended", context));
  const abandoned: AtomicToolExecutionOutcome = {
    result: UNSTOPPED_TOOL_CALL_ERROR,
    isError: true,
    toolOutput: { type: "error-text", value: UNSTOPPED_TOOL_CALL_ERROR },
    outcome: "error",
  };
  return Result.ok(finalizeSettledAtomicToolCall(options, abandoned, abandoned.toolOutput));
}

async function executeToCompletion(
  options: ExecuteAtomicToolCallOptions,
): Promise<ResultType<AtomicToolExecutionOutcome, AtomicToolExecutionFailed>> {
  const attempted = await captureAgentPromise(async () => {
    const settled = await settleAtomicToolCallResult(options);
    if (settled.isErr()) return settled;
    const toolOutput = await normalizeToolResultOutput(
      settled.value.toolOutput,
      {
        toolCallId: options.call.toolCallId,
        toolName: options.call.toolName,
        ...(options.bypassGenericOutputNormalizer === undefined
          ? {}
          : { bypassGenericOutputNormalizer: options.bypassGenericOutputNormalizer }),
        ...(options.aggregateOutputBudgetExempt === undefined
          ? {}
          : { aggregateOutputBudgetExempt: options.aggregateOutputBudgetExempt }),
      },
      options.normalizeToolResultOutput,
    );
    (options.assertNotAborted ?? (() => options.abortSignal?.throwIfAborted()))();
    return Result.ok(finalizeSettledAtomicToolCall(options, settled.value, toolOutput));
  });
  if (attempted.isErr()) {
    const failure = resolveAtomicToolFailureAfterCleanup(options, attempted.error);
    if (failure.type === "panic") rethrowAgentPanic(failure.panic);
    return Result.err(
      new AtomicToolExecutionFailed({
        cause: failure.error,
        message: errorMessage(failure.error),
      }),
    );
  }
  return attempted.value;
}

export async function executeAtomicToolCall(
  options: ExecuteAtomicToolCallOptions,
): Promise<AtomicToolExecutionOutcome> {
  const result = await executeAtomicToolCallResult(options);
  if (result.isErr()) return signalAtomicToolExecutionHost(result.error);
  return result.value;
}
