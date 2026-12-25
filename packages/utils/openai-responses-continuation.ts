import { isDeepStrictEqual } from "node:util";

const CONTINUATION_CACHE_TTL_MS = 30 * 60 * 1000;

type WireValue = object | string | number | boolean | null;

export type ResponsesContinuationRequest = {
  readonly input?: WireValue;
  readonly previous_response_id?: WireValue;
  readonly conversation?: WireValue;
  readonly client_metadata?: WireValue;
};

export type ResponsesContinuationReason =
  | "no_continuation_state"
  | "existing_previous_response_id"
  | "existing_conversation"
  | "missing_input"
  | "request_shape_changed"
  | "not_prefix_extension"
  | "incremental_replay";

export type ResponsesContinuationPolicy = {
  /**
   * `cache-first` reports an empty cache before it looks at the request, and compares the input even when
   * the entry has no ids left. `request-first` does the opposite. Only the reported reason differs.
   */
  readonly reasonOrder: "cache-first" | "request-first";
  /** Whether a request that names a server conversation goes out unchanged. */
  readonly conversations: "respected" | "ignored";
  readonly now?: () => number;
};

export type PreparedResponsesRequest<Request> = {
  payload: Request;
  optimizationEnabled: boolean;
  optimizationReason: ResponsesContinuationReason;
  turnState: string | null;
};

type ContinuationEntry = {
  settings: object;
  prefix: readonly WireValue[];
  responseId: string | null;
  turnState: string | null;
  match: "extension" | "exact";
  createdAt: number;
};

/** The last response on the reusable connection, which the next request can extend. */
export class ResponsesContinuation<Request extends ResponsesContinuationRequest> {
  private entry: ContinuationEntry | undefined;
  private connectionId: number | undefined;

  constructor(private readonly policy: ResponsesContinuationPolicy) {}

  prepare(request: Request): PreparedResponsesRequest<Request> {
    const entry = this.takeEntry();
    const cacheFirst = this.policy.reasonOrder === "cache-first";
    const payload = structuredClone(request);
    const unchanged = (
      optimizationReason: ResponsesContinuationReason,
      turnState: string | null = null,
    ) => ({ payload, optimizationEnabled: false, optimizationReason, turnState });

    if (cacheFirst && !entry) return unchanged("no_continuation_state");
    if (request.previous_response_id != null) return unchanged("existing_previous_response_id");
    if (this.policy.conversations === "respected" && request.conversation != null)
      return unchanged("existing_conversation");
    const input = request.input;
    if (!Array.isArray(input)) return unchanged("missing_input");
    if (!entry) return unchanged("no_continuation_state");
    if (!cacheFirst && !entry.responseId && !entry.turnState)
      return unchanged("no_continuation_state");

    const extendsPrefix = input.length > entry.prefix.length;
    if (
      extendsPrefix !== (entry.match === "extension") ||
      !matchesJson(input.slice(0, entry.prefix.length), entry.prefix)
    )
      return unchanged("not_prefix_extension");
    if (!entry.responseId) return unchanged("no_continuation_state", entry.turnState);
    if (!matchesJson(requestSettings(request), entry.settings))
      return unchanged("request_shape_changed", entry.turnState);
    return {
      payload: {
        ...payload,
        previous_response_id: entry.responseId,
        input: structuredClone(input.slice(entry.prefix.length)),
      },
      optimizationEnabled: true,
      optimizationReason: "incremental_replay",
      turnState: entry.turnState,
    };
  }

  store(input: {
    request: Request;
    responseId: string;
    replayInput: readonly WireValue[];
    needsClientFollowUp: boolean;
    turnState: string | null;
  }): void {
    this.remember(input.request, input.replayInput, {
      responseId: input.responseId,
      turnState: input.needsClientFollowUp ? input.turnState : null,
      match: "extension",
    });
  }

