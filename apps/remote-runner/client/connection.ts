import { Result, type Result as ResultType } from "better-result";
import { createLogger } from "@stanley2058/lilac-utils/logging";
import { formatTaggedErrorForLog } from "@stanley2058/lilac-utils/tagged-error-log";
import type { z } from "zod";

import { abortedFailure, RUNNER_INTERNAL_ERROR, RunnerFailure } from "./failure";
import { decodeValue, type RunnerReply } from "./messages";
import type { CommandSpec, RunnerProcess } from "./process";
import {
  type RunnerCallOptions,
  type RunnerRequest,
  RunnerSession,
  type RunnerTransport,
  type SessionLoss,
} from "./session";

const logger = createLogger({ module: "runner-connection" });

type SessionResult = ResultType<RunnerSession, RunnerFailure>;

type Attempt = {
  readonly session: Promise<SessionResult>;
  opened?: RunnerSession;
  transport?: RunnerTransport;
  isRetired: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
};

/** One host's runner. Opens a session for the first call and shares it with the later ones. */
export class RunnerConnection {
  #attempt: Attempt | undefined;

  constructor(
    private readonly options: {
      /** Names the connection in the log. */
      readonly name: string;
      readonly connect: () => Promise<ResultType<RunnerTransport, RunnerFailure>>;
      /** Runs before every call, also when a session is open. */
      readonly authorize?: () => Promise<ResultType<void, RunnerFailure>>;
      readonly pingIntervalMs?: number;
      /** Without it, the session stays open. */
      readonly idleCloseMs?: number;
    },
  ) {}

  /** The home directory of the user that the runner runs as. */
  async home(signal?: AbortSignal): Promise<ResultType<string, RunnerFailure>> {
    return this.#use({ signal, canRepeat: true }, async (session) => Result.ok(session.home));
  }

  async call<T>(
    request: RunnerRequest,
    schema: z.ZodType<T>,
    options: RunnerCallOptions,
  ): Promise<ResultType<RunnerReply<T>, RunnerFailure>> {
    // Input can be read only once, and a write may have happened already.
    const canRepeat = options.effect === "read" && options.input === undefined;
    const reply = await this.#use({ signal: options.signal, canRepeat }, (session) =>
      session.call(request, options),
    );
    this.#reportInternalError(request.op, reply);
    return reply.andThen((answered) => decodeValue(answered, schema));
  }

  /**
   * Never sends a command twice, because it may have run. When `signal` aborts during the start, the
   * result can still be a process, which the caller has to stop.
   */
  async spawn(
    spec: CommandSpec,
    signal?: AbortSignal,
  ): Promise<ResultType<RunnerProcess, RunnerFailure>> {
    const started = await this.#use({ signal, canRepeat: false }, (session) =>
      session.spawn(spec, signal),
    );
    this.#reportInternalError("spawn", started);
    return started;
  }

  /**
   * Later calls open a new session. The current one, which can still be connecting, serves the calls
   * that it already has and closes after them.
   */
  retire(): void {
    const retired = this.#attempt;
    if (!retired) return;
    this.#attempt = undefined;
    retired.isRetired = true;
    if (retired.opened) this.#scheduleIdleClose(retired, retired.opened.idle);
  }

  /** Ends the open session and its commands. A later call opens a new one. */
  async close(): Promise<void> {
    const attempt = this.#attempt;
    if (!attempt) return;
    clearTimeout(attempt.idleTimer);
    if (attempt.opened) attempt.opened.close();
    else attempt.transport?.end();
    // A connection attempt can still finish.
    await attempt.session;
    attempt.opened?.close();
  }

  async #use<T>(
    options: { readonly signal: AbortSignal | undefined; readonly canRepeat: boolean },
    use: (session: RunnerSession) => Promise<ResultType<T, RunnerFailure>>,
  ): Promise<ResultType<T, RunnerFailure>> {
    const attempt = async (): Promise<ResultType<T, RunnerFailure>> => {
      const session = await this.#open(options.signal);
      return session.andThenAsync(use);
    };
    const first = await attempt();
    const isFinal = first.match({
      ok: () => true,
      err: (failure) => !shouldRepeat(failure, options.canRepeat),
    });
    return isFinal ? first : attempt();
  }

  async #open(signal: AbortSignal | undefined): Promise<SessionResult> {
    const authorized = await this.options.authorize?.();
    if (authorized?.isErr()) return Result.err(authorized.error);
    if (signal?.aborted) return Result.err(abortedFailure());
    return untilAborted(this.#share(), signal);
  }

  /** Callers that arrive during an attempt share it. */
  #share(): Promise<SessionResult> {
    if (this.#attempt && !this.#attempt.opened?.isClosed) return this.#attempt.session;
    const { promise, resolve } = Promise.withResolvers<SessionResult>();
    const attempt: Attempt = { session: promise, isRetired: false };
    this.#attempt = attempt;
    resolve(
      this.#connect(attempt).finally(() => {
        if (!attempt.opened && this.#attempt === attempt) this.#attempt = undefined;
      }),
    );
    return promise;
  }

  async #connect(attempt: Attempt): Promise<SessionResult> {
    const transport = await this.options.connect();
    if (transport.isErr()) return Result.err(transport.error);
    attempt.transport = transport.value;
    const { pingIntervalMs } = this.options;
    const session = await RunnerSession.open(transport.value, {
      ...(pingIntervalMs === undefined ? {} : { pingIntervalMs }),
      onIdleChange: (idle) => this.#scheduleIdleClose(attempt, idle),
      onLost: (loss) => this.#reportLoss(loss),
    });
    if (session.isErr()) return session;
    attempt.opened = session.value;
    this.#scheduleIdleClose(attempt, true);
    return session;
  }

  #reportLoss({ failure, exit, operations }: SessionLoss): void {
    logger.warn("runner session lost", {
      runner: this.options.name,
      ...formatTaggedErrorForLog(failure),
      exitCode: exit?.exitCode,
      signal: exit?.signal,
      operations,
    });
  }

  #reportInternalError(op: string, result: ResultType<unknown, RunnerFailure>): void {
    result.tapError((failure) => {
      if (failure.code !== RUNNER_INTERNAL_ERROR) return;
      logger.error("runner hit an internal error", {
        runner: this.options.name,
        op,
        ...formatTaggedErrorForLog(failure),
      });
    });
  }

  #scheduleIdleClose(attempt: Attempt, idle: boolean): void {
    clearTimeout(attempt.idleTimer);
    // The callers that wait for a retired attempt use it before a timer runs.
    const delayMs = attempt.isRetired ? 0 : this.options.idleCloseMs;
    if (!idle || delayMs === undefined) return;
    attempt.idleTimer = setTimeout(() => {
      if (attempt.opened?.idle) attempt.opened.close();
    }, delayMs);
    attempt.idleTimer.unref();
  }
}

function shouldRepeat(failure: RunnerFailure, canRepeat: boolean): boolean {
  switch (failure.phase) {
    case "connect":
      return failure.retryable === true;
    case "lost":
      return canRepeat;
    case "reply":
      return false;
  }
}

async function untilAborted(
  attempt: Promise<SessionResult>,
  signal: AbortSignal | undefined,
): Promise<SessionResult> {
  if (!signal) return attempt;
  const aborted = Promise.withResolvers<SessionResult>();
  const onAbort = () => aborted.resolve(Result.err(abortedFailure()));
  signal.addEventListener("abort", onAbort, { once: true });
  return Promise.race([attempt, aborted.promise]).finally(() =>
    signal.removeEventListener("abort", onAbort),
  );
}
