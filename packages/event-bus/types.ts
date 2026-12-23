export type Topic = string;

/** Opaque. In the Redis Streams transport this is the stream entry id (e.g. `1736973100000-0`). */
export type Cursor = string;

export type Offset = { type: "begin" } | { type: "now" } | { type: "cursor"; cursor: Cursor };

export type Mode = "work" | "fanout" | "tail";

export type DecodedMessage<TData = unknown> = {
  topic: Topic;
  id: string;
  type: string;
  ts: number;
  key?: string;
  headers?: Record<string, string>;
  data: TData;
};

export type RedisWireKnownField = "type" | "ts" | "data" | "headers" | "key";

/**
 * This intentionally records no string content. Redis values can contain managed binary payloads,
 * data URLs, credentials, or other opaque application data even when the entry is malformed.
 */
export type RedisWireValueEvidence =
  | {
      kind: "string";
      path: string;
      role: "entry" | "field-name" | "field-value";
      field?: RedisWireKnownField;
      valueKind:
        | "empty"
        | "known-field-name"
        | "unknown-field-name"
        | "data-url"
        | "base64"
        | "managed-binary-field"
        | "structured"
        | "text";
      charLength: number;
    }
  | {
      kind: "non-string";
      path: string;
      role: "entry" | "field-name" | "field-value";
      field?: RedisWireKnownField;
      valueType:
        | "array"
        | "bigint"
        | "boolean"
        | "function"
        | "null"
        | "number"
        | "object"
        | "symbol"
        | "undefined";
    };

export type RedisMessageDecodeIssue =
  | {
      field: "entry";
      reason: "fields_not_array" | "odd_field_count" | "non_string_field";
      index?: number;
    }
  | { field: "type"; reason: "missing" | "empty" }
  | { field: "ts"; reason: "missing" | "invalid_number" }
  | { field: "data"; reason: "missing" | "invalid_superjson" }
  | { field: "headers"; reason: "invalid_superjson" | "not_string_record" };

/** Evidence belongs in controlled recovery/dead-letter handling, not ordinary logs. */
export type RedisMessageDecodeFailure = {
  _tag: "RedisMessageDecodeFailure";
  topic: Topic;
  id: string;
  /** Absent; declared only so legacy raw-inspection callsites can narrow without a flag day. */
  type?: never;
  data?: never;
  error: {
    source: {
      transport: "redis-streams";
      streamKey: string;
      topic: Topic;
      messageId: string;
    };
    issues: readonly RedisMessageDecodeIssue[];
    evidence: {
      fields: readonly RedisWireValueEvidence[];
      omittedValueCount: number;
    };
  };
};

export type Message<TData = unknown> = DecodedMessage<TData>;

export type RawMessageDecodeOutcome = Message<unknown> | RedisMessageDecodeFailure;

/** Redis assigns `id` and `ts`. */
export type PublishMessage<TData> = Omit<DecodedMessage<TData>, "id" | "ts">;

export type PublishOptions = {
  topic: Topic;
  type: string;
  key?: string;
  headers?: Record<string, string>;
};

/** A finite Redis lease fencing one request publication producer. */
export type RequestPublicationClaim = {
  readonly requestDeliveryId: string;
  readonly token: string;
};

export type RequestPublicationClaimAcquisition =
  | { readonly status: "acquired"; readonly claim: RequestPublicationClaim }
  | { readonly status: "contended" };

export type RawClaimedRequestPublishOutcome =
  | { readonly status: "published"; readonly receipt: PublishReceipt }
  | { readonly status: "fenced" };

export type RequestPublicationConfirmation = "absent" | "confirmed" | "fenced" | "mismatch";

export type RequestPublicationClaimAbandonment =
  | "abandoned"
  | "absent"
  | "fenced"
  | "marker-present";

export type PublishReceipt = {
  readonly id: string;
  readonly cursor: Cursor;
  /** True when request publication observed the stream entry created by an earlier attempt. */
  readonly duplicate?: boolean;
  /** Conservative absolute expiry for a sliding output replay stream. */
  readonly replayDeadline?: number;
};

export type OutputStreamExpiry =
  | { readonly kind: "present"; readonly expiresAt: number }
  | { readonly kind: "absent" };

/** Raw transport result when the stream exists but its expiry cannot be established. */
export type RawOutputStreamExpiry =
  | OutputStreamExpiry
  | {
      readonly kind: "uncertain";
      readonly reason: "stream-has-no-expiry" | "invalid-transport-response";
    };

export type SubscriptionWaitOptions = {
  maxWaitMs?: number;
};

export type BatchOptions = SubscriptionWaitOptions & {
  maxMessages?: number;
};

export type WorkOrFanoutSubscriptionOptions = {
  /**
   * `work`: competing consumers (queue semantics).
   * `fanout`: each subscriptionId receives all events.
   */
  mode: "work" | "fanout";
  /** Consumer group identifier (durable). */
  subscriptionId: string;
  /** Replay retained history when creating a group. Existing groups keep their frontier. Defaults to latest. */
  startFrom?: "beginning" | "latest";
  consumerId?: string;
  /** Destroy this consumer group when the subscription stops. */
  ephemeral?: boolean;
  /**
   * Hand out each entry only once every older one is settled or parked. An entry that waits for a
   * retry therefore holds back all newer ones. Only for a group with one reader, because a reader
   * takes over at its start what others hold.
   */
  ordered?: boolean;
  batch?: SubscriptionWaitOptions;
};

export type TailSubscriptionOptions = {
  mode: "tail";
  offset?: Offset;
  batch?: BatchOptions;
};

export type SubscriptionOptions = WorkOrFanoutSubscriptionOptions | TailSubscriptionOptions;

export type FetchOptions = {
  offset: Offset;
  limit?: number;
};
