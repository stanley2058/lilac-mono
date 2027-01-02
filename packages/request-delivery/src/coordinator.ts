import { OperationAndCleanupFailed } from "@stanley2058/lilac-utils/error-capture";
import type {
  BlobHandleV1,
  BlobRefV1,
  BlobResolveError,
  BlobStore,
} from "@stanley2058/lilac-blob-storage";
import { Result, type Result as ResultType } from "better-result";

import {
  SqliteRequestDeliveryStore,
  type AcceptedRecoveryRow,
  type PreparedRecoveryRow,
} from "./sqlite-store";
import {
  REQUEST_DELIVERY_RECEIPT_RETENTION_MS,
  REQUEST_DELIVERY_RESOLVE_TIMEOUT_MS,
  type RequestDeliveryCodecFailure,
  RequestDeliveryDeleteFailed,
  RequestDeliveryPublicationFenceRejected,
  RequestDeliveryResolutionFailed,
  type AcceptedRequestDelivery,
  type PreparedRequestDelivery,
  type PrepareAndPublishOutcome,
  type RequestDeliveryAdmission,
  type RequestDeliveryHandleOutcome,
  type RequestDeliveryMaintenanceSummary,
  type RequestDeliveryPublisher,
  type RequestPublicationClaim,
  type RequestDeliveryRecord,
  type RequestDeliveryStoreError,
  type RequestDeliveryTakeover,
  type RequestDeliveryTerminalOutcome,
  type RequestDeliveryTerminalizeResult,
  type RequestOutputLifecycle,
  type RequestOutputLifecycleRegistrar,
} from "./types";

type RequestToPublish<TEnvelope> = {
  readonly requestDeliveryId: string;
  readonly requestId: string;
  readonly envelope: TEnvelope;
  readonly inputHandles: readonly BlobHandleV1[];
  readonly takesOver?: RequestDeliveryTakeover;
  readonly inputMessageKeys?: readonly string[];
};

type PublicationRecoveryOptions = {
  readonly limit?: number;
  readonly claimWait?: PublicationClaimWait;
  readonly unpublishedOnly?: boolean;
  /** With `unpublishedOnly`, also checks the published requests that no runner took for this long. */
  readonly recheckPublishedAfterMs?: number;
  readonly signal?: AbortSignal;
};

export type PreparedPublicationRecoverySummary = {
  readonly published: number;
  readonly alreadyPublished: number;
  readonly ambiguous: number;
  readonly terminalized: number;
  readonly failures: readonly Error[];
};

/** A process that dies while it publishes leaves its claim behind until the claim expires. */
export type PublicationClaimWait = {
  readonly timeoutMs: number;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly onWait?: (contendedCount: number) => void;
};

export type AcceptedRequestRecoveryFailure = {
  readonly requestDeliveryId: string;
  readonly error: Error;
};

/** Failed records stay accepted, so the next recovery pass retries them. */
export type AcceptedRequestRecoverySummary = {
  readonly resumed: number;
  readonly terminalized: number;
  readonly failures: readonly AcceptedRequestRecoveryFailure[];
};

export type RequestDeliveryActivity = {
  requestStarted(requestDeliveryId: string): void;
  requestSettled(requestDeliveryId: string): void;
};

export type RequestDeliveryCoordinatorOptions<TEnvelope, TWork, TOutputMetadata> = {
  readonly store: SqliteRequestDeliveryStore<TEnvelope, TWork, TOutputMetadata>;
  readonly blobStore: Pick<BlobStore, "resolve" | "delete">;
  readonly admission: RequestDeliveryAdmission<TEnvelope, TWork>;
  /** Requests of one session are published in the order in which they were prepared. */
  readonly sessionOf?: (envelope: TEnvelope) => string;
  readonly now?: () => number;
  readonly isResolveTimeout?: (error: BlobResolveError) => boolean;
  readonly logger?: RequestDeliveryLogger;
  readonly activity?: RequestDeliveryActivity;
  readonly inputBlobRetained?: (objectId: string) => ResultType<boolean, Error>;
};

export type RequestDeliveryLogger = {
  debug(message: string, context: Readonly<Record<string, string | number | boolean>>): void;
  error(message: string, context: Readonly<Record<string, string | number | boolean>>): void;
};

function taggedErrorName(error: Error): string {
  return error.name;
}

const PUBLICATION_CLAIM_POLL_MS = 500;

function isContendedClaim(error: Error | undefined): boolean {
  return (
    error instanceof RequestDeliveryPublicationFenceRejected &&
    error.stage === "claim" &&
    error.outcome === "contended"
  );
}

function defaultIsResolveTimeout(error: BlobResolveError): boolean {
  return taggedErrorName(error).toLowerCase().includes("timeout");
}

function ownedInputObjectIds<TEnvelope, TWork>(
  record: RequestDeliveryRecord<TEnvelope, TWork>,
): readonly string[] {
  if (record.state === "prepared") return record.inputHandles.map(({ objectId }) => objectId);
  if (record.state === "accepted") return record.inputReferences.map(({ objectId }) => objectId);
  return record.inputCleanupPending.map(({ blob }) => blob.objectId);
}

export class RequestDeliveryCoordinator<
  TEnvelope,
  TWork,
  TOutputMetadata,
