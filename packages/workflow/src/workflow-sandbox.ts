import { captureError } from "@stanley2058/lilac-utils/error-capture";
import path from "node:path";

import { z } from "zod";
import { Panic, Result, TaggedError, type Result as ResultType } from "better-result";
import { opaqueErrorMessage } from "@stanley2058/lilac-utils";

import { preserveToolPanic } from "@stanley2058/lilac-utils/tool-result-adapters";
import {
  boundWorkflowText,
  jsonValueSchema,
  type JsonObject,
  type JsonValue,
} from "./workflow-domain";
import type { WorkflowCallSite } from "./workflow-source-compiler";

// One line. A workflow value may have 16 MiB, and the rest is for the message around it.
const MAX_PROTOCOL_BYTES = 16 * 1024 * 1024 + 64 * 1024;
// Fits 64 nested levels, the most that a definition may allow. Each adds a call-site ID and its indexes.
const MAX_OPERATION_PATH_CHARS = 8_192;
// All that read a stored value are recursive, and some of them overflow the stack at about 8,000 levels.
const MAX_VALUE_DEPTH = 1_000;
const MAX_STDERR_BYTES = 16 * 1024;
const TERMINATION_GRACE_MS = 100;
const KILL_EXIT_TIMEOUT_MS = 3_000;

const sandboxCallSchema = z.strictObject({
  type: z.literal("call"),
  id: z.number().int().positive(),
  kind: z.enum(["agent", "parallel", "pipeline", "phase", "waitForReply", "sleep"]),
  callSiteId: z.string().min(1).max(200),
  occurrence: z.number().int().nonnegative(),
  path: z.string().min(1).max(MAX_OPERATION_PATH_CHARS),
  parentPath: z.string().min(1).max(MAX_OPERATION_PATH_CHARS).nullable(),
  phase: z.string().min(1).max(200).nullable(),
  depth: z.number().int().nonnegative(),
  input: jsonValueSchema,
});
export type WorkflowSandboxCall = z.infer<typeof sandboxCallSchema>;

const sandboxOutputSchema = z.discriminatedUnion("type", [
  sandboxCallSchema,
  z.strictObject({ type: z.literal("result"), result: jsonValueSchema }),
  z.strictObject({ type: z.literal("error"), error: z.string().max(16_384) }),
]);

export class WorkflowSandboxOutputInvalid extends TaggedError("WorkflowSandboxOutputInvalid")<{
  readonly message: string;
}> {}

export class WorkflowSandboxCancelled extends TaggedError("WorkflowSandboxCancelled")<{
  readonly message: string;
}> {}

export class WorkflowSandboxExecutionFailed extends TaggedError("WorkflowSandboxExecutionFailed")<{
  readonly message: string;
}> {}

export class WorkflowSandboxTerminationFailed extends TaggedError(
  "WorkflowSandboxTerminationFailed",
)<{
  readonly message: string;
}> {}

export type WorkflowSandboxError =
  | WorkflowSandboxCancelled
  | WorkflowSandboxExecutionFailed
  | WorkflowSandboxTerminationFailed;

export async function decodeWorkflowSandboxOutputLine(
  line: string,
): Promise<ResultType<z.output<typeof sandboxOutputSchema>, WorkflowSandboxOutputInvalid>> {
  const parsed = await settleSandboxExternal(() => JSON.parse(line));
  return parsed
    .mapError(
      () =>
        new WorkflowSandboxOutputInvalid({
          message: "Workflow sandbox emitted malformed JSON",
        }),
    )
    .andThen((value) => {
      const decoded = nestsTooDeeply(value) ? null : sandboxOutputSchema.safeParse(value);
      if (!decoded?.success) {
        return Result.err(
          new WorkflowSandboxOutputInvalid({
            message: "Workflow sandbox emitted an invalid protocol message",
          }),
        );
      }
      return Result.ok(decoded.data);
    });
}

function nestsTooDeeply(value: JsonValue): boolean {
  let level = [value];
  for (let depth = 0; depth <= MAX_VALUE_DEPTH; depth++) {
    level = level.flatMap((item) =>
      item !== null && typeof item === "object" ? Object.values(item) : [],
    );
    if (level.length === 0) return false;
  }
  return true;
}

function boundedJsonLine(value: JsonObject): ResultType<string, WorkflowSandboxExecutionFailed> {
  const line = `${JSON.stringify(value)}\n`;
  if (Buffer.byteLength(line, "utf8") > MAX_PROTOCOL_BYTES) {
    return Result.err(
      new WorkflowSandboxExecutionFailed({
        message: "Workflow sandbox protocol message exceeds limit",
      }),
    );
  }
  return Result.ok(line);
}

