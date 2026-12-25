import { Result, type Result as ResultType } from "better-result";
import type { ResponsesServerEvent } from "openai/resources/responses/responses";
import type { OpenAIResponsesConnectionOptions } from "@stanley2058/lilac-utils/openai-responses-connection";
import {
  createResponsesConnectionPool,
  type ResponsesConnectionLease,
} from "@stanley2058/lilac-utils/openai-responses-connection-pool";
import {
  formatTaggedErrorForLog,
  redactErrorTextForLog,
} from "@stanley2058/lilac-utils/tagged-error-log";
import { AgentAdapterFailure } from "../../agent-adapter";
import { resultOutcome } from "../../agent-runtime-support";
import {
  captureAgentOperation,
  captureAgentPromise,
  isAgentPanic,
  rethrowAgentPanic,
  type OpaqueAgentValue,
} from "../../failure-adapters";
import {
  createOpenAIResponsesConnect,
  type OpenAIResponsesConnect,
  type OpenAIResponsesSocket,
} from "./socket";

import type { ResponsesDiagnostics, ResponsesDiagnosticFields } from "./diagnostics";

type SocketEvent = ResultType<ResponsesServerEvent, AgentAdapterFailure>;
type Read =
  | { kind: "event"; event: SocketEvent }
  | { kind: "failure"; cause: OpaqueAgentValue }
  | { kind: "done" };
type Consumer = {
  queue: Read[];
  pending: Array<(read: Read) => void>;
  released: boolean;
  ended: boolean;
};
type Connection = {
  socket: OpenAIResponsesSocket;
  healthy: boolean;
  diagnostics: ReturnType<typeof connectionDiagnostics>;
  consumer?: Consumer;
};

export interface OpenAIResponsesLease extends OpenAIResponsesSocket {
  readonly connectionId: number;
  readonly reusable: boolean;
  release(options: { reusable: boolean }): void;
}

