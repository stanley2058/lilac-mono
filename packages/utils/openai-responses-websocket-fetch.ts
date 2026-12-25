import { Result, TaggedError, type Result as ResultType } from "better-result";
import { z } from "zod";

import type { ResponsesTransportMode } from "./env";
import {
  connectOpenAIResponsesWebSocket,
  openAIResponsesWebSocketUrl,
  toOpenAIResponsesWebSocketHeaders,
} from "./openai-responses-connection";
import { createResponsesConnectionPool } from "./openai-responses-connection-pool";
import {
  isPreviousResponseNotFoundError,
  ResponsesContinuation,
  ResponsesTurn,
  type ResponsesContinuationReason,
} from "./openai-responses-continuation";
import { captureResultOutcome, isPanic, isRecord, settleSyncResult } from "./runtime-utils";

const WEBSOCKET_OPEN_STATE = 1;
const RESPONSES_WEBSOCKET_TIMEOUT_MS = 30_000;
const TERMINAL_EVENT_TYPES = new Set(["response.completed", "response.incomplete", "error"]);

export type CreateOpenAIResponsesWebSocketFetchOptions = {
  mode: ResponsesTransportMode;
  url?: string;
  fetch?: typeof globalThis.fetch;
  createEventNormalizer?: () => (event: Record<string, unknown>) => Record<string, unknown>;
  idleTimeoutMs?: number;
  turnStateHeaderName?: string;
  onTransportSelected?: (details: ResponsesTransportSelectionDetails) => void;
  onAutoFallback?: (details: {
    reason: "websocket_connect_failed" | "websocket_message_too_big";
    requestUrl: string;
    errorMessage?: string;
  }) => void;
};

export type OpenAIResponsesWebSocketFetch = typeof globalThis.fetch & {
  close: () => void;
};

type FetchInput = Parameters<typeof globalThis.fetch>[0];
type FetchInit = Parameters<typeof globalThis.fetch>[1];

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
type JsonObject = { [key: string]: JsonValue };

type ResponsesRequestBody = JsonObject & {
  input?: JsonValue;
  previous_response_id?: JsonValue;
  store?: JsonValue;
};

const responsesRequestBodySchema: z.ZodType<ResponsesRequestBody> = z.record(z.string(), z.json());

export class ResponsesRequestBodyInvalid extends TaggedError("ResponsesRequestBodyInvalid")<{
  readonly cause: unknown;
  readonly message: string;
}> {}

export function decodeResponsesRequestBody(
  text: string,
): ResultType<ResponsesRequestBody, ResponsesRequestBodyInvalid> {
  const captured = Result.try({
    try: () => JSON.parse(text) as unknown,
    catch: (cause) => ({ cause }),
  });
  const outcome = captureResultOutcome(captured);
  if (!outcome.ok && isPanic(outcome.error.cause)) throw outcome.error.cause;
  if (!outcome.ok) {
    return Result.err(
      new ResponsesRequestBodyInvalid({
        cause: outcome.error.cause,
        message: "Responses request body is not valid JSON",
      }),
    );
  }
  const decoded = outcome.value;
  const parsed = responsesRequestBodySchema.safeParse(decoded);
  return parsed.success
    ? Result.ok(parsed.data)
    : Result.err(
        new ResponsesRequestBodyInvalid({
          cause: parsed.error,
          message: "Responses request body is not a JSON object",
        }),
      );
}

export function projectResponsesStreamError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

export function signalResponsesStreamError<T>(
  controller: ReadableStreamDefaultController<T>,
  error: Error,
): void {
  controller.error(error);
}

function captureResponsesFailure(cause: unknown): Error {
  if (cause instanceof Error) return cause;
  return new Error(
    typeof cause === "object" && cause !== null ? "Opaque Responses stream failure" : String(cause),
  );
}

type ResponsesOptimizationReason =
  | ResponsesContinuationReason
  | "transport_not_websocket"
  | "stale_previous_response_id_retry";

export type ResponsesTransportSelectionDetails = {
  mode: ResponsesTransportMode;
  transport: "sse" | "websocket";
  requestUrl: string;
  optimizationEnabled: boolean;
  optimizationReason: ResponsesOptimizationReason;
};

