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

export class WorkflowSandboxFailed extends TaggedError("WorkflowSandboxFailed")<{
  readonly message: string;
}> {}

export async function decodeWorkflowSandboxOutputLine(
  line: string,
): Promise<ResultType<z.output<typeof sandboxOutputSchema>, WorkflowSandboxFailed>> {
  const parsed = await settleSandboxExternal(() => JSON.parse(line));
  return parsed
    .mapError(
      () =>
        new WorkflowSandboxFailed({
          message: "Workflow sandbox emitted malformed JSON",
        }),
    )
    .andThen((value) => {
      const decoded = nestsTooDeeply(value) ? null : sandboxOutputSchema.safeParse(value);
      if (!decoded?.success) {
        return Result.err(
          new WorkflowSandboxFailed({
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

function boundedJsonLine(value: JsonObject): ResultType<string, WorkflowSandboxFailed> {
  const line = `${JSON.stringify(value)}\n`;
  if (Buffer.byteLength(line, "utf8") > MAX_PROTOCOL_BYTES) {
    return Result.err(
      new WorkflowSandboxFailed({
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
  result: Promise<ResultType<JsonValue, WorkflowSandboxFailed>>;
  cancel(): Promise<ResultType<void, WorkflowSandboxFailed>>;
};

type LauncherExit = { type: "exit"; exitCode: number } | { type: "error"; error: unknown };

function errorFrom(value: unknown): Error {
  return value instanceof Error
    ? value
    : new Error(opaqueErrorMessage(value, "Opaque workflow sandbox failure"));
}

function sandboxFailure({ message }: Error): WorkflowSandboxFailed {
  return new WorkflowSandboxFailed({ message });
}

async function settleSandboxExternal<T>(
  effect: () => T | Promise<T>,
): Promise<ResultType<T, WorkflowSandboxFailed>> {
  const [settled] = await Promise.allSettled([Promise.resolve().then(effect)]);
  if (settled.status === "rejected") {
    if (Panic.is(settled.reason)) preserveToolPanic(settled.reason);
    return Result.err(sandboxFailure(errorFrom(settled.reason)));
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
    const result: Promise<ResultType<JsonValue, WorkflowSandboxFailed>> = Promise.resolve(
      Result.err(new WorkflowSandboxFailed({ message: "Workflow sandbox cancelled" })),
    );
    const cancelPromise: Promise<ResultType<void, WorkflowSandboxFailed>> = Promise.resolve(
      Result.ok(undefined),
    );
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

  let terminationPromise: Promise<ResultType<void, WorkflowSandboxFailed>> | null = null;
  const termination = Promise.withResolvers<{ type: "termination"; error: Error }>();
  let firstHostDefect: Error | undefined;
  let hostPanic: Panic | undefined;
  const hostCallsInFlight = new Set<Promise<void>>();

  const performTermination = async (): Promise<ResultType<void, WorkflowSandboxFailed>> => {
    const failures: Error[] = [];
    const signalAndWait = async (name: "SIGTERM" | "SIGKILL", ms: number) => {
      const sent = Result.try({ try: () => subprocess.kill(name), catch: captureError });
      if (sent.isErr()) failures.push(sent.error.cause);
      const exited = await Result.tryPromise({
        try: () =>
          Promise.race([launcherExited.then(() => true), runtime.sleep(ms).then(() => false)]),
        catch: captureError,
      });
      if (exited.isErr()) failures.push(exited.error.cause);
      return processExited || exited.unwrapOr(false);
    };

    // A child that stopped reading can leave a pending flush or close its pipe with EPIPE.
    const closed = Result.tryPromise({
      try: async () => subprocess.stdin.end(),
      catch: captureError,
    });
    if (
      !(await signalAndWait("SIGTERM", TERMINATION_GRACE_MS)) &&
      !(await signalAndWait("SIGKILL", KILL_EXIT_TIMEOUT_MS))
    ) {
      failures.push(
        new WorkflowSandboxFailed({
          message: `Workflow sandbox process did not exit within ${KILL_EXIT_TIMEOUT_MS}ms after SIGKILL`,
        }),
      );
    }
    const stdin = await Promise.race([closed, null]);
    if (stdin?.isErr()) preserveToolPanic(stdin.error.cause);
    for (const failure of failures) preserveToolPanic(failure);
    if (!failures.length) return Result.ok(undefined);
    return Result.err(
      new WorkflowSandboxFailed({ message: failures.map((error) => error.message).join("; ") }),
    );
  };

  const terminate = (cause: Error): Promise<ResultType<void, WorkflowSandboxFailed>> => {
    if (terminationPromise) return terminationPromise;
    if (processExited) return Promise.resolve(Result.ok(undefined));
    terminationPromise = performTermination();
    void Promise.allSettled([terminationPromise]).then(([settled]) => {
      const error =
        settled.status === "rejected"
          ? errorFrom(settled.reason)
          : settled.value.match({ ok: () => cause, err: (failure) => failure });
      termination.resolve({ type: "termination", error });
    });
    return terminationPromise;
  };
  const cancel = () =>
    terminate(new WorkflowSandboxFailed({ message: "Workflow sandbox cancelled" }));
  const abort = (): void => void cancel();
  input.signal?.addEventListener("abort", abort, { once: true });

  const respondToHostCall = async (
    message: WorkflowSandboxCall,
  ): Promise<ResultType<void, WorkflowSandboxFailed>> => {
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
    const captured = responded.mapError(({ cause }) => cause).andThen((response) => response);
    if (captured.isErr()) {
      firstHostDefect ??= captured.error;
      if (Panic.is(captured.error)) hostPanic ??= captured.error;
      await terminate(captured.error);
    }
  };

  const executionResult = (async (): Promise<ResultType<JsonValue, WorkflowSandboxFailed>> => {
    const stderrPromise = (async (): Promise<ResultType<string, WorkflowSandboxFailed>> => {
      const decoder = new TextDecoder();
      let text = "";
      let bytes = 0;
      for await (const chunk of subprocess.stderr) {
        bytes += chunk.byteLength;
        if (bytes > MAX_STDERR_BYTES) {
          const error = new WorkflowSandboxFailed({
            message: "Workflow sandbox stderr exceeded limit",
          });
          await terminate(error);
          return Result.err(error);
        }
        text += decoder.decode(chunk, { stream: true });
      }
      return Result.ok(text + decoder.decode());
    })();
    // A return before the end of stdout leaves nobody who waits for stderr.
    void Promise.allSettled([stderrPromise]);

    const startLine = boundedJsonLine({
      type: "start",
      source: input.source,
      callSites: [...input.callSites],
      args: input.args,
    });
    if (startLine.isErr()) return Result.err(startLine.error);
    subprocess.stdin.write(startLine.value);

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
          const failure = new WorkflowSandboxFailed({
            message: "Workflow sandbox stdout exceeded limit",
          });
          await terminate(failure);
          return Result.err(failure);
        }
        if (newline < 0) break;
        buffered = buffered.slice(newline + 1);
        if (!line) continue;
        const decoded = await decodeWorkflowSandboxOutputLine(line);
        if (decoded.isErr()) {
          await terminate(decoded.error);
          return Result.err(decoded.error);
        }
        const message = decoded.value;
        if (message.type === "call") {
          if (allowedCallSites.get(message.callSiteId) !== message.kind) {
            const failure = new WorkflowSandboxFailed({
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
        new WorkflowSandboxFailed({
          message: "Workflow sandbox emitted an incomplete protocol message",
        }),
      );
    }
    const exit = await launcherExited;
    const stderrResult = await stderrPromise;
    if (stderrResult.isErr()) return Result.err(stderrResult.error);
    const stderr = stderrResult.value.trim();
    if (exit.type === "error") {
      return Result.err(
        new WorkflowSandboxFailed({
          message: `Workflow sandbox process failed: ${errorFrom(exit.error).message}`,
        }),
      );
    }
    if (sandboxError) {
      return Result.err(new WorkflowSandboxFailed({ message: sandboxError }));
    }
    if (receivedResult && exit.exitCode === 0) return Result.ok(resolvedResult ?? null);
    return Result.err(
      new WorkflowSandboxFailed({
        message: `Workflow sandbox exited with code ${exit.exitCode}${stderr ? `: ${stderr}` : ""}`,
      }),
    );
  })();

  const result = (async (): Promise<ResultType<JsonValue, WorkflowSandboxFailed>> => {
    const outcome = await Result.tryPromise({
      try: () =>
        Promise.race([
          executionResult.then((execution) => ({ type: "execution" as const, execution })),
          termination.promise,
        ]).finally(() => input.signal?.removeEventListener("abort", abort)),
      catch: captureError,
    });
    while (hostCallsInFlight.size > 0) await Promise.allSettled(hostCallsInFlight);
    const stopped = terminationPromise ? await termination.promise : null;
    if (hostPanic) preserveToolPanic(hostPanic);
    if (stopped) preserveToolPanic(stopped.error);
    if (outcome.isErr()) {
      const cause = preserveToolPanic(outcome.error.cause);
      return Result.err(sandboxFailure(stopped?.error ?? cause));
    }
    if (stopped) return Result.err(sandboxFailure(stopped.error));
    if (firstHostDefect) {
      return Result.err(sandboxFailure(firstHostDefect));
    }
    if (outcome.value.type === "execution") return outcome.value.execution;
    return Result.err(sandboxFailure(outcome.value.error));
  })();

  return { result, cancel };
}