export function createOpenAIResponsesConnectionPool(options?: {
  idleTimeoutMs?: number;
  connect?: (options: OpenAIResponsesConnectionOptions) => OpenAIResponsesConnect;
  scheduleIdleClose?: (close: () => void, milliseconds: number) => () => void;
}) {
  const idleTimeoutMs = options?.idleTimeoutMs ?? 300_000;
  const pool = createResponsesConnectionPool<Connection, AgentAdapterFailure>({
    idleTimeoutMs,
    afterClose: "refuse",
    openedAfterAbort: "failure",
    isOpen,
    unavailable: () => unavailable("safe"),
    scheduleIdleClose: options?.scheduleIdleClose,
    retire(connection, reason) {
      if (reason === "idle_expired")
        connection.diagnostics.record("connection.idle_expired", { idleTimeoutMs });
      connection.diagnostics.record("connection.retired", { reason });
      connection.healthy = false;
      releaseConsumer(connection);
      const closed = resultOutcome(captureAgentOperation(() => connection.socket.close()));
      if (!closed.ok) rethrowAgentPanic(closed.error);
      connection.diagnostics.settle();
    },
  });

  function lease(
    pooled: ResponsesConnectionLease<Connection>,
    diagnostics?: ResponsesDiagnostics,
  ): OpenAIResponsesLease {
    const { connection } = pooled;
    connection.diagnostics.bind(diagnostics);
    const consumer: Consumer = { queue: [], pending: [], released: false, ended: false };
    connection.consumer = consumer;
    const release = (reuse: boolean) => {
      if (consumer.released) return;
      const reusable = reuse && pooled.pooled && connection.healthy;
      connection.diagnostics.record("connection.released", { reusable });
      releaseConsumer(connection);
      const retained = reusable && !connection.diagnostics.hasFailure();
      if (retained) connection.diagnostics.bind(undefined);
      pooled.release({ reusable: retained });
    };
    return {
      connectionId: pooled.connectionId,
      reusable: pooled.pooled,
      events: {
        [Symbol.asyncIterator]() {
          return {
            next: () => readConsumer(consumer),
            return: async () => ({ done: true, value: undefined }),
          };
        },
      },
      send(payload) {
        if (consumer.released || !connection.healthy) return Result.err(unavailable());
        const sent = connection.socket.send(payload);
        const outcome = resultOutcome(sent);
        if (!outcome.ok) connection.healthy = false;
        return sent;
      },
      isOpen: () => !consumer.released && isOpen(connection),
      close: () => release(false),
      release: ({ reusable: reuse }) => release(reuse),
    };
  }

  async function open(
    settings: OpenAIResponsesConnectionOptions,
    signal: AbortSignal,
    observer: Connection["diagnostics"],
  ): Promise<ResultType<Connection, AgentAdapterFailure>> {
    const started = performance.now();
    const captured = resultOutcome(
      await captureAgentPromise(() =>
        (options?.connect ?? createOpenAIResponsesConnect)(settings)(signal, observer.observer),
      ),
    );
    if (!captured.ok) {
      rethrowAgentPanic(captured.error);
      observer.record(
        "connection.acquire_failed",
        {
          elapsedMs: performance.now() - started,
          errorMessage:
            captured.error instanceof Error
              ? redactErrorTextForLog(captured.error.message)
              : undefined,
        },
        "warn",
      );
      observer.settle();
      return Result.err(unavailable("safe", captured.error));
    }
    const opened = resultOutcome(captured.value);
    if (!opened.ok) {
      observer.record(
        "connection.acquire_failed",
        { elapsedMs: performance.now() - started, ...formatTaggedErrorForLog(opened.error) },
        "warn",
      );
      observer.settle();
      return Result.err(opened.error);
    }
    return Result.ok({ diagnostics: observer, socket: opened.value, healthy: true });
  }

  async function connect(
    settings: OpenAIResponsesConnectionOptions,
    signal: AbortSignal,
    diagnostics?: ResponsesDiagnostics,
  ): Promise<ResultType<OpenAIResponsesLease, AgentAdapterFailure>> {
    const started = performance.now();
    if (signal.aborted) {
      const reason: OpaqueAgentValue = signal.reason;
      rethrowAgentPanic(reason);
      return Result.err(unavailable("safe"));
    }
    const acquired = resultOutcome(
      await pool.acquire({
        key: connectionKey(settings),
        signal,
        async open(openSignal, { connectionId, pooled }) {
          const observer = connectionDiagnostics(connectionId, diagnostics);
          observer.record("connection.create", { dedicated: !pooled });
          observer.settle();
          return await open(settings, openSignal, observer);
        },
      }),
    );
    if (!acquired.ok) {
      const reason: OpaqueAgentValue = signal.reason;
      rethrowAgentPanic(reason);
      return Result.err(acquired.error);
    }
    const { connection, pooled, reused } = acquired.value;
    // The pool can close, or an idle stream can fail, while acquire() settles.
    if (!connection.healthy) {
      acquired.value.release({ reusable: false });
      return Result.err(unavailable("safe"));
    }
    const result = lease(acquired.value, diagnostics);
    connection.diagnostics.record("connection.acquired", {
      reused,
      dedicated: !pooled,
      elapsedMs: performance.now() - started,
    });
    if (connection.diagnostics.hasFailure()) result.close();
    if (!reused) void pump(connection);
    return Result.ok(result);
  }

  return { connect, close: pool.close };
}

