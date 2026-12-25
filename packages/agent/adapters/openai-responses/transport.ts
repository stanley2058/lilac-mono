import { isDeepStrictEqual } from "node:util";
import type { ResponsesDiagnostics } from "./diagnostics";
import { Result, type Result as ResultType } from "better-result";
import type {
  ResponsesClientEvent,
  ResponsesServerEvent,
} from "openai/resources/responses/responses";
import type { OpenAIResponsesConnectionOptions } from "@stanley2058/lilac-utils/openai-responses-connection";
import {
  isPreviousResponseNotFoundError,
  ResponsesTurn,
} from "@stanley2058/lilac-utils/openai-responses-continuation";
import { AgentAdapterFailure } from "../../agent-adapter";
import { captureAgentOperation, rethrowAgentPanic } from "../../failure-adapters";
import { resultOutcome } from "../../agent-runtime-support";
import { createOpenAIResponsesConnectionPool, type OpenAIResponsesLease } from "./connection";
import { OpenAIResponsesContinuation } from "./continuation";
import { createResponsesEventNormalizer } from "./events";
import { openAIRequestCodec } from "./input";
import { openAIResponseCodec } from "./output";
import type { OpenAIResponse, OpenAIResponseRequest } from "./protocol";
import type { OpenAIResponsesSocket } from "./socket";

type TransportOptions = {
  pool?: ReturnType<typeof createOpenAIResponsesConnectionPool>;
  continuation?: OpenAIResponsesContinuation;
  normalizeRequest?: (
    request: OpenAIResponseRequest,
  ) => ResultType<OpenAIResponseRequest, AgentAdapterFailure>;
  createEventNormalizer?: () => (event: ResponsesServerEvent) => ResponsesServerEvent;
  readTurnState?: (event: ResponsesServerEvent) => string | undefined;
};

export function createResponsesTransport(options: TransportOptions = {}) {
  const pool = options.pool ?? createOpenAIResponsesConnectionPool();
  const continuation = options.continuation ?? new OpenAIResponsesContinuation();
  return {
    async connect(
      settings: OpenAIResponsesConnectionOptions,
      signal: AbortSignal,
      diagnostics?: ResponsesDiagnostics,
    ): Promise<ResultType<OpenAIResponsesSocket, AgentAdapterFailure>> {
      const acquired = resultOutcome(await pool.connect(settings, signal, diagnostics));
      if (!acquired.ok) return Result.err(acquired.error);
      const lease = acquired.value;
      if (lease.reusable) continuation.useConnection(lease.connectionId);
      return Result.ok(
        observeLease(
          lease,
          lease.reusable ? continuation : new OpenAIResponsesContinuation(),
          options,
          signal,
          diagnostics?.withContext({ connectionId: lease.connectionId }),
        ),
      );
    },
    close() {
      continuation.clear();
      pool.close();
    },
  };
}

