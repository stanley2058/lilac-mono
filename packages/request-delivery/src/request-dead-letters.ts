import {
  decodeLilacMessageForTopic,
  managedRedisPhysicalGroup,
  type RawMessageDecodeOutcome,
  type EventDeadLetterRecord,
} from "@stanley2058/lilac-event-bus";
import { formatTaggedErrorForLog } from "@stanley2058/lilac-utils";
import { Result, type Result as ResultType } from "better-result";

import type { RequestDeliveryCoordinator } from "./coordinator";
import type {
  CoreAcceptedRequestWork,
  CorePreparedRequestEnvelope,
  CoreRequestOutputMetadata,
} from "./core-integration";
import type { SqliteRequestDeliveryStore } from "./sqlite-store";
import { RequestDeliverySqliteFailure, type PreparedRequestDelivery } from "./types";

/** Tells the requester that the request failed, and ends its record. */
export type EndDeadLetteredRequest = (
  record: PreparedRequestDelivery<CorePreparedRequestEnvelope>,
  streamId: string,
) => Promise<ResultType<void, Error>>;

export type RequestDeadLetters = {
  attach(end: EndDeadLetteredRequest): void;
  /** Runs before the bus stores the dead letter, and again if Core ends in between. An error keeps the entry. */
  settle(
    record: EventDeadLetterRecord,
    entry?: RawMessageDecodeOutcome,
  ): Promise<ResultType<void, Error>>;
};

/** Ends the requests whose entries the bus stops delivering to the agent runner. */
export function createRequestDeadLetters(input: {
  readonly store: Pick<
    SqliteRequestDeliveryStore<
      CorePreparedRequestEnvelope,
      CoreAcceptedRequestWork,
      CoreRequestOutputMetadata
    >,
    "findByPublication" | "load" | "recordPublication"
  >;
  readonly coordinator: Pick<
    RequestDeliveryCoordinator<
      CorePreparedRequestEnvelope,
      CoreAcceptedRequestWork,
      CoreRequestOutputMetadata
    >,
    "observeTransportCommit"
  >;
  readonly runnerSubscriptionId: string;
  readonly logger: {
    error(message: string, context: Readonly<Record<string, unknown>>): void;
  };
}): RequestDeadLetters {
  const runnerGroup = managedRedisPhysicalGroup("work", input.runnerSubscriptionId);
  const runner = Promise.withResolvers<EndDeadLetteredRequest>();
  // A lost lease brings the same entry back while the first call still reports it.
  const settling = new Map<string, Promise<ResultType<void, Error>>>();

  // Redis may have accepted the request while neither producer nor runner could record its cursor.
  // Bind that cursor before reporting the failure so another attempt can finish it after a restart.
  function findPublication(
    streamId: string,
    entry?: RawMessageDecodeOutcome,
  ): ReturnType<typeof input.store.findByPublication> {
    const found = input.store.findByPublication(streamId);
    if (found.isErr()) return found;
    if (found.value || !entry || entry.id !== streamId || "_tag" in entry) return found;
    const decoded = decodeLilacMessageForTopic(entry, "cmd.request");
    if (decoded.isErr()) return found;
    const request = decoded.value;
    const { requestDeliveryId } = request.data;
    const loaded = input.store.load(requestDeliveryId);
    if (loaded.isErr())
      return loaded.error._tag === "RequestDeliveryNotFound" ? found : Result.err(loaded.error);
    const record = loaded.value;
    if (
      record.state !== "prepared" ||
      record.publication ||
      record.requestId !== request.headers?.request_id ||
      record.envelope.data.requestDeliveryId !== requestDeliveryId ||
      record.envelope.headers.session_id !== request.headers?.session_id ||
      record.envelope.headers.request_client !== request.headers?.request_client
    )
      return found;
    return input.store.recordPublication({ requestDeliveryId, streamId, recordedAt: request.ts });
  }

  async function settleRequest(
    streamId: string,
    entry?: RawMessageDecodeOutcome,
  ): Promise<ResultType<void, Error>> {
    const found = findPublication(streamId, entry);
    if (found.isErr()) {
      input.logger.error("Could not resolve a dead-lettered request", {
        streamId,
        ...formatTaggedErrorForLog(found.error),
      });
      // Another attempt cannot read a damaged record either. The maintenance ends it.
      if (RequestDeliverySqliteFailure.is(found.error)) return Result.err(found.error);
      return Result.ok(undefined);
    }
    const record = found.value;
    if (!record) return Result.ok(undefined);
    if (record.state === "prepared") {
      const ended = await (await runner.promise)(record, streamId);
      if (ended.isErr()) return ended;
    }
    const observed = input.coordinator.observeTransportCommit(record.requestDeliveryId, streamId);
    if (observed.isErr()) {
      input.logger.error("Could not record the end of a dead-lettered request", {
        requestDeliveryId: record.requestDeliveryId,
        ...formatTaggedErrorForLog(observed.error),
      });
    }
    return Result.ok(undefined);
  }

  return {
    attach: runner.resolve,
    settle({ source, delivery }, entry) {
      if (source.topic !== "cmd.request" || delivery.kind !== "managed-v2")
        return Promise.resolve(Result.ok(undefined));
      if (delivery.physicalGroup !== runnerGroup) return Promise.resolve(Result.ok(undefined));
      const current = settling.get(source.cursor);
      if (current) return current;
      const settled = settleRequest(source.cursor, entry).finally(() =>
        settling.delete(source.cursor),
      );
      settling.set(source.cursor, settled);
      return settled;
    },
  };
}