type WorkflowSandboxLauncher = {
  stdin: { write(value: string): unknown; end(): unknown };
  stdout: AsyncIterable<Uint8Array>;
  stderr: AsyncIterable<Uint8Array>;
  exited: Promise<number>;
  kill(signal: "SIGTERM" | "SIGKILL"): unknown;
};

export type WorkflowSandboxRuntimeProbes = {
  spawn(command: readonly string[]): WorkflowSandboxLauncher;
  sleep(ms: number): Promise<void>;
};

const defaultRuntimeProbes: WorkflowSandboxRuntimeProbes = {
  spawn: (command) =>
    Bun.spawn([...command], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    }),
  sleep: Bun.sleep,
};

export type WorkflowSandboxRun = {
  result: Promise<ResultType<JsonValue, WorkflowSandboxError>>;
  cancel(): Promise<ResultType<void, WorkflowSandboxTerminationFailed>>;
};

type LauncherExit = { type: "exit"; exitCode: number } | { type: "error"; error: unknown };

function errorFrom(value: unknown): Error {
  return value instanceof Error
    ? value
    : new Error(opaqueErrorMessage(value, "Opaque workflow sandbox failure"));
}

async function settleSandboxExternal<T>(
  effect: () => T | Promise<T>,
): Promise<ResultType<T, WorkflowSandboxExecutionFailed>> {
  const [settled] = await Promise.allSettled([Promise.resolve().then(effect)]);
  if (settled.status === "rejected") {
    if (Panic.is(settled.reason)) preserveToolPanic(settled.reason);
    return Result.err(
      new WorkflowSandboxExecutionFailed({ message: errorFrom(settled.reason).message }),
    );
  }
  return Result.ok(settled.value);
}