export function createOpenAIResponsesWebSocketFetch(
  options: CreateOpenAIResponsesWebSocketFetchOptions,
): OpenAIResponsesWebSocketFetch {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const pool = createResponsesConnectionPool<WebSocket, Error>({
    idleTimeoutMs: options.idleTimeoutMs ?? RESPONSES_WEBSOCKET_TIMEOUT_MS,
    afterClose: "reopen",
    openedAfterAbort: "lease",
    closeReason: closedError(),
    isOpen: (socket) => socket.readyState === WEBSOCKET_OPEN_STATE,
    retire: closeSocket,
    unavailable: closedError,
  });
  const newContinuation = () =>
    new ResponsesContinuation<ResponsesRequestBody>({
      reasonOrder: "cache-first",
      conversations: "ignored",
    });
  const pooledContinuation = newContinuation();

  function reportAutoFallback(details: {
    reason: "websocket_connect_failed" | "websocket_message_too_big";
    requestUrl: URL;
    errorMessage?: string;
  }): void {
    options.onAutoFallback?.({
      reason: details.reason,
      requestUrl: details.requestUrl.toString(),
      errorMessage: details.errorMessage,
    });
  }

  function reportTransportSelected(details: {
    requestUrl: URL;
    transport: "sse" | "websocket";
    optimizationEnabled: boolean;
    optimizationReason: ResponsesOptimizationReason;
  }): void {
    options.onTransportSelected?.({
      mode: options.mode,
      requestUrl: details.requestUrl.toString(),
      transport: details.transport,
      optimizationEnabled: details.optimizationEnabled,
      optimizationReason: details.optimizationReason,
    });
  }

  async function websocketFetch(input: FetchInput, init?: FetchInit): Promise<Response> {
    const requestUrl = getRequestUrl(input);
    const method = getRequestMethod(input, init);
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const isResponsesRequest = method === "POST" && requestUrl.pathname.endsWith("/responses");
    const normalizeEvent = options.createEventNormalizer?.();

    const forwardWithSseNormalization = async (): Promise<Response> => {
      const response = await fetchFn(input, init);
      return maybeNormalizeResponsesSseResponse({
        response,
        requestUrl,
        method,
        normalizeEvent,
      });
    };

    if (options.mode === "sse" || !isResponsesRequest) {
      if (options.mode === "sse" && isResponsesRequest) {
        reportTransportSelected({
          requestUrl,
          transport: "sse",
          optimizationEnabled: false,
          optimizationReason: "transport_not_websocket",
        });
      }
      return forwardWithSseNormalization();
    }

    const encodedBody = await decodeRequestBody(input, init);
    if (encodedBody === undefined) {
      return forwardWithSseNormalization();
    }

    const decodedBody = decodeResponsesRequestBody(encodedBody);
    const parsedBody = decodedBody.match({
      ok: (value) => value,
      err: () => undefined,
    });
    if (parsedBody === undefined) return forwardWithSseNormalization();

    if (parsedBody.stream !== true) {
      return forwardWithSseNormalization();
    }

    const wsHeaders = toOpenAIResponsesWebSocketHeaders(getRequestHeaders(input, init));
    const socketUrl = options.url || openAIResponsesWebSocketUrl(requestUrl);

    const acquired = await pool.acquire({
      key: JSON.stringify([socketUrl, Object.entries(wsHeaders).sort()]),
      signal: signal ?? undefined,
      open: (openSignal) => connectWebSocket(socketUrl, wsHeaders, openSignal),
    });
    if (acquired.isErr()) {
      if (signal?.aborted) throw projectResponsesStreamError(signal.reason);
      if (options.mode !== "auto") throw acquired.error;
      reportAutoFallback({
        reason: "websocket_connect_failed",
        requestUrl,
        errorMessage: acquired.error.message,
      });
      reportTransportSelected({
        requestUrl,
        transport: "sse",
        optimizationEnabled: false,
        optimizationReason: "transport_not_websocket",
      });
      return forwardWithSseNormalization();
    }
    const lease = acquired.value;
    const connection = lease.connection;
    if (lease.pooled) pooledContinuation.useConnection(lease.connectionId);
    const { stream: _stream, ...requestBody } = parsedBody;
    const turn = new ResponsesTurn<ResponsesRequestBody>(
      lease.pooled ? pooledContinuation : newContinuation(),
      requestBody,
      options.turnStateHeaderName,
    );
    reportTransportSelected({
      requestUrl,
      transport: "websocket",
      optimizationEnabled: turn.prepared.optimizationEnabled,
      optimizationReason: turn.prepared.optimizationReason,
    });
    const encoder = new TextEncoder();

    // Keep the HTTP response undecided so fallback retains its real status and headers.
    const transportDecision = Promise.withResolvers<"websocket" | "sse">();
    if (options.mode !== "auto") transportDecision.resolve("websocket");

    let cancelResponse = () => {};
    const responseStream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          let cleanedUp = false;
          let receivedMessage = false;
          let responseId: string | null = null;
          let outputItems: JsonObject[] = [];
          let outputItemDrafts = new Map<string, JsonObject>();
          let pendingPreOutputEvents: Record<string, unknown>[] = [];
          let pendingMetadataBytes = 0;

          const sendPayload = (payload: ResponsesRequestBody) => {
            connection.send(JSON.stringify({ type: "response.create", ...payload }));
          };

          const retryWithFullInput = (): boolean => {
            const payload = turn.takeFullInputRetry();
            if (!payload) return false;

            responseId = null;
            outputItems = [];
            outputItemDrafts = new Map<string, JsonObject>();
            pendingPreOutputEvents = [];
            reportTransportSelected({
              requestUrl,
              transport: "websocket",
              optimizationEnabled: false,
              optimizationReason: "stale_previous_response_id_retry",
            });
            sendPayload(payload);
            return true;
          };

          const enqueueNormalizedEvent = (event: Record<string, unknown>): boolean => {
            const bytes = encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
            if ((controller.desiredSize ?? 0) < bytes.byteLength) {
              onError(
                new ErrorEvent("error", { message: "Responses WebSocket buffer exceeded 16 MiB" }),
              );
              return false;
            }
            controller.enqueue(bytes);
            turn.exposed = true;
            return true;
          };

          const flushPendingPreOutputEvents = (): boolean => {
            for (const event of pendingPreOutputEvents) {
              if (!enqueueNormalizedEvent(event)) return false;
            }
            pendingPreOutputEvents = [];
            pendingMetadataBytes = 0;
            return true;
          };

          const releaseConnection = (reusable: boolean) => {
            if (cleanedUp) return;
            cleanedUp = true;

            connection.removeEventListener("message", onMessage);
            connection.removeEventListener("error", onError);
            connection.removeEventListener("close", onClose);
            signal?.removeEventListener("abort", onAbort);
            lease.release({ reusable });
          };

          const failTurn = () => {
            transportDecision.resolve("websocket");
            releaseConnection(false);
            turn.fail();
          };

          cancelResponse = () => {
            transportDecision.resolve("websocket");
            releaseConnection(false);
          };
          let frameQueue = Promise.resolve();
          let pendingFrames = 0;
          let pendingFrameBytes = 0;
          const onMessage = (event: Event) => {
            if (cleanedUp) return;
            const frameBytes = webSocketFrameBytes(event);
            pendingFrameBytes += frameBytes;
            if (++pendingFrames > 256 || pendingFrameBytes > 16 * 1024 * 1024) {
              onError(
                new ErrorEvent("error", {
                  message: "Responses WebSocket frame backlog exceeded its buffer budget",
                }),
              );
              return;
            }
            receivedMessage = true;
            transportDecision.resolve("websocket");
            const previousFrame = frameQueue;
            frameQueue = (async () => {
              await previousFrame;
              const handled = await Result.tryPromise({
                try: async () => {
                  if (cleanedUp) return;
                  const text = await decodeWebSocketData(event);
                  pendingFrames--;
                  pendingFrameBytes -= frameBytes;
                  if (text && text.length > 16 * 1024 * 1024)
                    throw new Error("Responses WebSocket frame exceeded 16 MiB");
                  if (cleanedUp) return;
                  if (!text) return;

                  const eventJson = JSON.parse(text) as unknown;

                  const eventRecord = asRecord(eventJson);
                  if (!eventRecord) return;
                  turn.turnState ??= extractTurnState(eventRecord, options.turnStateHeaderName);
                  const nextResponseId = extractResponseId(eventRecord);
                  if (nextResponseId) {
                    responseId = nextResponseId;
                  }

                  updateOutputItemDraft(outputItemDrafts, eventRecord);
                  const doneItem = extractOutputItemDone(eventRecord);
                  if (doneItem) {
                    outputItems.push(mergeOutputItemDraft(doneItem, outputItemDrafts));
                  }
                  const projectedEvent = projectResponsesEvent(eventRecord);
                  if (options.turnStateHeaderName && projectedEvent.type === "response.metadata") {
                    return;
                  }

                  const normalized = projectResponsesEvent(
                    normalizeResponsesEvent(eventRecord, normalizeEvent),
                  );

                  const type = normalized.type;
                  if (
                    type === "error" &&
                    isPreviousResponseNotFoundError(readErrorEvent(normalized.record)) &&
                    retryWithFullInput()
                  ) {
                    return;
                  }

                  if (!turn.exposed && isPreOutputMetadataEvent(type)) {
                    pendingMetadataBytes += encoder.encode(text).byteLength;
                    if (pendingMetadataBytes > 1024 * 1024)
                      throw new Error("Responses WebSocket metadata exceeded 1 MiB");
                    pendingPreOutputEvents.push(normalized.record);
                    return;
                  }

                  if (!flushPendingPreOutputEvents()) return;
                  if (!enqueueNormalizedEvent(normalized.record)) return;

                  if (!TERMINAL_EVENT_TYPES.has(type)) return;
                  controller.enqueue(encoder.encode("data: [DONE]\n\n"));
                  if (type === "error") {
                    failTurn();
                    controller.close();
                    return;
                  }
                  const replayInput = replayOutputItems(outputItems, turn.request, requestUrl);
                  if (responseId && replayInput && connection.readyState === WEBSOCKET_OPEN_STATE) {
                    turn.complete({
                      responseId,
                      replayInput,
                      needsClientFollowUp: responseNeedsClientFollowUp(outputItems),
                    });
                  }
                  releaseConnection(true);
                  controller.close();
                },
                catch: captureResponsesFailure,
              });
              if (handled.isErr()) failResponse(handled.error);
            })();
          };

          const failResponse = (error: Error) => {
            failTurn();
            signalResponsesStreamError(controller, error);
          };

          const onError = (event: Event) => {
            failResponse(extractWebSocketError(event));
          };

          const onClose = (event: Event) => {
            const closeCode = event instanceof CloseEvent ? event.code : undefined;
            const retryWithSse =
              options.mode === "auto" && closeCode === 1009 && !receivedMessage && !signal?.aborted;
            if (retryWithSse) {
              transportDecision.resolve("sse");
              releaseConnection(false);
              controller.close();
              return;
            }
            failTurn();
            const outcome = settleSyncResult(() =>
              signalResponsesStreamError(
                controller,
                new Error(
                  `WebSocket closed before a terminal response event (code: ${closeCode ?? "unknown"})`,
                ),
              ),
            );
            if (outcome.kind === "panic") throw outcome.panic;
          };

          const onAbort = () => {
            cancelResponse();
            const outcome = settleSyncResult(() =>
              signalResponsesStreamError(
                controller,
                projectResponsesStreamError(
                  signal?.reason ?? new DOMException("Aborted", "AbortError"),
                ),
              ),
            );
            if (outcome.kind === "panic") throw outcome.panic;
          };

          connection.addEventListener("message", onMessage);
          connection.addEventListener("error", onError);
          connection.addEventListener("close", onClose);

          if (signal) {
            if (signal.aborted) {
              onAbort();
              return;
            }
            signal.addEventListener("abort", onAbort, { once: true });
          }

          const sendOutcome = settleSyncResult(() => sendPayload(turn.prepared.payload));
          if (sendOutcome.kind !== "value") {
            failResponse(
              sendOutcome.kind === "panic"
                ? sendOutcome.panic
                : projectResponsesStreamError(sendOutcome.restoreCause()),
            );
          }
        },
        cancel() {
          cancelResponse();
        },
      },
      { highWaterMark: 16 * 1024 * 1024, size: (chunk) => chunk?.byteLength ?? 0 },
    );

    const forwardOversizedRequestWithSse = (): Promise<Response> => {
      reportAutoFallback({ reason: "websocket_message_too_big", requestUrl });
      reportTransportSelected({
        requestUrl,
        transport: "sse",
        optimizationEnabled: false,
        optimizationReason: "transport_not_websocket",
      });
      return forwardWithSseNormalization();
    };

    const selectedTransport = await transportDecision.promise;
    if (selectedTransport === "sse" && signal?.aborted)
      throw projectResponsesStreamError(signal.reason);
    if (selectedTransport === "sse") return forwardOversizedRequestWithSse();

    return new Response(responseStream, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }

  return Object.assign(websocketFetch as typeof globalThis.fetch, {
    close() {
      pool.close();
      pooledContinuation.clear();
    },
  }) as OpenAIResponsesWebSocketFetch;
}