function observeLease(
  lease: OpenAIResponsesLease,
  continuation: OpenAIResponsesContinuation,
  options: TransportOptions,
  signal: AbortSignal,
  diagnostics?: ResponsesDiagnostics,
): OpenAIResponsesSocket {
  let turn: ResponsesTurn<OpenAIResponseRequest> | undefined;
  let reportWireRequest: ((request: OpenAIResponseRequest) => void) | undefined;
  let failed = false;
  let active = false;
  let steered = false;
  let pending: ResponsesServerEvent[] = [];
  let repair = createResponsesEventNormalizer();
  let normalizeEvent = options.createEventNormalizer?.();
  const normalizeRequest =
    options.normalizeRequest ?? ((request: OpenAIResponseRequest) => Result.ok(request));

  const retainFailure = () => {
    failed = true;
    if (signal.aborted || !turn || steered) {
      continuation.clear();
      return;
    }
    turn.fail();
  };

  const sendWire = (event: ResponsesClientEvent): ResultType<void, AgentAdapterFailure> => {
    const abort = resultOutcome(captureAgentOperation(() => signal.throwIfAborted()));
    if (!abort.ok) {
      continuation.clear();
      rethrowAgentPanic(abort.error);
      return Result.err(
        new AgentAdapterFailure({
          reason: "cancelled",
          replaySafety: "safe",
          message: "Responses submission cancelled",
          cause: abort.error,
        }),
      );
    }
    return lease.send(event);
  };

  const normalizeFrame = (
    event: ResponsesServerEvent,
  ): ResultType<ResponsesServerEvent[], AgentAdapterFailure> => {
    const captured = resultOutcome(
      captureAgentOperation(() => {
        if (turn) turn.turnState ??= options.readTurnState?.(event) ?? null;
        return repair(normalizeEvent ? normalizeEvent(event) : event);
      }),
    );
    if (captured.ok) {
      const repaired = resultOutcome(captured.value);
      if (
        diagnostics &&
        repaired.ok &&
        (repaired.value.length !== 1 || !isDeepStrictEqual(repaired.value[0], event))
      )
        diagnostics.log("response.event_normalized", {
          incomingEventType: event.type,
          emittedEventCount: repaired.value.length,
          turnStatePresent: hasTurnState(turn),
        });
      return captured.value;
    }
    retainFailure();
    rethrowAgentPanic(captured.error);
    return Result.err(
      new AgentAdapterFailure({
        reason: "protocol",
        replaySafety: "reconcile",
        message: "Responses event normalization failed",
        cause: captured.error,
      }),
    );
  };

  return {
    managesContinuation: true,
    isOpen: () => lease.isOpen?.() ?? true,
    send(event: ResponsesClientEvent, onWireRequest) {
      if (signal.aborted) return sendWire(event);
      active = true;
      if (event.type === "response.steer") {
        steered = true;
        continuation.clear();
        return sendWire(event);
      }
      if (typeof event.model !== "string" || !Array.isArray(event.input))
        return Result.err(
          new AgentAdapterFailure({
            reason: "protocol",
            replaySafety: "safe",
            message: "Responses transport requires a model and full input items",
          }),
        );
      const normalized = resultOutcome(
        normalizeRequest({ ...event, model: event.model, input: event.input }),
      );
      if (!normalized.ok) return Result.err(normalized.error);
      const fullRequest = normalized.value;
      reportWireRequest = onWireRequest;
      if (diagnostics && !isDeepStrictEqual(event, fullRequest))
        diagnostics.log("response.request_normalized", {
          inputItemsBefore: event.input.length,
          inputItemsAfter: fullRequest.input.length,
          store: fullRequest.store ?? undefined,
        });
      turn = new ResponsesTurn(continuation, fullRequest, "x-codex-turn-state");
      const prepared = turn.prepared;
      diagnostics?.log("response.continuation", {
        optimizationEnabled: prepared.optimizationEnabled,
        optimizationReason: prepared.optimizationReason,
        inputItemsBefore: fullRequest.input.length,
        inputItemsAfter: prepared.payload.input.length,
        previousResponseId: prepared.payload.previous_response_id ?? undefined,
        turnStatePresent: hasTurnState(turn),
      });
      pending = [];
      repair = createResponsesEventNormalizer();
      normalizeEvent = options.createEventNormalizer?.();
      reportWireRequest?.(prepared.payload);
      return sendWire(prepared.payload).mapError((error) => {
        retainFailure();
        return error;
      });
    },
    events: {
      async *[Symbol.asyncIterator]() {
        for await (const frame of lease.events) {
          if (signal.aborted) {
            continuation.clear();
            return;
          }
          const incoming = resultOutcome(frame);
          if (!incoming.ok) {
            retainFailure();
            yield Result.err(incoming.error);
            return;
          }
          const repaired = resultOutcome(normalizeFrame(incoming.value));
          if (!repaired.ok) {
            retainFailure();
            yield Result.err(repaired.error);
            return;
          }
          for (const event of repaired.value) {
            const decoded = resultOutcome(openAIResponseCodec.decode(event));
            if (!decoded.ok) {
              retainFailure();
              yield Result.err(decoded.error);
              return;
            }
            const retry =
              decoded.value.type === "error" &&
              !steered &&
              isPreviousResponseNotFoundError(decoded.value)
                ? turn?.takeFullInputRetry()
                : undefined;
            if (retry) {
              diagnostics?.log(
                "response.retry_full_input",
                {
                  reason: "previous_response_not_found",
                  previousResponseId: turn?.prepared.payload.previous_response_id ?? undefined,
                  inputItems: retry.input.length,
                  turnStatePresent: hasTurnState(turn),
                },
                "warn",
              );
              pending = [];
              repair = createResponsesEventNormalizer();
              normalizeEvent = options.createEventNormalizer?.();
              reportWireRequest?.(retry);
              const sent = resultOutcome(sendWire(retry));
              if (!sent.ok) {
                retainFailure();
                yield Result.err(sent.error);
                return;
              }
              continue;
            }
            if (decoded.value.type === "ignored") continue;
            if (
              turn?.prepared.optimizationEnabled &&
              !turn.exposed &&
              decoded.value.type === "created"
            ) {
              pending.push(event);
              continue;
            }
            for (const buffered of pending.splice(0)) yield Result.ok(buffered);
            if (turn) turn.exposed = true;
            if (decoded.value.type === "error") {
              diagnostics?.log(
                "response.failed",
                {
                  responseId: decoded.value.response?.id,
                  status: decoded.value.response?.status,
                  errorCode: decoded.value.details?.code ?? undefined,
                  turnStatePresent: hasTurnState(turn),
                },
                "warn",
              );
              retainFailure();
            }
            if (decoded.value.type === "finished") {
              diagnostics?.log("response.finished", {
                responseId: decoded.value.response.id,
                status: decoded.value.response.status,
                outputItems: decoded.value.response.output.length,
                turnStatePresent: hasTurnState(turn),
              });
              active = false;
              if (
                turn &&
                !steered &&
                turn.request.previous_response_id == null &&
                turn.request.conversation == null
              ) {
                await storeContinuation(turn, decoded.value.response, normalizeRequest, signal);
              }
            }
            yield Result.ok(event);
          }
        }
        if (active) retainFailure();
      },
    },
    close() {
      if (signal.aborted) continuation.clear();
      lease.release({ reusable: !failed && !active && !signal.aborted });
    },
  };
}

function hasTurnState(turn: ResponsesTurn<OpenAIResponseRequest> | undefined): boolean {
  return Boolean(turn?.turnState);
}

async function storeContinuation(
  turn: ResponsesTurn<OpenAIResponseRequest>,
  response: OpenAIResponse,
  normalizeRequest: NonNullable<TransportOptions["normalizeRequest"]>,
  signal: AbortSignal,
): Promise<void> {
  const { request } = turn;
  const projected = resultOutcome(openAIResponseCodec.project(response));
  if (!projected.ok) return;
  const replay = resultOutcome(
    await openAIRequestCodec.messages(projected.value.messages, { store: request.store !== false }),
  );
  if (!replay.ok) return;
  const normalized = resultOutcome(normalizeRequest({ ...request, input: replay.value }));
  if (!normalized.ok || signal.aborted) return;
  turn.complete({
    responseId: response.id,
    replayInput: normalized.value.input,
    needsClientFollowUp: projected.value.calls.length > 0,
  });
}