function connectionKey(settings: OpenAIResponsesConnectionOptions): string {
  const headers = [...new Headers(settings.headers).entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return JSON.stringify([settings.websocketUrl, headers]);
}

function isOpen(connection: Connection): boolean {
  return connection.healthy && (connection.socket.isOpen?.() ?? true);
}

function releaseConsumer(connection: Connection) {
  const consumer = connection.consumer;
  connection.consumer = undefined;
  if (!consumer) return;
  consumer.released = true;
  consumer.queue = [];
  for (const resolve of consumer.pending.splice(0)) resolve({ kind: "done" });
}

function publish(connection: Connection, read: Read) {
  const consumer = connection.consumer;
  if (!consumer || consumer.released) {
    if (read.kind === "failure") rethrowAgentPanic(read.cause);
    return;
  }
  if (read.kind !== "event" || !resultOutcome(read.event).ok) consumer.ended = true;
  const resolve = consumer.pending.shift();
  if (resolve) resolve(read);
  else consumer.queue.push(read);
  if (consumer.ended) {
    for (const pending of consumer.pending.splice(0)) pending({ kind: "done" });
  }
}

async function pump(connection: Connection) {
  const created = resultOutcome(
    captureAgentOperation(() => connection.socket.events[Symbol.asyncIterator]()),
  );
  if (!created.ok) {
    connection.healthy = false;
    publish(connection, { kind: "failure", cause: created.error });
    return;
  }
  const iterator = created.value;
  while (connection.healthy) {
    const received = resultOutcome(await captureAgentPromise(() => iterator.next()));
    if (!connection.healthy) return;
    if (!received.ok) {
      connection.healthy = false;
      publish(connection, { kind: "failure", cause: received.error });
      return;
    }
    if (received.value.done) {
      connection.healthy = false;
      publish(connection, { kind: "done" });
      return;
    }
    const event = received.value.value;
    const outcome = resultOutcome(event);
    if (!outcome.ok) connection.healthy = false;
    publish(connection, { kind: "event", event });
  }
}

async function readConsumer(consumer: Consumer): Promise<IteratorResult<SocketEvent>> {
  if (consumer.released) return { done: true, value: undefined };
  const queued = consumer.queue.shift();
  if (!queued && consumer.ended) return { done: true, value: undefined };
  const read =
    queued ??
    (await new Promise<Read>((resolve) => {
      consumer.pending.push(resolve);
    }));
  if (read.kind === "done") return { done: true, value: undefined };
  if (read.kind === "failure") {
    rethrowAgentPanic(read.cause);
    return { done: false, value: Result.err(unavailable("reconcile", read.cause)) };
  }
  return { done: false, value: read.event };
}

function unavailable(
  replaySafety: "safe" | "reconcile" = "reconcile",
  cause?: OpaqueAgentValue,
): AgentAdapterFailure {
  return new AgentAdapterFailure({
    reason: "unavailable",
    message: "OpenAI WebSocket connection is unavailable",
    replaySafety,
    cause,
  });
}

function connectionDiagnostics(connectionId: number, initial?: ResponsesDiagnostics) {
  let current = initial;
  let failure: OpaqueAgentValue;
  const idle = initial?.withContext({
    requestId: undefined,
    model: undefined,
    sessionId: undefined,
    attemptId: undefined,
    responseId: undefined,
  });
  const child = (context: ResponsesDiagnosticFields): ResponsesDiagnostics => ({
    withContext: (fields) => child({ ...context, ...fields }),
    log: (event, fields, level) =>
      (current ?? idle)?.log(event, { ...context, ...fields, connectionId }, level),
    wire: (event, payload, fields) =>
      current?.wire(event, payload, { ...context, ...fields, connectionId }),
    flush: async () => {
      await current?.flush();
    },
  });
  const observer = child({});
  return {
    observer,
    record(event: string, fields?: ResponsesDiagnosticFields, level?: "debug" | "warn") {
      const logged = resultOutcome(captureAgentOperation(() => observer.log(event, fields, level)));
      if (!logged.ok && isAgentPanic(logged.error)) failure ??= logged.error;
    },
    hasFailure: () => failure !== undefined,
    settle() {
      const retained = failure;
      failure = undefined;
      rethrowAgentPanic(retained);
    },
    bind(diagnostics: ResponsesDiagnostics | undefined) {
      current = diagnostics;
    },
  };
}