function closedError(): Error {
  return new Error("Responses WebSocket fetch closed");
}

function closeSocket(socket: WebSocket): void {
  const outcome = settleSyncResult(() => socket.close());
  if (outcome.kind === "panic") throw outcome.panic;
}

async function connectWebSocket(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<ResultType<WebSocket, Error>> {
  const captured = await Result.tryPromise({
    try: () => connectOpenAIResponsesWebSocket({ url, headers, signal }),
    catch: captureResponsesFailure,
  });
  return captured.andThen((connected) => connected.mapError((failure) => failure.error));
}

/** The items as the next request will repeat them, or null when one has no replayable form. */
function replayOutputItems(
  outputItems: readonly JsonObject[],
  request: ResponsesRequestBody,
  requestUrl: URL,
): JsonObject[] | null {
  const replayed = outputItems
    .map((item) =>
      normalizeOutputItemForReplay(item, {
        useStoreReferences: request.store !== false,
        stripCodexIds: isCodexResponsesRequest(requestUrl),
      }),
    )
    .filter(isJsonObject);
  return replayed.length === outputItems.length ? replayed : null;
}

function cloneJsonObject(value: Record<string, unknown>): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

function isCodexResponsesRequest(requestUrl: URL): boolean {
  return (
    requestUrl.origin === "https://chatgpt.com" &&
    requestUrl.pathname.endsWith("/backend-api/codex/responses")
  );
}

function extractResponseId(event: Record<string, unknown>): string | null {
  const type = readString(event.type);
  if (
    type !== "response.created" &&
    type !== "response.completed" &&
    type !== "response.done" &&
    type !== "response.incomplete"
  ) {
    return null;
  }
  return readString(asRecord(event.response)?.id) ?? null;
}

function extractTurnState(
  event: Record<string, unknown>,
  headerName: string | undefined,
): string | null {
  if (!headerName || readString(event.type) !== "response.metadata") return null;
  return readHeaderValue(event.headers, headerName) || null;
}

function responseNeedsClientFollowUp(outputItems: readonly JsonObject[]): boolean {
  return outputItems.some((item) => {
    switch (readString(item.type)) {
      case "function_call":
      case "custom_tool_call":
      case "local_shell_call":
      case "shell_call":
      case "apply_patch_call":
        return true;
      default:
        return false;
    }
  });
}

function extractOutputItemDone(event: Record<string, unknown>): JsonObject | null {
  if (readString(event.type) !== "response.output_item.done") return null;
  const item = asRecord(event.item);
  return item ? cloneJsonObject(item) : null;
}

function updateOutputItemDraft(
  drafts: Map<string, JsonObject>,
  event: Record<string, unknown>,
): void {
  const type = readString(event.type);
  const itemId = readString(event.item_id);
  if (!type || !itemId) return;

  switch (type) {
    case "response.output_item.added": {
      const item = asRecord(event.item);
      if (!item) return;
      drafts.set(itemId, cloneJsonObject(item));
      return;
    }
    case "response.content_part.added":
    case "response.content_part.done": {
      const draft = ensureOutputItemDraft(drafts, itemId, "message");
      const part = asRecord(event.part);
      if (!part || readString(part.type) !== "output_text") return;
      const content = ensureDraftArray(draft, "content");
      const contentIndex = readNumber(event.content_index) ?? content.length;
      content[contentIndex] = cloneJsonObject(part);
      return;
    }
    case "response.output_text.delta": {
      const draft = ensureOutputItemDraft(drafts, itemId, "message");
      const content = ensureDraftArray(draft, "content");
      const contentIndex = readNumber(event.content_index) ?? 0;
      const existingPart = asRecord(content[contentIndex]) ?? { type: "output_text", text: "" };
      existingPart.type = "output_text";
      const currentText = readString(existingPart.text) ?? "";
      existingPart.text = `${currentText}${readString(event.delta) ?? ""}`;
      content[contentIndex] = existingPart as JsonValue;
      return;
    }
    case "response.reasoning_summary_part.added": {
      const draft = ensureOutputItemDraft(drafts, itemId, "reasoning");
      const summary = ensureDraftArray(draft, "summary");
      const summaryIndex = readNumber(event.summary_index) ?? summary.length;
      if (!asRecord(summary[summaryIndex])) {
        summary[summaryIndex] = { type: "summary_text", text: "" };
      }
      return;
    }
    case "response.reasoning_summary_text.delta": {
      const draft = ensureOutputItemDraft(drafts, itemId, "reasoning");
      const summary = ensureDraftArray(draft, "summary");
      const summaryIndex = readNumber(event.summary_index) ?? 0;
      const existingPart = asRecord(summary[summaryIndex]) ?? { type: "summary_text", text: "" };
      existingPart.type = "summary_text";
      const currentText = readString(existingPart.text) ?? "";
      existingPart.text = `${currentText}${readString(event.delta) ?? ""}`;
      summary[summaryIndex] = existingPart as JsonValue;
      return;
    }
    case "response.reasoning_summary_text.done": {
      const text = readString(event.text);
      if (text === undefined) return;
      const draft = ensureOutputItemDraft(drafts, itemId, "reasoning");
      const summary = ensureDraftArray(draft, "summary");
      const summaryIndex = readNumber(event.summary_index) ?? 0;
      summary[summaryIndex] = { type: "summary_text", text };
      return;
    }
    case "response.reasoning_summary_part.done": {
      const part = asRecord(event.part);
      if (!part || readString(part.type) !== "summary_text") return;
      const text = readString(part.text);
      if (text === undefined) return;
      const draft = ensureOutputItemDraft(drafts, itemId, "reasoning");
      const summary = ensureDraftArray(draft, "summary");
      const summaryIndex = readNumber(event.summary_index) ?? 0;
      summary[summaryIndex] = { type: "summary_text", text };
      return;
    }
    case "response.function_call_arguments.delta": {
      const draft = ensureOutputItemDraft(drafts, itemId, "function_call");
      const currentArgs = readString(draft.arguments) ?? "";
      draft.arguments = `${currentArgs}${readString(event.delta) ?? ""}`;
      return;
    }
    default:
      return;
  }
}

function ensureOutputItemDraft(
  drafts: Map<string, JsonObject>,
  itemId: string,
  defaultType: string,
): JsonObject {
  const existing = drafts.get(itemId);
  if (existing) return existing;

  const next: JsonObject = {
    id: itemId,
    type: defaultType,
  };
  drafts.set(itemId, next);
  return next;
}

function ensureDraftArray(draft: JsonObject, key: string): JsonValue[] {
  const existing = draft[key];
  if (Array.isArray(existing)) return existing;
  const next: JsonValue[] = [];
  draft[key] = next;
  return next;
}

function mergeOutputItemDraft(item: JsonObject, drafts: Map<string, JsonObject>): JsonObject {
  const itemId = readString(item.id);
  if (!itemId) return item;
  const draft = drafts.get(itemId);
  if (!draft) return item;
  return mergeJsonObjects(draft, item);
}

function mergeJsonObjects(base: JsonObject, override: JsonObject): JsonObject {
  const merged = cloneJsonObject(base);
  for (const [key, value] of Object.entries(override)) {
    if (Array.isArray(value)) {
      const baseValue = merged[key];
      merged[key] = Array.isArray(baseValue)
        ? mergeJsonArrays(baseValue, value)
        : cloneJsonValue(value as JsonValue);
      continue;
    }

    const valueRecord = asRecord(value);
    const baseRecord = asRecord(merged[key]);
    if (valueRecord && baseRecord) {
      merged[key] = mergeJsonObjects(cloneJsonObject(baseRecord), cloneJsonObject(valueRecord));
      continue;
    }

    merged[key] = cloneJsonValue(value as JsonValue);
  }
  return merged;
}

function mergeJsonArrays(base: readonly JsonValue[], override: readonly JsonValue[]): JsonValue[] {
  const length = Math.max(base.length, override.length);
  const merged: JsonValue[] = [];

  for (let i = 0; i < length; i += 1) {
    const overrideValue = override[i];
    const baseValue = base[i];
    if (overrideValue === undefined) {
      if (baseValue !== undefined) {
        merged[i] = cloneJsonValue(baseValue);
      }
      continue;
    }

    if (Array.isArray(baseValue) && Array.isArray(overrideValue)) {
      merged[i] = mergeJsonArrays(baseValue, overrideValue);
      continue;
    }

    const baseRecord = asRecord(baseValue);
    const overrideRecord = asRecord(overrideValue);
    if (baseRecord && overrideRecord) {
      merged[i] = mergeJsonObjects(cloneJsonObject(baseRecord), cloneJsonObject(overrideRecord));
      continue;
    }

    merged[i] = cloneJsonValue(overrideValue);
  }

  return merged;
}

function normalizeOutputItemForReplay(
  item: JsonObject,
  options: {
    useStoreReferences: boolean;
    stripCodexIds: boolean;
  },
): JsonObject | null {
  const id = readString(item.id);
  if (options.useStoreReferences) {
    return id ? { type: "item_reference", id } : null;
  }

  const type = readString(item.type);
  if (!type) return null;

  const normalized = (() => {
    switch (type) {
      case "message":
        return normalizeReplayMessageItem(item);
      case "reasoning":
        return normalizeReplayReasoningItem(item);
      case "function_call":
        return normalizeReplayFunctionCallItem(item);
      case "custom_tool_call":
        return normalizeReplayCustomToolCallItem(item);
      case "local_shell_call":
        return normalizeReplayLocalShellCallItem(item);
      case "shell_call":
        return normalizeReplayShellCallItem(item);
      case "apply_patch_call":
        return normalizeReplayApplyPatchCallItem(item);
      default:
        return null;
    }
  })();

  if (!normalized) return null;
  return options.stripCodexIds ? stripCodexReplayIds(normalized) : normalized;
}

function normalizeReplayMessageItem(item: JsonObject): JsonObject | null {
  const content = asJsonArray(item.content) ?? [];
  const normalizedContent = content
    .map((part) => {
      const record = asRecord(part);
      if (!record || readString(record.type) !== "output_text") return null;
      const text = readString(record.text);
      return text === undefined ? null : ({ type: "output_text", text } satisfies JsonObject);
    })
    .filter(isJsonObject);

  if (normalizedContent.length === 0) return null;

  const next: JsonObject = {
    role: "assistant",
    content: normalizedContent,
  };

  const id = readString(item.id);
  if (id) next.id = id;
  const phase = readString(item.phase);
  if (phase) next.phase = phase;
  return next;
}

function normalizeReplayReasoningItem(item: JsonObject): JsonObject | null {
  const summary = asJsonArray(item.summary) ?? [];
  const normalizedSummary = summary
    .map((part) => {
      const record = asRecord(part);
      if (!record || readString(record.type) !== "summary_text") return null;
      const text = readString(record.text);
      return text === undefined ? null : ({ type: "summary_text", text } satisfies JsonObject);
    })
    .filter(isJsonObject);

  const next: JsonObject = {
    type: "reasoning",
    summary: normalizedSummary,
  };

  const id = readString(item.id);
  if (id) next.id = id;
  const encryptedContent = readString(item.encrypted_content);
  if (encryptedContent) next.encrypted_content = encryptedContent;
  return next;
}

function normalizeReplayFunctionCallItem(item: JsonObject): JsonObject | null {
  const callId = readString(item.call_id);
  const name = readString(item.name);
  const args = readString(item.arguments);
  if (!callId || !name || args === undefined) return null;

  const next: JsonObject = {
    type: "function_call",
    call_id: callId,
    name,
    arguments: args,
  };
  const id = readString(item.id);
  if (id) next.id = id;
  return next;
}

function normalizeReplayCustomToolCallItem(item: JsonObject): JsonObject | null {
  const callId = readString(item.call_id);
  const name = readString(item.name);
  const input = readString(item.input);
  if (!callId || !name || input === undefined) return null;

  const next: JsonObject = {
    type: "custom_tool_call",
    call_id: callId,
    name,
    input,
  };
  const id = readString(item.id);
  if (id) next.id = id;
  return next;
}

function normalizeReplayLocalShellCallItem(item: JsonObject): JsonObject | null {
  const callId = readString(item.call_id);
  const id = readString(item.id);
  const action = asRecord(item.action);
  if (!callId || !id || !action) return null;

  return {
    type: "local_shell_call",
    call_id: callId,
    id,
    action: cloneJsonObject(action),
  };
}

function normalizeReplayShellCallItem(item: JsonObject): JsonObject | null {
  const callId = readString(item.call_id);
  const id = readString(item.id);
  const action = asRecord(item.action);
  if (!callId || !id || !action) return null;

  return {
    type: "shell_call",
    call_id: callId,
    id,
    status: readString(item.status) ?? "completed",
    action: cloneJsonObject(action),
  };
}

function normalizeReplayApplyPatchCallItem(item: JsonObject): JsonObject | null {
  const callId = readString(item.call_id);
  const id = readString(item.id);
  const operation = asRecord(item.operation);
  if (!callId || !id || !operation) return null;

  return {
    type: "apply_patch_call",
    call_id: callId,
    id,
    status: readString(item.status) ?? "completed",
    operation: cloneJsonObject(operation),
  };
}

function stripCodexReplayIds(item: JsonObject): JsonObject {
  const cloned = cloneJsonObject(item);
  if (!("id" in cloned)) return cloned;

  const type = readString(cloned.type);
  if (
    type === "item_reference" ||
    type === "local_shell_call" ||
    type === "shell_call" ||
    type === "computer_call"
  ) {
    return cloned;
  }

  delete cloned.id;
  return cloned;
}

function asJsonArray(value: JsonValue | undefined): JsonValue[] | null {
  return Array.isArray(value) ? value : null;
}

function cloneJsonValue(value: JsonValue): JsonValue {
  return structuredClone(value);
}

function isJsonObject(value: JsonObject | null): value is JsonObject {
  return value !== null;
}

function getRequestUrl(input: FetchInput): URL {
  if (input instanceof URL) return input;
  if (typeof input === "string") return new URL(input);
  return new URL(input.url);
}

function maybeNormalizeResponsesSseResponse(input: {
  response: Response;
  requestUrl: URL;
  method: string;
  normalizeEvent?: (event: Record<string, unknown>) => Record<string, unknown>;
}): Response {
  const { response, requestUrl, method, normalizeEvent } = input;

  if (!response.body) return response;
  if (method !== "POST" || !requestUrl.pathname.endsWith("/responses")) return response;

  const contentType = response.headers.get("content-type") ?? "";
  if (!/text\/event-stream/i.test(contentType)) return response;

  const source = response.body;
  const reader = source.getReader();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const splitter = createSseFrameSplitter();
  let sawTerminalEvent = false;
  let released = false;

  const releaseReader = () => {
    if (released) return;
    released = true;
    settleSyncResult(() => reader.releaseLock());
  };

  const failStream = (controller: ReadableStreamDefaultController<Uint8Array>, error: Error) => {
    settleSyncResult(() => signalResponsesStreamError(controller, error));
    releaseReader();
  };

  const flushFrame = (controller: ReadableStreamDefaultController<Uint8Array>, frame: string) => {
    if (frame.length === 0) return;
    const next = normalizeSseFrame(frame, normalizeEvent);
    if (TERMINAL_EVENT_TYPES.has(next.type)) {
      sawTerminalEvent = true;
    }
    controller.enqueue(encoder.encode(next.frame));
  };

  const transformed = new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (true) {
        const read = await Result.tryPromise({
          try: () => reader.read(),
          catch: captureResponsesFailure,
        });
        if (read.isErr()) {
          failStream(controller, read.error);
          return;
        }
        const { value, done } = read.value;

        let emittedFrame = false;
        const processed = Result.try({
          try: () => {
            if (done || !value) return;
            for (const frame of splitter.push(decoder.decode(value, { stream: true }))) {
              flushFrame(controller, frame);
              emittedFrame = true;
            }
          },
          catch: captureResponsesFailure,
        });
        if (processed.isErr()) {
          failStream(controller, processed.error);
          return;
        }
        if (done) break;
        if (emittedFrame) return;
      }

      const completed = Result.try({
        try: () => flushFrame(controller, splitter.rest() + decoder.decode()),
        catch: captureResponsesFailure,
      });
      if (completed.isErr()) {
        failStream(controller, completed.error);
        return;
      }

      if (!sawTerminalEvent) {
        failStream(controller, new Error("Response stream ended before a terminal response event"));
        return;
      }

      const closed = Result.try({
        try: () => {
          released = true;
          reader.releaseLock();
          controller.close();
        },
        catch: captureResponsesFailure,
      });
      if (closed.isErr()) failStream(controller, closed.error);
    },
    cancel(reason) {
      const cancelled = settleSyncResult(() => reader.cancel(reason));
      releaseReader();
      return cancelled.kind === "value" ? cancelled.value : undefined;
    },
  });

  return new Response(transformed, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function normalizeSseFrame(
  frame: string,
  normalizeEvent?: (event: Record<string, unknown>) => Record<string, unknown>,
): { readonly frame: string; readonly type: string } {
  const normalizedFrame = frame.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

  const dataLines = normalizedFrame
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart());

  if (dataLines.length === 0) {
    return { frame: `${normalizedFrame}\n\n`, type: "" };
  }

  const data = dataLines.join("\n");
  if (data.trim() === "[DONE]") {
    return { frame: "data: [DONE]\n\n", type: "" };
  }

  const decoded = Result.try({
    try: () => JSON.parse(data) as unknown,
    catch: () => undefined,
  });
  const parsed = decoded.match({ ok: (value) => value, err: () => undefined });
  if (parsed === undefined) return { frame: `${normalizedFrame}\n\n`, type: "" };

  const event = asRecord(parsed);
  if (!event) {
    return { frame: `${normalizedFrame}\n\n`, type: "" };
  }

  const normalized = projectResponsesEvent(normalizeResponsesEvent(event, normalizeEvent));
  return {
    frame: `data: ${JSON.stringify(normalized.record)}\n\n`,
    type: normalized.type,
  };
}