  retainTurnStateRetry(request: Request, turnState: string | null): void {
    this.entry = undefined;
    if (!turnState) return;
    this.remember(request, [], { responseId: null, turnState, match: "exact" });
  }

  /** The server keeps response ids for one connection, but turn state survives a reconnect. */
  useConnection(connectionId: number): void {
    if (this.connectionId === connectionId) return;
    this.connectionId = connectionId;
    this.invalidateResponseIds();
  }

  invalidateResponseIds(): void {
    if (this.entry) this.entry.responseId = null;
  }

  clear(): void {
    this.entry = undefined;
  }

  // Submission consumes the previous state, so an interrupted request cannot reuse a stale chain.
  private takeEntry(): ContinuationEntry | undefined {
    const entry = this.entry;
    this.entry = undefined;
    if (!entry || this.now() - entry.createdAt <= CONTINUATION_CACHE_TTL_MS) return entry;
    return entry.turnState ? { ...entry, responseId: null } : undefined;
  }

  private remember(
    request: Request,
    replayInput: readonly WireValue[],
    identity: Pick<ContinuationEntry, "responseId" | "turnState" | "match">,
  ): void {
    this.entry = undefined;
    if (!Array.isArray(request.input)) return;
    const prefix = [...request.input, ...replayInput];
    if (prefix.length === 0 && identity.match === "extension") return;
    this.entry = {
      ...identity,
      settings: toJson(requestSettings(request)),
      prefix: toJson(prefix),
      createdAt: this.now(),
    };
  }

  private now(): number {
    return (this.policy.now ?? Date.now)();
  }
}

/** One request on a connection, with the state that decides whether and how it can be sent again. */
export class ResponsesTurn<Request extends ResponsesContinuationRequest> {
  readonly prepared: PreparedResponsesRequest<Request>;
  turnState: string | null;
  /** Set once the caller saw an event. Sending the request again would then repeat output. */
  exposed = false;
  private retried = false;

  constructor(
    private readonly continuation: ResponsesContinuation<Request>,
    readonly request: Request,
    private readonly turnStateKey?: string,
  ) {
    const prepared = continuation.prepare(request);
    this.turnState = prepared.turnState;
    this.prepared = { ...prepared, payload: this.withTurnState(prepared.payload) };
  }

  /** Returns the full request once, after the server rejected the previous response id. */
  takeFullInputRetry(): Request | undefined {
    if (!this.prepared.optimizationEnabled || this.retried || this.exposed) return undefined;
    this.retried = true;
    return this.withTurnState(this.request);
  }

  complete(response: {
    responseId: string;
    replayInput: readonly WireValue[];
    needsClientFollowUp: boolean;
  }): void {
    this.continuation.store({ request: this.request, turnState: this.turnState, ...response });
  }

  fail(): void {
    this.continuation.retainTurnStateRetry(this.request, this.turnState);
  }

  private withTurnState(request: Request): Request {
    if (!this.turnStateKey || !this.turnState) return request;
    const metadata = request.client_metadata;
    return {
      ...request,
      client_metadata: {
        ...(typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {}),
        [this.turnStateKey]: this.turnState,
      },
    };
  }
}

export function isPreviousResponseNotFoundError(error: {
  readonly message: string;
  readonly details?: { readonly code?: string | null; readonly param?: string | null };
}): boolean {
  const message = error.message.toLowerCase();
  return (
    error.details?.code === "previous_response_not_found" ||
    error.details?.param === "previous_response_id" ||
    (message.includes("previous response") && message.includes("not found"))
  );
}

function requestSettings(request: ResponsesContinuationRequest): object {
  const { input: _input, previous_response_id: _previousResponseId, ...settings } = request;
  return settings;
}

function matchesJson(value: object, stored: object): boolean {
  return isDeepStrictEqual(toJson(value), stored);
}

/** Drops what the wire does not carry, such as undefined fields. */
function toJson<Value extends object>(value: Value): Value {
  return JSON.parse(JSON.stringify(value));
}