> implements RequestOutputLifecycleRegistrar<TOutputMetadata> {
  readonly #store: SqliteRequestDeliveryStore<TEnvelope, TWork, TOutputMetadata>;
  readonly #blobStore: Pick<BlobStore, "resolve" | "delete">;
  readonly #admission: RequestDeliveryAdmission<TEnvelope, TWork>;
  readonly #sessionOf?: (envelope: TEnvelope) => string;
  readonly #sessionPublications = new Map<string, Promise<void>>();
  readonly #inIntake = new Map<string, number>();
  readonly #now: () => number;
  readonly #isResolveTimeout: (error: BlobResolveError) => boolean;
  readonly #logger?: RequestDeliveryLogger;
  readonly #activity?: RequestDeliveryActivity;
  readonly #inputBlobRetained?: (objectId: string) => ResultType<boolean, Error>;
  /** Maintenance keeps the ended records meanwhile, because a publication reads its record again. */
  #runningPublications = 0;

  constructor(options: RequestDeliveryCoordinatorOptions<TEnvelope, TWork, TOutputMetadata>) {
    this.#store = options.store;
    this.#blobStore = options.blobStore;
    this.#admission = options.admission;
    this.#sessionOf = options.sessionOf;
    this.#now = options.now ?? Date.now;
    this.#isResolveTimeout = options.isResolveTimeout ?? defaultIsResolveTimeout;
    this.#logger = options.logger;
    this.#activity = options.activity;
    this.#inputBlobRetained = options.inputBlobRetained;
  }

  /**
   * Repeating the ID of a published request publishes nothing and returns `already-published`, or
   * `ambiguous` if Redis does not answer or another call holds the claim. Both have the record of the
   * first call, whose state tells whether the request ended. The envelope can differ: the first one counts, and blobs that only the
   * repeat has are deleted. This holds until `REQUEST_DELIVERY_RECEIPT_RETENTION_MS` after the end.
   * A different envelope for a request that is not published yet is a `RequestDeliveryConflict`.
   */
  prepareAndPublish(
    input: RequestToPublish<TEnvelope>,
    publisher: RequestDeliveryPublisher<TEnvelope>,
  ): Promise<ResultType<PrepareAndPublishOutcome<TEnvelope, TWork>, RequestDeliveryStoreError>> {
    return this.#keepingEndedRecords(() => this.#prepareAndPublish(input, publisher));
  }

  /** `publish` must read its records only after this call. */
  #keepingEndedRecords<T>(publish: () => Promise<T>): Promise<T> {
    this.#runningPublications += 1;
    return publish().finally(() => {
      this.#runningPublications -= 1;
    });
  }

  async #prepareAndPublish(
    input: RequestToPublish<TEnvelope>,
    publisher: RequestDeliveryPublisher<TEnvelope>,
  ): Promise<ResultType<PrepareAndPublishOutcome<TEnvelope, TWork>, RequestDeliveryStoreError>> {
    const prepared = this.#store.prepare({ ...input, createdAt: this.#now() });
    if (prepared.isErr()) return this.#settleFailedPreparation(input, prepared.error, publisher);
    const { ended } = prepared.value;
    if (ended) {
      this.#activity?.requestSettled(ended.requestDeliveryId);
      await this.#deleteInputTargets(ended);
    }
    return this.#publishAfterEarlier(prepared.value.record, publisher);
  }

  async #settleFailedPreparation(
    input: {
      readonly requestDeliveryId: string;
      readonly inputHandles: readonly BlobHandleV1[];
    },
    prepareError: RequestDeliveryStoreError,
    publisher: RequestDeliveryPublisher<TEnvelope>,
  ): Promise<ResultType<PrepareAndPublishOutcome<TEnvelope, TWork>, RequestDeliveryStoreError>> {
    const existing = this.#store.load(input.requestDeliveryId);
    if (existing.isErr()) {
      if (existing.error.name !== "RequestDeliveryNotFound") return Result.err(prepareError);
      const cleanupFailures = await this.#deleteUnownedHandles({
        handles: input.inputHandles,
      });
      if (cleanupFailures.length === 0) return Result.err(prepareError);
      return Result.err(
        new OperationAndCleanupFailed({
          message: "Request preparation failed and one or more input handles could not be deleted",
        }),
      );
    }
    await this.#deleteHandlesOfRepeat(existing.value, input.inputHandles);
    if (!existing.value.publication) return Result.err(prepareError);
    return this.#publishPrepared(existing.value, publisher);
  }

  /** A producer that composes its request again uploads new blobs, which no record will own. */
  async #deleteHandlesOfRepeat(
    record: RequestDeliveryRecord<TEnvelope, TWork>,
    handles: readonly BlobHandleV1[],
  ): Promise<void> {
    const owned = new Set(ownedInputObjectIds(record));
    for (const handle of handles) {
      if (owned.has(handle.objectId)) continue;
      (await this.#deleteInputBlob(handle)).match({
        ok: () => undefined,
        err: (error) =>
          this.#logger?.error("input blob of a repeated request was not deleted", {
            requestDeliveryId: record.requestDeliveryId,
            objectId: handle.objectId,
            errorClass: taggedErrorName(error),
          }),
      });
    }
  }

  #sessionKey(record: PreparedRequestDelivery<TEnvelope>): string {
    return this.#sessionOf?.(record.envelope) ?? record.requestDeliveryId;
  }

  async #inSession<T>(
    record: PreparedRequestDelivery<TEnvelope>,
    publish: () => Promise<T>,
  ): Promise<T> {
    const session = this.#sessionKey(record);
    const previous = this.#sessionPublications.get(session);
    const finished = Promise.withResolvers<void>();
    this.#sessionPublications.set(session, finished.promise);
    await previous;
    return await publish().finally(() => {
      if (this.#sessionPublications.get(session) === finished.promise) {
        this.#sessionPublications.delete(session);
      }
      finished.resolve();
    });
  }

  /** Leaves the record to the next recovery pass while an earlier request of its session is unpublished. */
  async #publishAfterEarlier(
    record: PreparedRequestDelivery<TEnvelope>,
    publisher: RequestDeliveryPublisher<TEnvelope>,
  ): Promise<ResultType<PrepareAndPublishOutcome<TEnvelope, TWork>, RequestDeliveryStoreError>> {
    if (record.publication) return this.#publishPrepared(record, publisher);
    return this.#inSession(record, async () => {
      const waits = this.#earlierIsUnpublished(record);
      if (waits.isErr()) return Result.err(waits.error);
      if (!waits.value) return this.#publishPrepared(record, publisher);
      return Result.ok({
        status: "ambiguous",
        record,
        publicationError: new RequestDeliveryPublicationFenceRejected({
          stage: "claim",
          outcome: "earlier-request-unpublished",
          message: "An earlier request of the session is not published yet",
        }),
      });
    });
  }

  #earlierIsUnpublished(
    record: PreparedRequestDelivery<TEnvelope>,
  ): ResultType<boolean, RequestDeliveryStoreError> {
    return this.#store
      .listPreparedForPublication({
        limit: 1_000,
        unpublishedOnly: true,
        beforeUnpublishedId: record.requestDeliveryId,
      })
      .map((rows) => {
        const session = this.#sessionKey(record);
        return rows.some((row) =>
          row.record.match({
            ok: (earlier) => this.#sessionKey(earlier) === session,
            err: () => false,
          }),
        );
      });
  }

  async #publishPrepared(
    sourceRecord: RequestDeliveryRecord<TEnvelope, TWork>,
    publisher: RequestDeliveryPublisher<TEnvelope>,
  ): Promise<ResultType<PrepareAndPublishOutcome<TEnvelope, TWork>, RequestDeliveryStoreError>> {
    const acquired = await publisher.acquire({
      requestDeliveryId: sourceRecord.requestDeliveryId,
    });
    const acquisition = acquired.match<
      | { readonly kind: "acquired"; readonly claim: RequestPublicationClaim }
      | { readonly kind: "contended" }
      | { readonly kind: "error"; readonly error: Error }
    >({
      err: (error) => ({ kind: "error", error }),
      ok: (outcome) =>
        outcome.status === "acquired"
          ? { kind: "acquired", claim: outcome.claim }
          : { kind: "contended" },
    });
    if (acquisition.kind === "error") {
      return Result.ok({
        status: "ambiguous",
        record: sourceRecord,
        publicationError: acquisition.error,
      });
    }
    if (acquisition.kind === "contended") {
      return Result.ok({
        status: "ambiguous",
        record: sourceRecord,
        publicationError: new RequestDeliveryPublicationFenceRejected({
          stage: "claim",
          outcome: "contended",
          message: "Another producer owns the live request publication claim",
        }),
      });
    }

    const refreshed = this.#store.load(sourceRecord.requestDeliveryId);
    const current = refreshed.match<
      | { readonly kind: "record"; readonly record: RequestDeliveryRecord<TEnvelope, TWork> }
      | { readonly kind: "error"; readonly error: RequestDeliveryStoreError }
    >({
      err: (error) => ({ kind: "error", error }),
      ok: (record) => ({ kind: "record", record }),
    });
    if (current.kind === "error") {
      await publisher.abandon({ claim: acquisition.claim });
      return Result.err(current.error);
    }
    if (current.record.publication) {
      return this.#confirmRecordedPublication({
        claim: acquisition.claim,
        publisher,
        record: current.record,
        status: "already-published",
        streamId: current.record.publication.streamId,
      });
    }
    if (current.record.state !== "prepared") {
      await publisher.abandon({ claim: acquisition.claim });
      return Result.ok({
        status: "ambiguous",
        record: current.record,
        publicationError: new RequestDeliveryPublicationFenceRejected({
          stage: "claim",
          outcome: `record-${current.record.state}-without-publication`,
          message: "Request publication claim observed a non-prepared record without a receipt",
        }),
      });
    }

    // A receipt here is from an earlier record of this ID. Core deleted ended records at once until
    // December 2026. The entry was delivered, so nothing would end the new record.
    const deliveredBefore = this.#store.hasReceipt(current.record.requestDeliveryId);
    if (deliveredBefore.isErr()) {
      await publisher.abandon({ claim: acquisition.claim });
      return Result.err(deliveredBefore.error);
    }
    if (deliveredBefore.value) {
      const ended = await this.terminalize({
        requestDeliveryId: current.record.requestDeliveryId,
        outcome: { kind: "abandoned", code: "already-delivered" },
        transportCommitRequired: false,
      });
      if (ended.isErr()) {
        await publisher.abandon({ claim: acquisition.claim });
        return Result.err(ended.error);
      }
    }

    const published = await publisher.publish({
      requestDeliveryId: current.record.requestDeliveryId,
      envelope: current.record.envelope,
      claim: acquisition.claim,
    });
    return published.match<
      () => Promise<
        ResultType<PrepareAndPublishOutcome<TEnvelope, TWork>, RequestDeliveryStoreError>
      >
    >({
      err: (publicationError) => async () => {
        const reconciled = this.#store
          .load(current.record.requestDeliveryId)
          .match<
            | { readonly kind: "record"; readonly record: RequestDeliveryRecord<TEnvelope, TWork> }
            | { readonly kind: "missing" }
          >({
            err: () => ({ kind: "missing" }),
            ok: (record) => ({ kind: "record", record }),
          });
        if (reconciled.kind === "record" && reconciled.record.publication) {
          return this.#confirmRecordedPublication({
            claim: acquisition.claim,
            publisher,
            record: reconciled.record,
            status: "already-published",
            streamId: reconciled.record.publication.streamId,
          });
        }
        const abandoned = await publisher.abandon({ claim: acquisition.claim });
        const abandonOutcome = abandoned.match<
          | { readonly kind: "outcome"; readonly outcome: string }
          | { readonly kind: "error"; readonly error: Error }
        >({
          err: (error) => ({ kind: "error", error }),
          ok: (outcome) => ({ kind: "outcome", outcome }),
        });
        if (abandonOutcome.kind === "error" || abandonOutcome.outcome !== "abandoned") {
          return Result.ok({
            status: "ambiguous",
            record: current.record,
            publicationError:
              abandonOutcome.kind === "error" ? abandonOutcome.error : publicationError,
          });
        }
        const failure = publisher.classifyFailure(publicationError);
        if (failure.certainty === "ambiguous") {
          return Result.ok({
            status: "ambiguous",
            record: current.record,
            publicationError,
          });
        }
        const terminalized = await this.terminalize({
          requestDeliveryId: current.record.requestDeliveryId,
          outcome: { kind: "publication-failed", code: failure.code },
          transportCommitRequired: false,
        });
        return terminalized.map(({ record }) => ({
          status: "terminalized" as const,
          record,
          publicationError,
        }));
      },
      ok: (receipt) => async () => {
        const recorded = this.#store.recordPublication({
          requestDeliveryId: current.record.requestDeliveryId,
          streamId: receipt.streamId,
          recordedAt: this.#now(),
        });
        if (recorded.isErr()) return Result.err(recorded.error);
        return this.#confirmRecordedPublication({
          claim: acquisition.claim,
          publisher,
          record: recorded.value,
          status: deliveredBefore.value ? "already-published" : "published",
          streamId: receipt.streamId,
        });
      },
    })();
  }

  async #recoverTerminal(
    record: AcceptedRequestDelivery<TWork>,
    recovery: {
      readonly outcome: RequestDeliveryTerminalOutcome;
      readonly finalReplayDeadline?: number;
    },
    prepare:
      | ((record: AcceptedRequestDelivery<TWork>) => Promise<ResultType<void, Error>>)
      | undefined,
  ): Promise<Error | undefined> {
    if (prepare) {
      const prepared = await prepare(record);
      if (prepared.isErr()) return prepared.error;
    }
    const recovered = await this.terminalize({
      requestDeliveryId: record.requestDeliveryId,
      outcome: recovery.outcome,
      ...(recovery.finalReplayDeadline === undefined
        ? {}
        : { finalReplayDeadline: recovery.finalReplayDeadline }),
      transportCommitRequired: true,
    });
    if (recovered.isErr()) return recovered.error;
    return undefined;
  }

  async #confirmRecordedPublication(input: {
    readonly claim: RequestPublicationClaim;
    readonly publisher: RequestDeliveryPublisher<TEnvelope>;
    readonly record: RequestDeliveryRecord<TEnvelope, TWork>;
    readonly status: "already-published" | "published";
    readonly streamId: string;
  }): Promise<ResultType<PrepareAndPublishOutcome<TEnvelope, TWork>, RequestDeliveryStoreError>> {
    const confirmed = await input.publisher.confirm({
      claim: input.claim,
      streamId: input.streamId,
    });
    if (confirmed.isErr()) {
      return Result.ok({
        status: "ambiguous",
        record: input.record,
        publicationError: confirmed.error,
      });
    }
    const outcome = confirmed.value;
    if (outcome === "confirmed" || outcome === "absent")
      return Result.ok({ status: input.status, record: input.record });
    if (outcome === "entry-missing") return this.#settleMissingEntry(input);
    return Result.ok({
      status: "ambiguous",
      record: input.record,
      publicationError: new RequestDeliveryPublicationFenceRejected({
        stage: "confirmation",
        outcome,
        message: "Request publication confirmation did not match the live fenced claim",
      }),
    });
  }

  /** The runner took the entry and the bus trimmed it, or Redis lost it before the runner could. */
  async #settleMissingEntry(input: {
    readonly claim: RequestPublicationClaim;
    readonly publisher: RequestDeliveryPublisher<TEnvelope>;
    readonly record: RequestDeliveryRecord<TEnvelope, TWork>;
    readonly status: "already-published" | "published";
    readonly streamId: string;
  }): Promise<ResultType<PrepareAndPublishOutcome<TEnvelope, TWork>, RequestDeliveryStoreError>> {
    const { requestDeliveryId } = input.record;
    // A runner that has read the entry does not need it any more.
    const forgotten = this.#inIntake.has(requestDeliveryId)
      ? Result.ok(false)
      : this.#store.forgetLostPublication({ requestDeliveryId, streamId: input.streamId });
    await input.publisher.abandon({ claim: input.claim });
    if (forgotten.isErr()) return Result.err(forgotten.error);
    if (!forgotten.value) return Result.ok({ status: input.status, record: input.record });
    this.#logger?.error("request published again after Redis lost its entry", {
      requestDeliveryId,
      streamId: input.streamId,
    });
    return this.#publishPrepared(input.record, input.publisher);
  }

  /**
   * Accepted and terminal records return before any blob operation, so Redis redelivery cannot
   * hydrate or apply work twice.
   */
  async handleDelivery(
    requestDeliveryId: string,
    streamId?: string,
  ): Promise<RequestDeliveryHandleOutcome<TWork>> {
    const loaded = this.#store.load(requestDeliveryId);
    if (loaded.isErr()) {
      if (
        loaded.error._tag === "RequestDeliveryNotFound" &&
        this.#store.hasReceipt(requestDeliveryId).unwrapOr(false)
      )
        return { disposition: "commit", reason: "already-terminal" };
      return { disposition: "park", error: loaded.error };
    }
    const record = loaded.value;
    if (record.state === "terminal") return { disposition: "commit", reason: "already-terminal" };
    if (record.state === "accepted") return { disposition: "commit", reason: "already-accepted" };
    // The producer may have lost the reply to its publication. It can then send this request again only
    // if the publication is recorded before the request leaves the prepared state.
    if (streamId !== undefined && !record.publication) {
      const recorded = this.#store.recordPublication({
        requestDeliveryId,
        streamId,
        recordedAt: this.#now(),
      });
      if (recorded.isErr()) return { disposition: "park", error: recorded.error };
    }
    this.#activity?.requestStarted(requestDeliveryId);
    this.#countIntake(requestDeliveryId, 1);
    const outcome = await this.#handlePrepared(record).finally(() =>
      this.#countIntake(requestDeliveryId, -1),
    );
    if (outcome.disposition === "park") this.#activity?.requestSettled(requestDeliveryId);
    return outcome;
  }

  /** Redis can deliver a request again while its first delivery is still in intake. */
  #countIntake(requestDeliveryId: string, change: 1 | -1): void {
    const count = (this.#inIntake.get(requestDeliveryId) ?? 0) + change;
    if (count === 0) this.#inIntake.delete(requestDeliveryId);
    else this.#inIntake.set(requestDeliveryId, count);
  }

  registerOutputHandle(input: {
    readonly requestDeliveryId: string;
    readonly handle: BlobHandleV1;
    readonly metadata: TOutputMetadata;
  }): ResultType<RequestOutputLifecycle<TOutputMetadata>, RequestDeliveryStoreError> {
    return this.#store.registerOutputHandle({
      ...input,
      createdAt: this.#now(),
    });
  }

  replaceAcceptedWork(input: {
    readonly requestDeliveryId: string;
    readonly requestId: string;
    readonly work: TWork;
  }): ResultType<AcceptedRequestDelivery<TWork>, RequestDeliveryStoreError> {
    return this.#store.replaceAcceptedWork(input);
  }

  loadAccepted(
    requestDeliveryId: string,
  ): ResultType<AcceptedRequestDelivery<TWork> | null, RequestDeliveryStoreError> {
    return this.#store
      .load(requestDeliveryId)
      .map((record) => (record.state === "accepted" ? record : null));
  }

  unfinishedPeers(
    requestDeliveryId: string,
    direction: "before" | "after",
  ): ResultType<readonly RequestDeliveryRecord<TEnvelope, TWork>[], RequestDeliveryStoreError> {
    return this.#store.unfinishedPeers(requestDeliveryId, direction);
  }

  hasRequestOutcome(
    requestId: string,
    code: string,
  ): ResultType<boolean, RequestDeliveryStoreError> {
    return this.#store.hasRequestOutcome(requestId, code);
  }

  hasEnded(requestDeliveryId: string): ResultType<boolean, RequestDeliveryStoreError> {
    return this.#store.state(requestDeliveryId).map(({ state }) => state === "terminal");
  }

  observeTransportCommit(
    requestDeliveryId: string,
    streamId?: string,
  ): ResultType<void, RequestDeliveryStoreError> {
    return this.#store.observeTransportCommit({
      requestDeliveryId,
      ...(streamId === undefined ? {} : { streamId }),
      committedAt: this.#now(),
    });
  }

  async terminalize(input: {
    readonly requestDeliveryId: string;
    readonly outcome: RequestDeliveryTerminalOutcome;
    readonly finalReplayDeadline?: number;
    readonly transportCommitRequired?: boolean;
  }): Promise<ResultType<RequestDeliveryTerminalizeResult, RequestDeliveryStoreError>> {
    const terminalized = this.#store.terminalize({
      requestDeliveryId: input.requestDeliveryId,
      outcome: input.outcome,
      terminalAt: this.#now(),
      transportCommitRequired: input.transportCommitRequired ?? true,
      ...(input.finalReplayDeadline === undefined
        ? {}
        : { finalReplayDeadline: input.finalReplayDeadline }),
    });
    // maintain() deletes the input files, so that storage which does not answer cannot hold up the session.
    return terminalized.tap(() => this.#activity?.requestSettled(input.requestDeliveryId));
  }

  recoverPreparedPublications(
    publisher: RequestDeliveryPublisher<TEnvelope>,
    input?: PublicationRecoveryOptions,
  ): Promise<ResultType<PreparedPublicationRecoverySummary, RequestDeliveryStoreError>> {
    return this.#keepingEndedRecords(() => this.#recoverPreparedPublications(publisher, input));
  }

  async #recoverPreparedPublications(
    publisher: RequestDeliveryPublisher<TEnvelope>,
    input?: PublicationRecoveryOptions,
  ): Promise<ResultType<PreparedPublicationRecoverySummary, RequestDeliveryStoreError>> {
    let published = 0;
    let alreadyPublished = 0;
    let ambiguous = 0;
    let terminalized = 0;
    const failures: Error[] = [];
    const claimWait = input?.claimWait;
    const claimDeadline = claimWait ? claimWait.now() + claimWait.timeoutMs : 0;
    let contended: PreparedRequestDelivery<TEnvelope>[] = [];
    const contendedSessions = new Set<string>();
    const failedSessions = new Set<string>();
    const recover = async (
      record: PreparedRequestDelivery<TEnvelope>,
      retryContended: boolean,
    ): Promise<void> => {
      const session = this.#sessionKey(record);
      if (failedSessions.has(session)) {
        ambiguous += 1;
        return;
      }
      if (contendedSessions.has(session)) {
        contended.push(record);
        return;
      }
      const recovery = await this.#inSession(record, () =>
        this.#publishPrepared(record, publisher),
      );
      if (recovery.isErr()) {
        failedSessions.add(session);
        failures.push(recovery.error);
        return;
      }
      const outcome = recovery.value;
      if (retryContended && isContendedClaim(outcome.publicationError)) {
        contendedSessions.add(session);
        contended.push(record);
        return;
      }
      if (outcome.status === "ambiguous" && !outcome.record.publication) {
        failedSessions.add(session);
      }
      if (outcome.status === "published") published += 1;
      if (outcome.status === "already-published") alreadyPublished += 1;
      if (outcome.status === "terminalized") terminalized += 1;
      if (outcome.status === "ambiguous") ambiguous += 1;
      if (outcome.publicationError) failures.push(outcome.publicationError);
    };
    const limit = Math.max(1, Math.min(1_000, input?.limit ?? 100));
    const publishedCreatedBefore =
      input?.recheckPublishedAfterMs === undefined
        ? undefined
        : this.#now() - input.recheckPublishedAfterMs;
    let afterSequence = 0;
    for (;;) {
      const selected = this.#store.listPreparedForPublication({
        limit,
        afterSequence,
        unpublishedOnly: input?.unpublishedOnly,
        publishedCreatedBefore,
      });
      const page = selected.match<
        | {
            readonly kind: "rows";
            readonly rows: readonly PreparedRecoveryRow<TEnvelope>[];
          }
        | { readonly kind: "error"; readonly error: RequestDeliveryStoreError }
      >({
        ok: (rows) => ({ kind: "rows", rows }),
        err: (error) => ({ kind: "error", error }),
      });
      if (page.kind === "error") return Result.err(page.error);
      for (const row of page.rows) {
        if (input?.signal?.aborted) break;
        const record = this.#decodedRow(row);
        if (record) await recover(record, claimWait !== undefined);
      }
      const last = page.rows.at(-1);
      if (!last || page.rows.length < limit || input?.signal?.aborted) break;
      afterSequence = last.sequence;
    }
    if (claimWait && contended.length > 0) claimWait.onWait?.(contended.length);
    while (claimWait && contended.length > 0) {
      const remainingMs = Math.max(0, claimDeadline - claimWait.now());
      await claimWait.sleep(Math.min(PUBLICATION_CLAIM_POLL_MS, remainingMs));
      const waiting = contended;
      contended = [];
      contendedSessions.clear();
      // The last attempt starts at the deadline or later, when a dead process's claim has expired.
      const retryContended = claimWait.now() < claimDeadline;
      for (const record of waiting) await recover(record, retryContended);
    }
    return Result.ok({
      published,
      alreadyPublished,
      ambiguous,
      terminalized,
      failures,
    });
  }

  async recoverAccepted(
    resume: (record: AcceptedRequestDelivery<TWork>) => Promise<ResultType<void, Error>>,
    input?: {
      readonly limit?: number;
      /** Leaves the other accepted requests alone. */
      readonly only?: ReadonlySet<string>;
      readonly prepareTerminalRecovery?: (
        record: AcceptedRequestDelivery<TWork>,
      ) => Promise<ResultType<void, Error>>;
      readonly terminalRecovery?: (record: AcceptedRequestDelivery<TWork>) =>
        | {
            readonly outcome: RequestDeliveryTerminalOutcome;
            readonly finalReplayDeadline?: number;
          }
        | undefined;
    },
  ): Promise<ResultType<AcceptedRequestRecoverySummary, RequestDeliveryStoreError>> {
    let resumed = 0;
    let terminalized = 0;
    const failures: AcceptedRequestRecoveryFailure[] = [];
    const limit = Math.max(1, Math.min(1_000, input?.limit ?? 100));
    let after: { readonly acceptedAt: number; readonly requestDeliveryId: string } | undefined;
    for (;;) {
      const selected = this.#store.listAcceptedForRecovery({
        limit,
        ...(after ? { after } : {}),
      });
      const page = selected.match<
        | {
            readonly kind: "rows";
            readonly rows: readonly AcceptedRecoveryRow<TWork>[];
          }
        | { readonly kind: "error"; readonly error: RequestDeliveryStoreError }
      >({
        ok: (rows) => ({ kind: "rows", rows }),
        err: (error) => ({ kind: "error", error }),
      });
      if (page.kind === "error") return Result.err(page.error);
      for (const row of page.rows) {
        if (input?.only && !input.only.has(row.requestDeliveryId)) continue;
        const decoded = row.record.match<
          | { readonly kind: "record"; readonly record: AcceptedRequestDelivery<TWork> }
          | { readonly kind: "error"; readonly error: Error }
        >({
          ok: (record) => ({ kind: "record", record }),
          err: (error) => ({ kind: "error", error }),
        });
        if (decoded.kind === "error") {
          failures.push({ requestDeliveryId: row.requestDeliveryId, error: decoded.error });
          continue;
        }
        const { record } = decoded;
        const terminalRecovery = input?.terminalRecovery?.(record);
        if (terminalRecovery) {
          const failure = await this.#recoverTerminal(
            record,
            terminalRecovery,
            input?.prepareTerminalRecovery,
          );
          if (failure)
            failures.push({ requestDeliveryId: record.requestDeliveryId, error: failure });
          else terminalized += 1;
          continue;
        }
        this.#activity?.requestStarted(record.requestDeliveryId);
        const result = await resume(record);
        const resumeError = result.match({
          err: (error) => error,
          ok: () => null,
        });
        if (resumeError) {
          this.#activity?.requestSettled(record.requestDeliveryId);
          failures.push({ requestDeliveryId: record.requestDeliveryId, error: resumeError });
          continue;
        }
        resumed += 1;
      }
      const last = page.rows.at(-1);
      if (!last || page.rows.length < limit) break;
      after = {
        acceptedAt: last.acceptedAt,
        requestDeliveryId: last.requestDeliveryId,
      };
    }
    return Result.ok({ resumed, terminalized, failures });
  }

  async maintain(input?: {
    readonly now?: number;
    readonly limit?: number;
    /** Keeps records and receipts that have expired, while events from before a pause can still come. */
    readonly keepExpired?: boolean;
  }): Promise<ResultType<RequestDeliveryMaintenanceSummary, RequestDeliveryStoreError>> {
    const now = input?.now ?? this.#now();
    const limit = input?.limit;
    const inputRows = this.#store.listPendingInputCleanup({ limit });
    if (inputRows.isErr()) return Result.err(inputRows.error);
    let inputObjectsDeleted = 0;
    let outputObjectsDeleted = 0;
    const failures: RequestDeliveryDeleteFailed[] = [];
    for (const row of inputRows.value) {
      const record = this.#decodedRow(row);
      if (!record) continue;
      const summary = await this.#deleteInputTargets(record);
      inputObjectsDeleted += summary.deleted;
      failures.push(...summary.failures);
    }

    const due = this.#store.listDueOutputs({ now, limit });
    if (due.isErr()) return Result.err(due.error);
    for (const output of due.value) {
      const deleted = await this.#blobStore.delete(output.target.blob);
      if (deleted.isErr()) {
        failures.push(
          new RequestDeliveryDeleteFailed({
            message: `Output blob deletion failed: ${taggedErrorName(deleted.error)}`,
          }),
        );
        continue;
      }
      const marked = this.#store.markOutputDeleted({
        requestDeliveryId: output.requestDeliveryId,
        objectId: output.target.blob.objectId,
      });
      if (marked.isErr()) return Result.err(marked.error);
      outputObjectsDeleted += 1;
    }

    if (input?.keepExpired) {
      return Result.ok({
        inputObjectsDeleted,
        outputObjectsDeleted,
        tombstonesDeleted: 0,
        receiptsDeleted: 0,
        failures,
      });
    }
    const deletedTombstones =
      this.#runningPublications === 0
        ? this.#store.deleteEligibleTombstones({
            endedBefore: now - REQUEST_DELIVERY_RECEIPT_RETENTION_MS,
            limit,
          })
        : Result.ok(0);
    const expiredBefore = now - REQUEST_DELIVERY_RECEIPT_RETENTION_MS;
    const deletedAnswers = this.#store.answers.deleteExpired({ startedBefore: expiredBefore });
    if (deletedAnswers.isErr()) return Result.err(deletedAnswers.error);
    return deletedTombstones.andThen((tombstonesDeleted) =>
      this.#store
        .deleteExpiredReceipts({ publishedBefore: expiredBefore })
        .map((receiptsDeleted) => ({
          inputObjectsDeleted,
          outputObjectsDeleted,
          tombstonesDeleted,
          receiptsDeleted,
          failures,
        })),
    );
  }

  #decodedRow<TRecord>(row: {
    readonly requestDeliveryId: string;
    readonly record: ResultType<TRecord, RequestDeliveryCodecFailure>;
  }): TRecord | undefined {
    return row.record.match<TRecord | undefined>({
      ok: (record) => record,
      err: (error) => {
        this.#logger?.error("request delivery row skipped because it does not decode", {
          requestDeliveryId: row.requestDeliveryId,
          errorClass: taggedErrorName(error),
          errorMessage: error.message,
        });
        return undefined;
      },
    });
  }

  /**
   * A lease can end while its delivery waits for blobs, and the next delivery then handles the same
   * record. The caller must not wait between this check and its own transition.
   */
  #settledMeanwhile(
    requestDeliveryId: string,
  ): Extract<RequestDeliveryHandleOutcome<TWork>, { disposition: "commit" | "park" }> | undefined {
    return this.#store
      .state(requestDeliveryId)
      .match<
        Extract<RequestDeliveryHandleOutcome<TWork>, { disposition: "commit" | "park" }> | undefined
      >({
        err: (error) =>
          error._tag === "RequestDeliveryNotFound"
            ? { disposition: "commit", reason: "already-terminal" }
            : { disposition: "park", error },
        ok: ({ state }) => {
          if (state === "prepared") return undefined;
          return {
            disposition: "commit",
            reason: state === "accepted" ? "already-accepted" : "already-terminal",
          };
        },
      });
  }

  async #handlePrepared(
    record: PreparedRequestDelivery<TEnvelope>,
  ): Promise<RequestDeliveryHandleOutcome<TWork>> {
    const resolutions = await Promise.all(
      record.inputHandles.map(async (handle) => {
        const result = await this.#blobStore.resolve(handle, {
          timeoutMs: REQUEST_DELIVERY_RESOLVE_TIMEOUT_MS,
        });
        return result.mapError(
          (resolutionError) =>
            new RequestDeliveryResolutionFailed({
              objectId: handle.objectId,
              resolutionError,
              message: "Request input blob did not resolve before durable admission",
            }),
        );
      }),
    );
    const resolved = Result.all(resolutions);
    if (resolved.isErr()) {
      const settled = this.#settledMeanwhile(record.requestDeliveryId);
      if (settled) return settled;
      const { objectId, resolutionError } = resolved.error;
      const kind = this.#isResolveTimeout(resolutionError) ? "upload-timeout" : "upload-failed";
      this.#logger?.error("request canceled after input blob upload failed", {
        requestDeliveryId: record.requestDeliveryId,
        requestId: record.requestId,
        objectId,
        outcome: kind,
        errorClass: taggedErrorName(resolutionError),
        errorMessage: resolutionError.message,
      });
      return this.#terminalizePrepared(record, { kind, code: taggedErrorName(resolutionError) });
    }

    const inputReferences = resolved.value;
    this.#logger?.debug("request input blobs resolved", {
      requestDeliveryId: record.requestDeliveryId,
      requestId: record.requestId,
      inputBlobCount: inputReferences.length,
    });
    const admitted = await this.#admission.validateAndBuildWork({
      requestDeliveryId: record.requestDeliveryId,
      requestId: record.requestId,
      envelope: record.envelope,
      inputReferences,
    });
    const settled = this.#settledMeanwhile(record.requestDeliveryId);
    if (settled) return settled;
    if (admitted.isErr()) {
      const rejection = admitted.error;
      if (rejection.disposition === "park") return { disposition: "park", error: rejection };
      return this.#terminalizePrepared(record, { kind: "failed", code: rejection.code });
    }
    const accepted = this.#store.accept({
      requestDeliveryId: record.requestDeliveryId,
      work: admitted.value,
      inputReferences,
      acceptedAt: this.#now(),
    });
    if (accepted.isErr()) return { disposition: "park", error: accepted.error };
    return { disposition: "accepted", record: accepted.value.record, source: "new" };
  }

  async #terminalizePrepared(
    record: PreparedRequestDelivery<TEnvelope>,
    outcome: RequestDeliveryTerminalOutcome,
  ): Promise<RequestDeliveryHandleOutcome<TWork>> {
    const terminalized = await this.terminalize({
      requestDeliveryId: record.requestDeliveryId,
      outcome,
      transportCommitRequired: true,
    });
    if (terminalized.isErr()) return { disposition: "park", error: terminalized.error };
    return { disposition: "commit", reason: "terminalized" };
  }

  async #deleteInputBlob(
    blob: BlobHandleV1 | BlobRefV1,
  ): Promise<ResultType<"deleted" | "absent" | "retained", Error>> {
    return Result.gen(async function* (
      this: RequestDeliveryCoordinator<TEnvelope, TWork, TOutputMetadata>,
    ) {
      const retained = yield* this.#inputBlobRetained?.(blob.objectId) ?? Result.ok(false);
      if (retained) return Result.ok("retained" as const);
      return await this.#blobStore.delete(blob);
    }, this);
  }

  async #deleteInputTargets(record: {
    readonly requestDeliveryId: string;
    readonly inputCleanupPending: readonly {
      readonly blob: BlobHandleV1 | BlobRefV1;
    }[];
  }): Promise<{
    readonly deleted: number;
    readonly failures: RequestDeliveryDeleteFailed[];
  }> {
    let deleted = 0;
    const failures: RequestDeliveryDeleteFailed[] = [];
    for (const target of record.inputCleanupPending) {
      const result = await this.#deleteInputBlob(target.blob);
      if (result.isErr()) {
        failures.push(
          new RequestDeliveryDeleteFailed({
            message: `Request input blob deletion failed: ${taggedErrorName(result.error)}`,
          }),
        );
        continue;
      }
      const marked = this.#store.markInputObjectDeleted({
        requestDeliveryId: record.requestDeliveryId,
        objectId: target.blob.objectId,
      });
      if (marked.isErr()) {
        failures.push(
          new RequestDeliveryDeleteFailed({
            message: `Request input cleanup acknowledgement failed: ${taggedErrorName(marked.error)}`,
          }),
        );
        continue;
      }
      if (result.value !== "retained") deleted += 1;
    }
    return { deleted, failures };
  }

  async #deleteUnownedHandles(input: {
    readonly handles: readonly BlobHandleV1[];
  }): Promise<readonly RequestDeliveryDeleteFailed[]> {
    const failures: RequestDeliveryDeleteFailed[] = [];
    const objectIds = new Set<string>();
    for (const handle of input.handles) {
      if (objectIds.has(handle.objectId)) continue;
      objectIds.add(handle.objectId);
      const deleted = await this.#blobStore.delete(handle);
      deleted.match({
        ok: () => undefined,
        err: (error) =>
          failures.push(
            new RequestDeliveryDeleteFailed({
              message: `Unowned request input deletion failed: ${taggedErrorName(error)}`,
            }),
          ),
      });
    }
    return failures;
  }
}