function normalizeResponsesEvent(
  event: Record<string, unknown>,
  normalizeEvent: ((event: Record<string, unknown>) => Record<string, unknown>) | undefined,
): Record<string, unknown> {
  const normalized = normalizeEvent ? normalizeEvent(event) : event;
  const withResponseFailureHandled = normalizeResponsesFailureEvent(normalized);
  return normalizeErrorEventShape(withResponseFailureHandled);
}

type ProjectedResponsesEvent = {
  readonly record: Record<string, unknown>;
  readonly type: string;
};

function projectResponsesEvent(record: Record<string, unknown>): ProjectedResponsesEvent {
  return {
    record,
    type: typeof record.type === "string" ? record.type : "",
  };
}

function normalizeResponsesFailureEvent(event: Record<string, unknown>): Record<string, unknown> {
  const type = readString(event.type);
  if (!type) return event;

  const response = asRecord(event.response);
  const responseStatus = readString(response?.status);
  const responseError = asRecord(response?.error) ?? asRecord(event.error);

  const isTerminalType =
    type === "response.completed" || type === "response.incomplete" || type === "response.done";
  const shouldConvertToError =
    type === "response.failed" ||
    (responseStatus === "failed" && (isTerminalType || type === "response.failed")) ||
    (isTerminalType && responseError !== null);

  if (!shouldConvertToError) return event;

  const fallback =
    responseStatus && responseStatus.length > 0
      ? `Responses request failed (status=${responseStatus})`
      : "Responses request failed";

  const details = extractErrorDetails(responseError, fallback);

  return {
    type: "error",
    sequence_number: readNumber(event.sequence_number) ?? 0,
    error: {
      type: details.type,
      code: details.code,
      message: details.message,
      param: details.param,
    },
  };
}