export function startWorkflowSandbox(input: {
  source: string;
  callSites: readonly WorkflowCallSite[];
  args: JsonObject;
  signal?: AbortSignal;
  onCall(call: WorkflowSandboxCall): Promise<ResultType<JsonValue, Error>>;
  runtimeProbes?: WorkflowSandboxRuntimeProbes;
}): WorkflowSandboxRun {
  if (input.signal?.aborted) {
    const result: Promise<ResultType<JsonValue, WorkflowSandboxError>> = Promise.resolve(
      Result.err(new WorkflowSandboxCancelled({ message: "Workflow sandbox cancelled" })),
    );
    const cancelPromise: Promise<ResultType<void, WorkflowSandboxTerminationFailed>> =
      Promise.resolve(Result.ok(undefined));
    return { result, cancel: () => cancelPromise };
  }
  const allowedCallSites = new Map(input.callSites.map((entry) => [entry.callSiteId, entry.kind]));
  const runtime = input.runtimeProbes ?? defaultRuntimeProbes;
  const helperPath = path.join(import.meta.dir, "workflow-sandbox-child.js");
  const command = [process.execPath, "--smol", helperPath] as const;
  const subprocess = runtime.spawn(command);

  let processExited = false;
  const launcherExited = Promise.allSettled([subprocess.exited]).then(([settled]): LauncherExit => {
    processExited = true;
    return settled.status === "fulfilled"
      ? { type: "exit", exitCode: settled.value }
      : { type: "error", error: errorFrom(settled.reason) };
  });

  let terminationError: Error | null = null;
  let terminationPromise: Promise<ResultType<void, WorkflowSandboxTerminationFailed>> | null = null;
  const termination = Promise.withResolvers<{ type: "termination"; error: Error }>();
  let firstHostDefect: Error | undefined;
  let hostPanic: Panic | undefined;
  const hostCallsInFlight = new Set<Promise<void>>();

  const exitsWithin = (ms: number): Promise<boolean> =>
    Promise.race([launcherExited.then(() => true), runtime.sleep(ms).then(() => false)]);

  const performTermination = async (): Promise<
    ResultType<void, WorkflowSandboxTerminationFailed>
  > => {
    // The child can have closed its end of the pipe, which makes this fail with EPIPE.
    void settleSandboxExternal(() => subprocess.stdin.end());
    subprocess.kill("SIGTERM");
    if (await exitsWithin(TERMINATION_GRACE_MS)) return Result.ok(undefined);
    subprocess.kill("SIGKILL");
    if (await exitsWithin(KILL_EXIT_TIMEOUT_MS)) return Result.ok(undefined);
    return Result.err(
      new WorkflowSandboxTerminationFailed({
        message: `Workflow sandbox process did not exit within ${KILL_EXIT_TIMEOUT_MS}ms after SIGKILL`,
      }),
    );
  };

  const terminate = (cause: Error): Promise<ResultType<void, WorkflowSandboxTerminationFailed>> => {
    if (terminationPromise) return terminationPromise;
    if (processExited) return Promise.resolve(Result.ok(undefined));
    terminationError = cause;
    terminationPromise = performTermination();
    void terminationPromise.then((terminated) =>
      termination.resolve({
        type: "termination",
        error: terminated.match({ ok: () => cause, err: (error) => error }),
      }),
    );
    return terminationPromise;
  };
  const cancellationError = new Error("Workflow sandbox cancelled");
  const terminationFailure = (error: Error): WorkflowSandboxError => {
    const { message } = error;
    if (error instanceof WorkflowSandboxTerminationFailed) return error;
    if (error === cancellationError) return new WorkflowSandboxCancelled({ message });
    return new WorkflowSandboxExecutionFailed({ message });
  };
  const cancel = () => terminate(cancellationError);
  const abort = (): void => void cancel();
  input.signal?.addEventListener("abort", abort, { once: true });

  const respondToHostCall = async (
    message: WorkflowSandboxCall,
  ): Promise<ResultType<void, WorkflowSandboxExecutionFailed>> => {
    let response!: ResultType<JsonValue, Error>;
    {
      const attempt = await Result.tryPromise({
        try: async () => {
          response = await input.onCall(message);
        },
        catch: captureError,
      });

      if (attempt.isErr()) {
        const cause = attempt.error.cause;
        preserveToolPanic(cause);
        response = Result.err(cause);
      }
    }
    const payload = response.match<JsonObject>({
      ok: (value) => ({ type: "resolve", id: message.id, value }),
      err: (error) => ({ type: "reject", id: message.id, error: boundWorkflowText(error.message) }),
    });
    return Result.gen(async function* () {
      const encoded = yield* boundedJsonLine(payload);
      yield* Result.await(settleSandboxExternal(() => subprocess.stdin.write(encoded)));
      return Result.ok(undefined);
    });
  };

  const observeHostCall = async (message: WorkflowSandboxCall): Promise<void> => {
    const responded = await Result.tryPromise({
      try: () => respondToHostCall(message),
      catch: captureError,
    });
    const failure = responded
      .mapError(({ cause }) => cause)
      .andThen((response) => response)
      .match({ ok: () => null, err: (error) => error });
    if (!failure) return;
    firstHostDefect ??= failure;
    if (Panic.is(failure)) hostPanic ??= failure;
    await terminate(failure);
  };

  const executionResult = (async (): Promise<ResultType<JsonValue, WorkflowSandboxError>> => {
    const stderrPromise = (async (): Promise<
      ResultType<string, WorkflowSandboxExecutionFailed>
    > => {
      const decoder = new TextDecoder();
      let text = "";
      let bytes = 0;
      for await (const chunk of subprocess.stderr) {
        bytes += chunk.byteLength;
        if (bytes > MAX_STDERR_BYTES) {
          const error = new Error("Workflow sandbox stderr exceeded limit");
          await terminate(error);
          return Result.err(new WorkflowSandboxExecutionFailed({ message: error.message }));
        }
        text += decoder.decode(chunk, { stream: true });
      }
      return Result.ok(text + decoder.decode());
    })();

    const startLine = boundedJsonLine({
      type: "start",
      source: input.source,
      callSites: [...input.callSites],
      args: input.args,
    });
    const startOutcome = startLine.match<
      | { readonly kind: "ok"; readonly line: string }
      | { readonly kind: "error"; readonly error: WorkflowSandboxExecutionFailed }
    >({
      ok: (line) => ({ kind: "ok", line }),
      err: (error) => ({ kind: "error", error }),
    });
    if (startOutcome.kind === "error") return Result.err(startOutcome.error);
    subprocess.stdin.write(startOutcome.line);

    const decoder = new TextDecoder();
    let buffered = "";
    let resolvedResult: JsonValue | undefined;
    let receivedResult = false;
    let sandboxError: string | null = null;

    for await (const chunk of subprocess.stdout) {
      buffered += decoder.decode(chunk, { stream: true });

      while (true) {
        const newline = buffered.indexOf("\n");
        const line = newline < 0 ? buffered : buffered.slice(0, newline);
        if (Buffer.byteLength(line, "utf8") > MAX_PROTOCOL_BYTES) {
          const failure = new WorkflowSandboxExecutionFailed({
            message: "Workflow sandbox stdout exceeded limit",
          });
          await terminate(failure);
          return Result.err(failure);
        }
        if (newline < 0) break;
        buffered = buffered.slice(newline + 1);
        if (!line) continue;
        const decoded = await decodeWorkflowSandboxOutputLine(line);
        const decodedOutcome = decoded.match<
          | { readonly kind: "ok"; readonly message: z.output<typeof sandboxOutputSchema> }
          | { readonly kind: "error"; readonly error: WorkflowSandboxOutputInvalid }
        >({
          ok: (message) => ({ kind: "ok", message }),
          err: (error) => ({ kind: "error", error }),
        });
        if (decodedOutcome.kind === "error") {
          await terminate(decodedOutcome.error);
          return Result.err(
            new WorkflowSandboxExecutionFailed({ message: decodedOutcome.error.message }),
          );
        }
        const message = decodedOutcome.message;
        if (message.type === "call") {
          if (allowedCallSites.get(message.callSiteId) !== message.kind) {
            const failure = new WorkflowSandboxExecutionFailed({
              message: `Workflow sandbox emitted unapproved call site ${message.kind}:${message.callSiteId}`,
            });
            await terminate(failure);
            return Result.err(failure);
          }
          const hostCall = observeHostCall(message);
          hostCallsInFlight.add(hostCall);
          void Promise.allSettled([hostCall]).then(() => hostCallsInFlight.delete(hostCall));
        } else if (message.type === "result") {
          receivedResult = true;
          resolvedResult = message.result;
          await settleSandboxExternal(() => subprocess.stdin.end());
        } else {
          sandboxError = message.error;
          await settleSandboxExternal(() => subprocess.stdin.end());
        }
      }
    }

    buffered += decoder.decode();
    if (buffered.length > 0) {
      return Result.err(
        new WorkflowSandboxExecutionFailed({
          message: "Workflow sandbox emitted an incomplete protocol message",
        }),
      );
    }
    const exit = await launcherExited;
    const stderrResult = await stderrPromise;
    const stderrOutcome = stderrResult.match<
      | { readonly kind: "ok"; readonly stderr: string }
      | { readonly kind: "error"; readonly error: WorkflowSandboxExecutionFailed }
    >({
      ok: (stderr) => ({ kind: "ok", stderr: stderr.trim() }),
      err: (error) => ({ kind: "error", error }),
    });
    if (stderrOutcome.kind === "error") return Result.err(stderrOutcome.error);
    const stderr = stderrOutcome.stderr;
    if (terminationError) return Result.err(terminationFailure(terminationError));
    if (exit.type === "error") {
      return Result.err(
        new WorkflowSandboxExecutionFailed({
          message: `Workflow sandbox process failed: ${errorFrom(exit.error).message}`,
        }),
      );
    }
    if (sandboxError) {
      return Result.err(new WorkflowSandboxExecutionFailed({ message: sandboxError }));
    }
    if (receivedResult && exit.exitCode === 0) return Result.ok(resolvedResult ?? null);
    return Result.err(
      new WorkflowSandboxExecutionFailed({
        message: `Workflow sandbox exited with code ${exit.exitCode}${stderr ? `: ${stderr}` : ""}`,
      }),
    );
  })();

  const result = (async (): Promise<ResultType<JsonValue, WorkflowSandboxError>> => {
    const outcome = await Result.tryPromise({
      try: () =>
        Promise.race([
          executionResult.then((execution) => ({ type: "execution" as const, execution })),
          termination.promise,
        ]).finally(() => input.signal?.removeEventListener("abort", abort)),
      catch: captureError,
    });
    if (outcome.isErr()) {
      const { cause } = outcome.error;
      preserveToolPanic(cause);
      return Result.err(new WorkflowSandboxExecutionFailed({ message: cause.message }));
    }
    while (hostCallsInFlight.size > 0) await Promise.allSettled(hostCallsInFlight);
    if (hostPanic) preserveToolPanic(hostPanic);
    if (firstHostDefect) {
      return Result.err(new WorkflowSandboxExecutionFailed({ message: firstHostDefect.message }));
    }
    if (outcome.value.type === "execution") return outcome.value.execution;
    return Result.err(terminationFailure(outcome.value.error));
  })();

  return { result, cancel };
}