function normalizeErrorEventShape(event: Record<string, unknown>): Record<string, unknown> {
  if (readString(event.type) !== "error") return event;

  const nested = asRecord(event.error);
  const message =
    readString(nested?.message) ?? readString(event.message) ?? "Response stream error";
  const code = readString(nested?.code) ?? readString(event.code) ?? "response_error";
  const errorType = readString(nested?.type) ?? code;
  const param = readString(nested?.param) ?? readString(event.param) ?? null;

  return {
    type: "error",
    sequence_number: readNumber(event.sequence_number) ?? 0,
    error: {
      type: errorType,
      code,
      message,
      param,
    },
  };
}

function readErrorEvent(event: Record<string, unknown>) {
  const error = asRecord(event.error);
  return {
    message: readString(error?.message) ?? "",
    details: { code: readString(error?.code), param: readString(error?.param) },
  };
}

function isPreOutputMetadataEvent(type: string): boolean {
  return (
    type === "response.created" || type === "response.in_progress" || type === "response.metadata"
  );
}

function extractErrorDetails(
  errorLike: Record<string, unknown> | null,
  fallbackMessage: string,
): {
  message: string;
  code: string;
  type: string;
  param: string | null;
} {
  const message = readString(errorLike?.message) ?? fallbackMessage;
  const code = readString(errorLike?.code) ?? "response_failed";
  const type = readString(errorLike?.type) ?? code;
  const param = readString(errorLike?.param) ?? null;

  return {
    message,
    code,
    type,
    param,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function createSseFrameSplitter(): { push(text: string): string[]; rest(): string } {
  const delimiter = /\r\n\r\n|\n\n|\r\r/g;
  const searched: string[] = [];
  // The last characters can be the start of a delimiter that the next chunk completes.
  let open = "";

  return {
    push(text) {
      const frames: string[] = [];
      open += text;
      let start = 0;
      for (const match of open.matchAll(delimiter)) {
        frames.push(searched.join("") + open.slice(start, match.index));
        searched.length = 0;
        start = match.index + match[0].length;
      }
      const end = Math.max(start, open.length - 3);
      searched.push(open.slice(start, end));
      open = open.slice(end);
      return frames;
    },
    rest: () => searched.join("") + open,
  };
}

function getRequestMethod(input: FetchInput, init?: FetchInit): string {
  const method = init?.method ?? (input instanceof Request ? input.method : undefined) ?? "GET";
  return method.toUpperCase();
}

function normalizeHeaders(headers: RequestInit["headers"] | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headers) return result;

  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      result[key.toLowerCase()] = value;
    });
    return result;
  }

  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      if (typeof key === "string" && value != null) {
        result[key.toLowerCase()] = String(value);
      }
    }
    return result;
  }

  for (const [key, value] of Object.entries(headers)) {
    if (value != null) {
      result[key.toLowerCase()] = String(value);
    }
  }

  return result;
}

function getRequestHeaders(input: FetchInput, init?: FetchInit): Record<string, string> {
  const base = input instanceof Request ? normalizeHeaders(input.headers) : {};
  const override = normalizeHeaders(init?.headers);
  return {
    ...base,
    ...override,
  };
}

function readHeaderValue(headers: unknown, name: string): string | undefined {
  const lowerName = name.toLowerCase();
  for (const [key, value] of Object.entries(asRecord(headers) ?? {})) {
    if (key.toLowerCase() !== lowerName) continue;
    return Array.isArray(value)
      ? value.find((entry) => typeof entry === "string")
      : readString(value);
  }
  return undefined;
}

async function decodeRequestBody(input: FetchInput, init?: FetchInit): Promise<string | undefined> {
  const body = init?.body;
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body));

  if (input instanceof Request) {
    const captured = await Result.tryPromise({
      try: () => input.clone().text(),
      catch: () => undefined,
    });
    return captured.match({ ok: (value) => value, err: () => undefined });
  }

  return undefined;
}

function webSocketFrameBytes(event: Event): number {
  const data: unknown = event instanceof MessageEvent ? event.data : null;
  if (typeof data === "string") return new TextEncoder().encode(data).byteLength;
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) return data.byteLength;
  if (data instanceof Blob) return data.size;
  return 16 * 1024 * 1024;
}

async function decodeWebSocketData(event: Event): Promise<string | null> {
  if (!(event instanceof MessageEvent)) return null;

  const data = event.data;
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(new Uint8Array(data));
  }
  if (ArrayBuffer.isView(data)) {
    const view = data as ArrayBufferView;
    return new TextDecoder().decode(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
  }
  if (data && typeof data === "object" && "arrayBuffer" in data) {
    const blobLike = data as { arrayBuffer: () => Promise<ArrayBuffer> };
    const arrayBuffer = await blobLike.arrayBuffer();
    return new TextDecoder().decode(new Uint8Array(arrayBuffer));
  }

  return null;
}

function extractWebSocketError(event: Event): Error {
  return new Error(
    event instanceof ErrorEvent && event.message ? event.message : "WebSocket error",
  );
}
