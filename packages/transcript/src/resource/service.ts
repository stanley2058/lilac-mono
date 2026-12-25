import { randomBytes as nodeRandomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { extname, join } from "node:path";

import {
  BlobIntegrityFailure,
  BlobObjectAbsent,
  BlobObjectExpired,
  BlobReadCancelled,
  BlobUploadFailed,
  type BlobRead,
  type BlobReadError,
  type BlobReadTerminalError,
  type BlobRefV1,
  type BlobStore,
} from "@stanley2058/lilac-blob-storage";
import { Panic, Result, type Result as ResultType } from "better-result";

import {
  createResourceId,
  type ResourceImagePreview,
  DEFAULT_RESOURCE_LIMITS,
  formatResourceUri,
  parseResourceUri,
  resourceDescriptorFromRecord,
  type MaterializedResource,
  type RegisterResourceInput,
  type ResourceDescriptor,
  type ResourceId,
  type ResourceLimits,
  type ResourceReadComplete,
  type ResourceCacheV1,
  type ResourceRecordV1,
  type ResourceUri,
} from "./contracts";
import {
  ResourceAlreadyExists,
  ResourceCacheUnavailable,
  ResourceCancelled,
  ResourceIdCollisionExhausted,
  ResourceIntegrityFailure,
  ResourceInvalidUri,
  ResourceNotFound,
  ResourceOriginUnavailable,
  ResourceStoreFailure,
  ResourceTooLarge,
  ResourceUnsupportedClassification,
  ResourceWriteFailed,
  type ResourceAccessError,
  type ResourceRegistrationError,
} from "./errors";
import {
  classifyResourcePrefix,
  createUtf8ResourceValidator,
  type ResourceClassification,
} from "./resource-mime";
import type { ResourceOriginAdapterRegistry } from "./origin";
import type { ResourceStore } from "./store";
import { adaptToolResultToHost } from "@stanley2058/lilac-utils/tool-result-adapters";
import { captureError } from "@stanley2058/lilac-utils/error-capture";

import { ResourceImagePreviews } from "./image-preview";

export type VerifiedResourceRead = {
  readonly imagePreview?: ResourceImagePreview;
  readonly descriptor: ResourceDescriptor;
  readonly classification: ResourceClassification;
  readonly blob: BlobRefV1;
  readonly stream: ReadableStream<Uint8Array>;
  readonly completion: Promise<ResultType<ResourceReadComplete, ResourceAccessError>>;
};

export type ResourceOpenOptions = {
  readonly modelImage?: boolean;
  readonly supportsStaticGif?: boolean;
  readonly maxBytes: number;
  readonly expected?: "text" | "image" | "pdf" | "any";
  readonly signal?: AbortSignal;
};

export type ResourceMaterializeOptions = {
  readonly targetDirectory: string;
  readonly maxBytes: number;
  readonly signal?: AbortSignal;
};

export interface ResourceRegistry {
  register(
    input: RegisterResourceInput,
  ): Promise<ResultType<ResourceDescriptor, ResourceRegistrationError>>;
}

export interface ResourceAccess {
  describe(uri: string): ResultType<ResourceDescriptor, ResourceAccessError>;
  open(
    uri: string,
    options: ResourceOpenOptions,
  ): Promise<ResultType<VerifiedResourceRead, ResourceAccessError>>;
  materialize(
    uri: string,
    options: ResourceMaterializeOptions,
  ): Promise<ResultType<MaterializedResource, ResourceAccessError>>;
}

export type ResourceMaintenanceSummary = {
  readonly inspected: number;
  readonly deleted: number;
  readonly retained: number;
  readonly changed: number;
  readonly failed: number;
};

export type ResourceServiceLogger = {
  debug(message: string, context: Readonly<Record<string, unknown>>): void;
  error(message: string, context: Readonly<Record<string, unknown>>): void;
};

export type ResourceFetch = (url: URL, init: BunFetchRequestInit) => Promise<Response>;

export type ResourceServiceDependencies = {
  readonly store: ResourceStore;
  readonly blobStore: BlobStore;
  readonly originAdapters: ResourceOriginAdapterRegistry;
  readonly fetch?: ResourceFetch;
  readonly now?: () => number;
  readonly randomBytes?: (length: number) => Uint8Array;
  readonly limits?: Partial<ResourceLimits>;
  readonly logger?: ResourceServiceLogger;
};

type OpenedRecord = {
  readonly record: ResourceRecordV1;
  readonly read: BlobRead;
  readonly cachedReference?: ResourceCacheV1;
};

type ResourceFillParticipant = {
  readonly maxBytes: number;
  readonly signal?: AbortSignal;
  readonly cancel?: () => void;
  readonly controls: {
    readonly promise: Promise<ResultType<ResourceCacheV1, ResourceAccessError>>;
    readonly resolve: (result: ResultType<ResourceCacheV1, ResourceAccessError>) => void;
    readonly reject: (cause: Error | Panic) => void;
  };
};

type ActiveResourceFill = {
  readonly record: ResourceRecordV1;
  readonly abortController: AbortController;
  readonly participants: Map<symbol, ResourceFillParticipant>;
  readonly task: Promise<ResultType<ResourceCacheV1, ResourceAccessError>>;
  observedBytes: number;
  responseByteLength?: number;
  accepting: boolean;
};

type PrefixRead = {
  readonly chunks: readonly Uint8Array[];
  readonly remainder?: Uint8Array;
  readonly reader: ReadableStreamDefaultReader<Uint8Array>;
};

type ResourceCapturedFailure = {
  readonly cause: Error | Panic;
};

type ResourceFileOpenFailure = ResourceCapturedFailure & {
  readonly kind: "already_exists" | "io";
};

type ResourceOriginDownloadDecision =
  | { readonly kind: "blob"; readonly blob: BlobRefV1 }
  | { readonly kind: "error"; readonly error: ResourceAccessError }
  | { readonly kind: "panic"; readonly panic: Panic };

type ResourceOriginDownloadAttemptDecision =
  | ResourceOriginDownloadDecision
  | {
      readonly kind: "retry";
      readonly phase: "fetch" | "stream";
      readonly terminalError: ResourceAccessError;
    };

const RESOURCE_ID_COLLISION_ATTEMPTS = 8;
const RESOURCE_REGISTRATION_RESERVATION_MS = 60_000;
const RESOURCE_ORIGIN_DOWNLOAD_ATTEMPTS = 2;
const RESOURCE_ORIGIN_IDLE_TIMEOUT_MS = 15_000;
const RESOURCE_ORIGIN_ATTEMPT_TIMEOUT_MS = 5 * 60_000;
export const RESOURCE_ORIGIN_DOWNLOAD_MAX_MS =
  RESOURCE_ORIGIN_DOWNLOAD_ATTEMPTS * RESOURCE_ORIGIN_ATTEMPT_TIMEOUT_MS;
const RESOURCE_UPLOAD_STAGING_MS = 2 * RESOURCE_ORIGIN_ATTEMPT_TIMEOUT_MS;

function normalizeMediaType(value: string | undefined): string | undefined {
  const normalized = value?.split(";", 1)[0]?.trim().toLowerCase();
  return normalized || undefined;
}

function resourceUri(record: ResourceRecordV1): ResourceUri {
  return formatResourceUri(record.resourceId);
}

function storeAccessFailure(uri: string, operation: string): ResourceCacheUnavailable {
  return new ResourceCacheUnavailable({
    uri,
    retryable: true,
    message: `Resource ${operation} is unavailable`,
  });
}

function validateMaxBytes(uri: string, maxBytes: number): ResultType<number, ResourceTooLarge> {
  if (Number.isSafeInteger(maxBytes) && maxBytes > 0) return Result.ok(maxBytes);
  return Result.err(
    new ResourceTooLarge({
      uri,
      limit: 0,
      limitKind: "operation",
      message: "Resource operation byte limit must be a positive safe integer",
    }),
  );
}

function reportedSizeFailure(input: {
  readonly uri: string;
  readonly reportedBytes: number | undefined;
  readonly maxBytes: number;
  readonly resourceMaxBytes: number;
}): ResourceTooLarge | null {
  if (input.reportedBytes === undefined) return null;
  const limit = Math.min(input.maxBytes, input.resourceMaxBytes);
  if (input.reportedBytes <= limit) return null;
  return new ResourceTooLarge({
    uri: input.uri,
    limit,
    limitKind: input.maxBytes < input.resourceMaxBytes ? "operation" : "resource",
    reportedBytes: input.reportedBytes,
    message: `Resource exceeds the ${limit}-byte limit`,
  });
}

function classificationMediaType(classification: ResourceClassification): string | undefined {
  return classification.mediaType;
}

function classificationMatches(
  classification: ResourceClassification,
  expected: ResourceOpenOptions["expected"],
): boolean {
  return expected === undefined || expected === "any" || classification.kind === expected;
}

function captureResourceFailure(cause: unknown): ResourceCapturedFailure {
  if (Panic.is(cause)) return { cause };
  return {
    cause: captureError(cause, "Resource external operation failed").cause,
  };
}

function captureResourceFileOpenFailure(cause: unknown): ResourceFileOpenFailure {
  const kind =
    typeof cause === "object" && cause !== null && "code" in cause && cause.code === "EEXIST"
      ? "already_exists"
      : "io";
  return { ...captureResourceFailure(cause), kind };
}

function mapBlobReadTerminalError(uri: string, error: BlobReadTerminalError): ResourceAccessError {
  if (error instanceof BlobReadCancelled) {
    return new ResourceCancelled({
      uri,
      message: "Resource read was cancelled",
    });
  }
  return new ResourceIntegrityFailure({
    uri,
    reason: "terminal_verification_failed",
    message: "Resource bytes failed terminal verification",
  });
}

function safeMaterializedFilename(record: ResourceRecordV1): string {
  const candidate = record.filename;
  if (candidate !== undefined) {
    const byteLength = Buffer.byteLength(candidate, "utf8");
    const invalid =
      candidate === "." ||
      candidate === ".." ||
      candidate.includes("/") ||
      candidate.includes("\\") ||
      /\p{Cc}/u.test(candidate) ||
      byteLength === 0 ||
      byteLength > 255;
    if (!invalid) return candidate;
  }
  const originalExtension = candidate ? extname(candidate).toLowerCase() : "";
  const extension = /^[.][a-z0-9]{1,12}$/u.test(originalExtension)
    ? originalExtension
    : extensionForMediaType(record.detectedMediaType ?? record.declaredMediaType);
  return `resource-${record.resourceId.slice(3, 11)}${extension}`;
}

function extensionForMediaType(mediaType: string | undefined): string {
  switch (mediaType) {
    case "application/pdf":
      return ".pdf";
    case "image/gif":
      return ".gif";
    case "image/jpeg":
      return ".jpg";
    case "image/png":
      return ".png";
    case "image/webp":
      return ".webp";
    case "text/plain":
      return ".txt";
    default:
      return "";
  }
}

export class CoreResourceService implements ResourceRegistry, ResourceAccess {
  readonly #imagePreviews: ResourceImagePreviews;
  readonly #store: ResourceStore;
  readonly #blobStore: BlobStore;
  readonly #originAdapters: ResourceOriginAdapterRegistry;
  readonly #fetch: ResourceFetch;
  readonly #now: () => number;
  readonly #randomBytes: (length: number) => Uint8Array;
  readonly #limits: ResourceLimits;
  readonly #logger?: ResourceServiceLogger;
  readonly #fills = new Map<ResourceId, ActiveResourceFill>();
  readonly #background = new Set<Promise<unknown>>();
  readonly #registrationReservations = new Map<ResourceId, number>();
  #closed = false;

  constructor(dependencies: ResourceServiceDependencies) {
    this.#store = dependencies.store;
    this.#blobStore = dependencies.blobStore;
    this.#originAdapters = dependencies.originAdapters;
    this.#fetch = dependencies.fetch ?? ((url, init) => globalThis.fetch(url, init));
    this.#now = dependencies.now ?? Date.now;
    this.#randomBytes = dependencies.randomBytes ?? ((length) => nodeRandomBytes(length));
    this.#limits = { ...DEFAULT_RESOURCE_LIMITS, ...dependencies.limits };
    this.#logger = dependencies.logger;
    this.#imagePreviews = new ResourceImagePreviews({
      store: this.#store,
      blobStore: this.#blobStore,
      now: this.#now,
    });
  }

  async register(
    input: RegisterResourceInput,
  ): Promise<ResultType<ResourceDescriptor, ResourceRegistrationError>> {
    const declaredMediaType = normalizeMediaType(input.declaredMediaType);
    const registeredAt = this.#now();
    for (let attempt = 0; attempt < RESOURCE_ID_COLLISION_ATTEMPTS; attempt += 1) {
      const candidateResourceId = createResourceId(this.#randomBytes);
      const registered = this.#store.registerOrGet({
        candidateResourceId,
        origin: input.origin,
        ...(input.filename === undefined ? {} : { filename: input.filename }),
        ...(declaredMediaType === undefined ? {} : { declaredMediaType }),
        ...(input.reportedByteLength === undefined
          ? {}
          : { reportedByteLength: input.reportedByteLength }),
        createdAt: registeredAt,
      });
      if (registered.isErr()) return Result.err(registered.error);
      if (registered.value.kind === "collision") continue;
      this.#registrationReservations.set(registered.value.record.resourceId, registeredAt);
      this.#scheduleEagerFill(registered.value.record);
      return Result.ok(resourceDescriptorFromRecord(registered.value.record));
    }
    return Result.err(
      new ResourceIdCollisionExhausted({
        attempts: RESOURCE_ID_COLLISION_ATTEMPTS,
        message: "Could not allocate a unique resource identifier",
      }),
    );
  }

  describe(uri: string): ResultType<ResourceDescriptor, ResourceAccessError> {
    const parsed = parseResourceUri(uri);
    if (parsed.isErr()) return Result.err(parsed.error);
    const loaded = this.#store.getRetained(parsed.value);
    return loaded.match<ResultType<ResourceDescriptor, ResourceAccessError>>({
      ok: (record) =>
        record === null
          ? Result.err(
              new ResourceNotFound({
                uri,
                message: "Resource is not retained",
              }),
            )
          : Result.ok(resourceDescriptorFromRecord(record)),
      err: () => Result.err(storeAccessFailure(uri, "lookup")),
    });
  }

  async open(
    uri: string,
    options: ResourceOpenOptions,
  ): Promise<ResultType<VerifiedResourceRead, ResourceAccessError>> {
    const parsed = parseResourceUri(uri);
    if (parsed.isErr()) return Result.err(parsed.error);
    const maxBytesResult = validateMaxBytes(uri, options.maxBytes);
    if (maxBytesResult.isErr()) return Result.err(maxBytesResult.error);
    if (options.signal?.aborted)
      return Result.err(
        new ResourceCancelled({
          uri,
          message: "Resource operation was cancelled",
        }),
      );

    const loaded = this.#store.getRetained(parsed.value);
    if (loaded.isErr()) return Result.err(storeAccessFailure(uri, "lookup"));
    if (loaded.value === null)
      return Result.err(new ResourceNotFound({ uri, message: "Resource is not retained" }));
    const record = loaded.value;

    const opened = await this.#openRecord(record, maxBytesResult.value, options.signal);
    if (opened.isErr()) return Result.err(opened.error);
    const classified = await this.#classifyOpened(opened.value, options);
    if (classified.isErr()) return Result.err(classified.error);
    if (!options.modelImage || classified.value.classification.kind !== "image") return classified;
    const image = await this.#imagePreviews.open(
      classified.value,
      record,
      options.supportsStaticGif,
    );
    if (image.isErr()) return Result.err(image.error);
    const tooLarge = reportedSizeFailure({
      uri,
      reportedBytes: image.value.blob.byteLength,
      maxBytes: options.maxBytes,
      resourceMaxBytes: this.#limits.maxBytes,
    });
    if (!tooLarge) return image;
    await cancelVerifiedResourceRead(image.value);
    return Result.err(tooLarge);
  }

  async materialize(
    uri: string,
    options: ResourceMaterializeOptions,
  ): Promise<ResultType<MaterializedResource, ResourceAccessError>> {
    const opened = await this.open(uri, {
      maxBytes: options.maxBytes,
      expected: "any",
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (opened.isErr()) return Result.err(opened.error);
    const read = opened.value;
    const parsed = parseResourceUri(uri);
    if (parsed.isErr())
      return Result.err(new ResourceInvalidUri({ uri, message: "Resource URI is invalid" }));
    const retained = this.#store.getRetained(parsed.value);
    if (retained.isErr()) {
      await cancelVerifiedResourceRead(read);
      return Result.err(storeAccessFailure(uri, "lookup"));
    }
    const record = retained.value;
    if (record === null) {
      await cancelVerifiedResourceRead(read);
      return Result.err(new ResourceNotFound({ uri, message: "Resource is not retained" }));
    }
    const filename = safeMaterializedFilename(record);
    const path = join(options.targetDirectory, filename);
    const openedFile = await Result.tryPromise({
      try: () => fs.open(path, "wx", 0o600),
      catch: captureResourceFileOpenFailure,
    });
    if (openedFile.isErr()) {
      await cancelVerifiedResourceRead(read);
      if (Panic.is(openedFile.error.cause)) {
        return adaptToolResultToHost(Result.err(openedFile.error.cause));
      }
      return openedFile.error.kind === "already_exists"
        ? Result.err(
            new ResourceAlreadyExists({
              uri,
              path,
              message: "Materialization destination already exists",
            }),
          )
        : Result.err(
            new ResourceWriteFailed({
              uri,
              path,
              message: "Could not create materialization destination",
            }),
          );
    }

    const written = await this.#writeMaterializedFile({
      uri,
      path,
      read,
      file: openedFile.value,
      signal: options.signal,
    });
    if (written.isErr()) return Result.err(written.error);
    return Result.ok({
      uri: read.descriptor.uri,
      path,
      filename,
      ...(classificationMediaType(read.classification) === undefined
        ? {}
        : { mimeType: classificationMediaType(read.classification) }),
      bytes: written.value.byteLength,
      sha256: written.value.sha256,
    });
  }

  async maintain(input: {
    readonly limit: number;
  }): Promise<ResultType<ResourceMaintenanceSummary, ResourceStoreFailure>> {
    const now = this.#now();
    const pruned = this.#pruneRegistrationReservations(now);
    const pruneError = pruned.match({ ok: () => null, err: (error) => error });
    if (pruneError !== null) return Result.err(pruneError);
    const listed = this.#store.listUnretained(input);
    if (listed.isErr()) return Result.err(listed.error);
    let deleted = 0;
    let retained = 0;
    let changed = 0;
    let failed = 0;
    for (const record of listed.value) {
      const reservedAt = this.#registrationReservations.get(record.resourceId);
      if (reservedAt !== undefined && now - reservedAt < RESOURCE_REGISTRATION_RESERVATION_MS) {
        continue;
      }
      this.#registrationReservations.delete(record.resourceId);
      if (record.cache !== undefined) {
        const removed = await this.#blobStore.delete(record.cache.blob);
        const removalFailed = removed.match({
          ok: () => false,
          err: () => true,
        });
        if (removalFailed) {
          failed += 1;
          continue;
        }
      }
      const finalized = this.#store.finalizeUnretained({
        resourceId: record.resourceId,
        ...(record.cache === undefined ? {} : { expectedCache: record.cache }),
      });
      if (finalized.isErr()) return Result.err(finalized.error);
      switch (finalized.value.kind) {
        case "deleted":
        case "absent":
          deleted += 1;
          break;
        case "retained":
          retained += 1;
          break;
        case "changed":
          changed += 1;
          break;
      }
    }
    return Result.ok({
      inspected: listed.value.length,
      deleted,
      retained,
      changed,
      failed,
    });
  }

  #pruneRegistrationReservations(now: number): ResultType<void, ResourceStoreFailure> {
    for (const [resourceId, reservedAt] of this.#registrationReservations) {
      if (now - reservedAt >= RESOURCE_REGISTRATION_RESERVATION_MS) {
        this.#registrationReservations.delete(resourceId);
        continue;
      }
      const retained = this.#store.getRetained(resourceId);
      if (retained.isErr()) return Result.err(retained.error);
      if (retained.value !== null) this.#registrationReservations.delete(resourceId);
    }
    return Result.ok(undefined);
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#registrationReservations.clear();
    await Promise.allSettled([
      ...this.#background,
      ...[...this.#fills.values()].map((fill) => fill.task),
    ]);
  }

  #scheduleEagerFill(record: ResourceRecordV1): void {
    if (
      this.#closed ||
      record.cache !== undefined ||
      record.reportedByteLength === undefined ||
      record.reportedByteLength > this.#limits.modelInlineMaxBytes
    )
      return;
    const task = this.#coalescedFill(record, this.#limits.modelInlineMaxBytes, undefined);
    this.#background.add(task);
    void this.#settleBackgroundFill(record, task);
  }

  async #settleBackgroundFill(record: ResourceRecordV1, task: Promise<unknown>): Promise<void> {
    const captured = await Result.tryPromise({
      try: () => task,
      catch: captureResourceFailure,
    });
    this.#background.delete(task);
    const failure = captured.match({ ok: () => null, err: (error) => error });
    if (failure === null) return;
    if (Panic.is(failure.cause)) return adaptToolResultToHost(Result.err(failure.cause));
    this.#logger?.error("resource eager cache fill crashed", {
      uri: resourceUri(record),
      errorClass: failure.cause.name,
    });
  }

  async #openRecord(
    record: ResourceRecordV1,
    maxBytes: number,
    signal: AbortSignal | undefined,
  ): Promise<ResultType<OpenedRecord, ResourceAccessError>> {
    const { cache, ...uncachedRecord } = record;
    if (cache === undefined) return this.#fillAndOpenRecord(record, maxBytes, signal);
    const uri = resourceUri(record);
    const cacheSizeFailure = reportedSizeFailure({
      uri,
      reportedBytes: cache.blob.byteLength,
      maxBytes,
      resourceMaxBytes: this.#limits.maxBytes,
    });
    if (cacheSizeFailure) return Result.err(cacheSizeFailure);
    const opened = await this.#blobStore.open(cache.blob);
    if (opened.isErr()) {
      const repairFailure = await this.#clearUnreadableCache(record, cache, opened.error);
      if (repairFailure !== null) return Result.err(repairFailure);
      return this.#fillAndOpenRecord(uncachedRecord, maxBytes, signal);
    }
    return Result.ok({ record, read: opened.value, cachedReference: cache });
  }

  async #clearUnreadableCache(
    record: ResourceRecordV1,
    cache: ResourceCacheV1,
    error: BlobReadError,
  ): Promise<ResourceAccessError | null> {
    const uri = resourceUri(record);
    const canRefill =
      error instanceof BlobObjectAbsent ||
      error instanceof BlobObjectExpired ||
      error instanceof BlobIntegrityFailure;
    if (!canRefill) return storeAccessFailure(uri, "cache");
    if (!(error instanceof BlobObjectAbsent)) {
      const removed = await this.#blobStore.delete(cache.blob);
      if (removed.isErr()) return storeAccessFailure(uri, "stale cache cleanup");
    }
    const cleared = this.#store.clearCache({ resourceId: record.resourceId, expected: cache });
    if (cleared.isErr()) return storeAccessFailure(uri, "cache repair");
    return null;
  }

  async #fillAndOpenRecord(
    record: ResourceRecordV1,
    maxBytes: number,
    signal: AbortSignal | undefined,
  ): Promise<ResultType<OpenedRecord, ResourceAccessError>> {
    const filled = await this.#coalescedFill(record, maxBytes, signal);
    if (filled.isErr()) return Result.err(filled.error);
    const cache = filled.value;
    const opened = await this.#blobStore.open(cache.blob);
    if (opened.isErr()) {
      return Result.err(storeAccessFailure(resourceUri(record), "cache open"));
    }
    return Result.ok({ record: { ...record, cache }, read: opened.value, cachedReference: cache });
  }

  async #coalescedFill(
    record: ResourceRecordV1,
    maxBytes: number,
    signal: AbortSignal | undefined,
  ): Promise<ResultType<ResourceCacheV1, ResourceAccessError>> {
    while (true) {
      if (signal?.aborted) {
        return Result.err(
          new ResourceCancelled({
            uri: resourceUri(record),
            message: "Resource operation was cancelled",
          }),
        );
      }
      const existing = this.#fills.get(record.resourceId);
      if (existing !== undefined && !existing.accepting) {
        await this.#awaitSettledFill(existing, signal);
        continue;
      }
      const active = existing ?? this.#startCoalescedFill(record);
      return this.#joinResourceFill(active, maxBytes, signal);
    }
  }

  #startCoalescedFill(record: ResourceRecordV1): ActiveResourceFill {
    let active: ActiveResourceFill;
    const task = Promise.resolve()
      .then(() => this.#fillRecord(active))
      .finally(() => {
        active.accepting = false;
      });
    active = {
      record,
      abortController: new AbortController(),
      participants: new Map(),
      task,
      observedBytes: 0,
      accepting: true,
    };
    this.#fills.set(record.resourceId, active);
    void this.#settleCoalescedFill(record.resourceId, active);
    return active;
  }

  #joinResourceFill(
    active: ActiveResourceFill,
    maxBytes: number,
    signal: AbortSignal | undefined,
  ): Promise<ResultType<ResourceCacheV1, ResourceAccessError>> {
    const uri = resourceUri(active.record);
    const observedSizeFailure = reportedSizeFailure({
      uri,
      reportedBytes: active.observedBytes,
      maxBytes,
      resourceMaxBytes: this.#limits.maxBytes,
    });
    if (observedSizeFailure !== null) {
      return Promise.resolve(
        Result.err(
          new ResourceTooLarge({
            uri: observedSizeFailure.uri,
            limit: observedSizeFailure.limit,
            limitKind: observedSizeFailure.limitKind,
            observedBytes: active.observedBytes,
            message: observedSizeFailure.message,
          }),
        ),
      );
    }
    const responseSizeFailure = reportedSizeFailure({
      uri,
      reportedBytes: active.responseByteLength,
      maxBytes,
      resourceMaxBytes: this.#limits.maxBytes,
    });
    if (responseSizeFailure !== null) return Promise.resolve(Result.err(responseSizeFailure));
    const key = Symbol(active.record.resourceId);
    const controls = Promise.withResolvers<ResultType<ResourceCacheV1, ResourceAccessError>>();
    const cancel =
      signal === undefined ? undefined : () => this.#cancelFillParticipant(active, key, uri);
    const participant: ResourceFillParticipant = {
      maxBytes,
      controls,
      ...(signal === undefined ? {} : { signal }),
      ...(cancel === undefined ? {} : { cancel }),
    };
    active.participants.set(key, participant);
    if (cancel !== undefined) signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) this.#cancelFillParticipant(active, key, uri);
    return controls.promise;
  }

  async #awaitSettledFill(
    active: ActiveResourceFill,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (signal === undefined) {
      await active.task;
      return;
    }
    const cancelled = Promise.withResolvers<void>();
    const cancel = () => cancelled.resolve();
    signal.addEventListener("abort", cancel, { once: true });
    await Promise.race([active.task.then(() => undefined), cancelled.promise]);
    signal.removeEventListener("abort", cancel);
  }

  #cancelFillParticipant(active: ActiveResourceFill, key: symbol, uri: ResourceUri): void {
    this.#settleFillParticipant(
      active,
      key,
      Result.err(
        new ResourceCancelled({
          uri,
          message: "Resource operation was cancelled",
        }),
      ),
    );
    this.#abortUnobservedFill(active);
  }

  #settleFillParticipant(
    active: ActiveResourceFill,
    key: symbol,
    result: ResultType<ResourceCacheV1, ResourceAccessError>,
  ): void {
    const participant = active.participants.get(key);
    if (participant === undefined) return;
    active.participants.delete(key);
    if (participant.signal !== undefined && participant.cancel !== undefined) {
      participant.signal.removeEventListener("abort", participant.cancel);
    }
    participant.controls.resolve(result);
  }

  #abortUnobservedFill(active: ActiveResourceFill): void {
    if (active.participants.size > 0 || !active.accepting) return;
    active.accepting = false;
    active.abortController.abort();
  }

  #rejectOversizedParticipants(
    active: ActiveResourceFill,
    bytes: number,
    kind: "response" | "observed",
  ): ResourceTooLarge | null {
    let lastFailure: ResourceTooLarge | null = null;
    for (const [key, participant] of active.participants) {
      const failure = reportedSizeFailure({
        uri: resourceUri(active.record),
        reportedBytes: bytes,
        maxBytes: participant.maxBytes,
        resourceMaxBytes: this.#limits.maxBytes,
      });
      if (failure === null) continue;
      lastFailure =
        kind === "response"
          ? failure
          : new ResourceTooLarge({
              uri: failure.uri,
              limit: failure.limit,
              limitKind: failure.limitKind,
              observedBytes: bytes,
              message: failure.message,
            });
      this.#settleFillParticipant(active, key, Result.err(lastFailure));
    }
    this.#abortUnobservedFill(active);
    return lastFailure;
  }

  async #settleCoalescedFill(resourceId: ResourceId, active: ActiveResourceFill): Promise<void> {
    const captured = await Result.tryPromise({
      try: () => active.task,
      catch: captureResourceFailure,
    });
    if (this.#fills.get(resourceId) === active) this.#fills.delete(resourceId);
    if (captured.isErr()) return this.#rejectCoalescedFill(active, captured.error);
    for (const key of active.participants.keys()) {
      this.#settleFillParticipant(active, key, captured.value);
    }
  }

  #rejectCoalescedFill(active: ActiveResourceFill, failure: ResourceCapturedFailure): never {
    for (const participant of active.participants.values()) {
      if (participant.signal !== undefined && participant.cancel !== undefined) {
        participant.signal.removeEventListener("abort", participant.cancel);
      }
      participant.controls.reject(failure.cause);
    }
    active.participants.clear();
    if (Panic.is(failure.cause)) return adaptToolResultToHost(Result.err(failure.cause));
    return adaptToolResultToHost(
      Result.err(new Panic({ message: "Resource cache fill rejected", cause: failure.cause })),
    );
  }

  async #fillRecord(
    active: ActiveResourceFill,
  ): Promise<ResultType<ResourceCacheV1, ResourceAccessError>> {
    const record = active.record;
    const uri = resourceUri(record);
    if (this.#closed)
      return Result.err(
        new ResourceCacheUnavailable({
          uri,
          retryable: true,
          message: "Resource service is closed",
        }),
      );
    const resolved = await this.#originAdapters.resolve({
      record,
      signal: active.abortController.signal,
    });
    if (resolved.isErr()) return Result.err(resolved.error);
    const downloaded = await this.#downloadOrigin(active, resolved.value.url, uri);
    if (downloaded.kind === "error") return Result.err(downloaded.error);
    if (downloaded.kind === "panic") {
      return adaptToolResultToHost(Result.err(downloaded.panic));
    }
    const blob = downloaded.blob;
    const next = { blob, cachedAt: this.#now() };
    if (active.participants.size === 0) {
      const removed = await this.#blobStore.delete(blob);
      const removalFailed = removed.match({ ok: () => false, err: () => true });
      if (removalFailed) return Result.err(storeAccessFailure(uri, "abandoned cache cleanup"));
      return Result.err(
        new ResourceCancelled({
          uri,
          message: "Resource cache fill has no active callers",
        }),
      );
    }
    const attached = this.#store.compareAndSwapCache({
      resourceId: record.resourceId,
      ...(record.cache === undefined ? {} : { expected: record.cache }),
      next,
    });
    if (attached.isErr()) {
      const removed = await this.#blobStore.delete(blob);
      const removalFailed = removed.match({ ok: () => false, err: () => true });
      if (removalFailed) {
        return Result.err(storeAccessFailure(uri, "duplicate cache cleanup"));
      }
      return Result.err(storeAccessFailure(uri, "cache publication"));
    }
    if (attached.value.kind === "attached") return Result.ok(next);
    const removed = await this.#blobStore.delete(blob);
    const removalFailed = removed.match({ ok: () => false, err: () => true });
    if (removalFailed) {
      return Result.err(storeAccessFailure(uri, "duplicate cache cleanup"));
    }
    const winning = attached.value.record?.cache;
    return winning === undefined
      ? Result.err(
          new ResourceNotFound({
            uri,
            message: "Resource is no longer retained",
          }),
        )
      : Result.ok(winning);
  }

  async #downloadOrigin(
    active: ActiveResourceFill,
    url: URL,
    uri: ResourceUri,
  ): Promise<ResourceOriginDownloadDecision> {
    for (let attempt = 0; attempt < RESOURCE_ORIGIN_DOWNLOAD_ATTEMPTS; attempt += 1) {
      active.observedBytes = 0;
      delete active.responseByteLength;
      const decision = await this.#downloadOriginAttempt(active, url, uri, attempt > 0);
      if (decision.kind !== "retry") return decision;
      if (this.#shouldRetryOriginDownload(active, attempt, uri, decision.phase)) continue;
      return { kind: "error", error: decision.terminalError };
    }
    return {
      kind: "error",
      error: new ResourceOriginUnavailable({
        uri,
        retryable: true,
        message: "Resource origin download failed",
      }),
    };
  }

  #shouldRetryOriginDownload(
    active: ActiveResourceFill,
    attempt: number,
    uri: ResourceUri,
    phase: "fetch" | "stream",
  ): boolean {
    if (attempt + 1 >= RESOURCE_ORIGIN_DOWNLOAD_ATTEMPTS) return false;
    if (active.participants.size === 0 || active.abortController.signal.aborted) return false;
    this.#logger?.debug("resource origin download retrying", { uri, phase });
    return true;
  }

  async #downloadOriginAttempt(
    active: ActiveResourceFill,
    url: URL,
    uri: ResourceUri,
    freshConnection: boolean,
  ): Promise<ResourceOriginDownloadAttemptDecision> {
    const signal = AbortSignal.any([
      active.abortController.signal,
      AbortSignal.timeout(RESOURCE_ORIGIN_ATTEMPT_TIMEOUT_MS),
    ]);
    const fetched = await Result.tryPromise({
      try: () =>
        this.#fetch(url, {
          redirect: "follow",
          signal,
          timeout: RESOURCE_ORIGIN_IDLE_TIMEOUT_MS,
          ...(freshConnection ? { keepalive: false } : {}),
        }),
      catch: captureResourceFailure,
    });
    if (fetched.isErr()) {
      return this.#originFetchFailureDecision(fetched.error, uri);
    }
    const response = fetched.value;
    if (!response.ok || response.body === null) {
      return this.#rejectUnreadableOriginResponse(response, uri);
    }
    const responseSizeFailure = await this.#applyOriginResponseSize(active, response);
    if (responseSizeFailure !== null) return { kind: "error", error: responseSizeFailure };

    let streamFailure: ResourceTooLarge | null = null;
    const sourceReader = response.body.getReader();
    const limitedSource = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        const chunk = await sourceReader.read();
        if (chunk.done) {
          controller.close();
          return;
        }
        active.observedBytes += chunk.value.byteLength;
        streamFailure = this.#rejectOversizedParticipants(active, active.observedBytes, "observed");
        if (active.participants.size === 0) {
          controller.error(streamFailure);
          return;
        }
        controller.enqueue(chunk.value);
      },
      cancel: async (reason) => sourceReader.cancel(reason),
    });
    const started = await this.#blobStore.startStagedUpload({
      source: limitedSource,
      stagingExpiresAt: Date.now() + RESOURCE_UPLOAD_STAGING_MS,
    });
    if (started.isErr()) {
      return this.#rejectOriginUploadStart(limitedSource, uri);
    }
    const completed = await started.value.completion;
    if (completed.isErr()) {
      if (streamFailure !== null) return { kind: "error", error: streamFailure };
      const terminalError = storeAccessFailure(uri, "cache upload");
      if (completed.error instanceof BlobUploadFailed && completed.error.reason === "source") {
        return { kind: "retry", phase: "stream", terminalError };
      }
      return { kind: "error", error: terminalError };
    }
    const blob = completed.value;
    if (blob.byteLength !== active.observedBytes)
      return this.#rejectMismatchedOriginBlob(blob, uri);
    const adopted = await this.#blobStore.adopt(started.value.handle);
    return adopted.match<ResourceOriginDownloadAttemptDecision>({
      ok: () => ({ kind: "blob", blob }),
      err: () => ({ kind: "error", error: storeAccessFailure(uri, "cache upload") }),
    });
  }

  #originFetchFailureDecision(
    failure: ResourceCapturedFailure,
    uri: ResourceUri,
  ): ResourceOriginDownloadAttemptDecision {
    if (Panic.is(failure.cause)) return { kind: "panic", panic: failure.cause };
    return {
      kind: "retry",
      phase: "fetch",
      terminalError: new ResourceOriginUnavailable({
        uri,
        retryable: true,
        message: "Resource origin download failed",
      }),
    };
  }

  async #rejectUnreadableOriginResponse(
    response: Response,
    uri: ResourceUri,
  ): Promise<ResourceOriginDownloadDecision> {
    await response.body?.cancel();
    return {
      kind: "error",
      error: new ResourceOriginUnavailable({
        uri,
        retryable: response.status === 408 || response.status === 429 || response.status >= 500,
        message: "Resource origin did not return readable bytes",
      }),
    };
  }

  async #applyOriginResponseSize(
    active: ActiveResourceFill,
    response: Response,
  ): Promise<ResourceTooLarge | null> {
    const contentLengthValue = response.headers.get("content-length");
    const contentLength =
      contentLengthValue !== null && /^\d+$/u.test(contentLengthValue)
        ? Number(contentLengthValue)
        : undefined;
    if (contentLength === undefined) return null;
    active.responseByteLength = contentLength;
    const failure = this.#rejectOversizedParticipants(active, contentLength, "response");
    if (active.participants.size > 0 || failure === null) return null;
    await response.body?.cancel();
    return failure;
  }

  async #rejectOriginUploadStart(
    source: ReadableStream<Uint8Array>,
    uri: ResourceUri,
  ): Promise<ResourceOriginDownloadDecision> {
    await source.cancel();
    return { kind: "error", error: storeAccessFailure(uri, "cache upload") };
  }

  async #rejectMismatchedOriginBlob(
    blob: BlobRefV1,
    uri: ResourceUri,
  ): Promise<ResourceOriginDownloadDecision> {
    const removed = await this.#blobStore.delete(blob);
    const removalFailed = removed.match({ ok: () => false, err: () => true });
    if (removalFailed) {
      return { kind: "error", error: storeAccessFailure(uri, "invalid cache cleanup") };
    }
    return {
      kind: "error",
      error: new ResourceIntegrityFailure({
        uri,
        reason: "Uploaded byte length does not match streamed bytes",
        message: "Resource cache verification failed",
      }),
    };
  }

  async #classifyOpened(
    opened: OpenedRecord,
    options: ResourceOpenOptions,
  ): Promise<ResultType<VerifiedResourceRead, ResourceAccessError>> {
    const uri = resourceUri(opened.record);
    const prefixResult = await readPrefix(opened.read.stream, this.#limits.sniffBytes);
    if (prefixResult.isErr()) {
      if (Panic.is(prefixResult.error.cause)) {
        await Result.tryPromise({
          try: () => opened.read.completion,
          catch: captureResourceFailure,
        });
        return adaptToolResultToHost(Result.err(prefixResult.error.cause));
      }
      const completion = await opened.read.completion;
      return completion.match<ResultType<VerifiedResourceRead, ResourceAccessError>>({
        ok: () =>
          Result.err(
            new ResourceIntegrityFailure({
              uri,
              reason: "stream_failed",
              message: "Resource stream failed during classification",
            }),
          ),
        err: (error) => Result.err(mapBlobReadTerminalError(uri, error)),
      });
    }
    const prefix = concatenateChunks(prefixResult.value.chunks);
    const classification = await classifyResourcePrefix({
      prefix,
      ...(opened.record.filename === undefined ? {} : { filename: opened.record.filename }),
    });
    if (!classificationMatches(classification, options.expected)) {
      await prefixResult.value.reader.cancel();
      await opened.read.completion;
      return Result.err(
        new ResourceUnsupportedClassification({
          uri,
          expected: options.expected ?? "any",
          ...(classification.mediaType === undefined
            ? {}
            : { detectedMediaType: classification.mediaType }),
          message: `Resource is ${classification.kind}, not ${options.expected ?? "the expected type"}`,
        }),
      );
    }
    const detectedMediaType = classificationMediaType(classification);
    if (
      opened.record.detectedMediaType !== undefined &&
      detectedMediaType !== opened.record.detectedMediaType
    ) {
      await prefixResult.value.reader.cancel();
      await opened.read.completion;
      if (opened.record.cache !== undefined) {
        const removed = await this.#blobStore.delete(opened.record.cache.blob);
        const removalFailed = removed.match({
          ok: () => false,
          err: () => true,
        });
        if (removalFailed) {
          return Result.err(storeAccessFailure(uri, "stale cache cleanup"));
        }
        const cleared = this.#store.clearCache({
          resourceId: opened.record.resourceId,
          expected: opened.record.cache,
        });
        const clearFailed = cleared.match({ ok: () => false, err: () => true });
        if (clearFailed) return Result.err(storeAccessFailure(uri, "stale cache repair"));
      }
      return Result.err(
        new ResourceIntegrityFailure({
          uri,
          reason: "Detected media type changed",
          message: "Resource classification no longer matches its retained record",
        }),
      );
    }
    return Result.ok(
      this.#replayVerifiedRead(
        opened,
        prefixResult.value,
        classification,
        options.expected === "text",
        options.signal,
      ),
    );
  }

  #replayVerifiedRead(
    opened: OpenedRecord,
    prefix: PrefixRead,
    classification: ResourceClassification,
    validateUtf8: boolean,
    signal: AbortSignal | undefined,
  ): VerifiedResourceRead {
    const uri = resourceUri(opened.record);
    const validationControls = Promise.withResolvers<ResultType<void, ResourceAccessError>>();
    const validator =
      validateUtf8 && classification.kind === "text" ? createUtf8ResourceValidator() : undefined;
    const replay = [
      ...prefix.chunks,
      ...(prefix.remainder === undefined ? [] : [prefix.remainder]),
    ];
    let index = 0;
    let settled = false;
    const settle = (result: ResultType<void, ResourceAccessError>): void => {
      if (settled) return;
      settled = true;
      validationControls.resolve(result);
    };
    const stream = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        if (signal?.aborted) {
          const error = new ResourceCancelled({
            uri,
            message: "Resource operation was cancelled",
          });
          settle(Result.err(error));
          await prefix.reader.cancel();
          controller.error(error);
          return;
        }
        const pulled: ResultType<
          Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>,
          ResourceCapturedFailure
        > = index < replay.length
          ? Result.ok({ done: false, value: replay[index++]! })
          : await Result.tryPromise({
              try: () => prefix.reader.read(),
              catch: captureResourceFailure,
            });
        if (pulled.isErr()) {
          // Validation found nothing wrong. Settling it lets completion report the blob's own
          // terminal error instead of waiting forever after the stream fails.
          settle(Result.ok(undefined));
          controller.error(pulled.error.cause);
          return;
        }
        const next = pulled.value;
        if (next.done) {
          const validation = validator?.finish() ?? Result.ok(undefined);
          if (validation.isErr()) {
            const error = new ResourceUnsupportedClassification({
              uri,
              expected: "text",
              detectedMediaType: classification.mediaType,
              message: "Resource text is not valid UTF-8",
            });
            settle(Result.err(error));
            controller.error(error);
            return;
          }
          settle(Result.ok(undefined));
          controller.close();
          return;
        }
        const observed = validator?.observe(next.value) ?? Result.ok(undefined);
        const invalid = observed.match({ ok: () => false, err: () => true });
        if (invalid) {
          const error = new ResourceUnsupportedClassification({
            uri,
            expected: "text",
            detectedMediaType: classification.mediaType,
            message: "Resource text is not valid UTF-8",
          });
          settle(Result.err(error));
          await prefix.reader.cancel();
          controller.error(error);
          return;
        }
        controller.enqueue(next.value);
      },
      cancel: async () => {
        settle(
          Result.err(
            new ResourceCancelled({
              uri,
              message: "Resource read was cancelled",
            }),
          ),
        );
        await prefix.reader.cancel();
      },
    });
    const completion = this.#completeVerifiedRead(
      opened,
      classification,
      validator !== undefined,
      validationControls.promise,
    );
    return {
      descriptor: resourceDescriptorFromRecord(opened.record),
      classification,
      blob: opened.read.ref,
      stream,
      completion,
    };
  }

  async #completeVerifiedRead(
    opened: OpenedRecord,
    classification: ResourceClassification,
    validatedText: boolean,
    validation: Promise<ResultType<void, ResourceAccessError>>,
  ): Promise<ResultType<ResourceReadComplete, ResourceAccessError>> {
    const uri = resourceUri(opened.record);
    const settled = await Promise.all([opened.read.completion, validation]);
    const blobCompletion = settled[0];
    const validationResult = settled[1];
    const validationError = validationResult.match({
      ok: () => null,
      err: (error) => error,
    });
    if (validationError) return Result.err(validationError);
    if (blobCompletion.isErr()) {
      if (
        blobCompletion.error instanceof BlobIntegrityFailure &&
        opened.cachedReference !== undefined
      ) {
        const repaired = await this.#repairTerminalCache(opened.record, opened.cachedReference);
        const repairError = repaired.match({
          ok: () => null,
          err: (error) => error,
        });
        if (repairError !== null) {
          this.#logger?.debug("resource terminal cache repair failed", {
            uri,
            errorTag: repairError._tag,
          });
        }
      }
      return Result.err(mapBlobReadTerminalError(uri, blobCompletion.error));
    }
    const detectedMediaType = classificationMediaType(classification);
    if (
      detectedMediaType !== undefined &&
      opened.record.detectedMediaType === undefined &&
      (classification.kind !== "text" || validatedText)
    ) {
      const recorded = this.#store.recordDetectedMediaType({
        resourceId: opened.record.resourceId,
        next: detectedMediaType,
      });
      const failed = recorded.match({ ok: () => false, err: () => true });
      if (failed) return Result.err(storeAccessFailure(uri, "classification persistence"));
    }
    return Result.ok(blobCompletion.value);
  }

  async #repairTerminalCache(
    record: ResourceRecordV1,
    expected: ResourceCacheV1,
  ): Promise<ResultType<void, ResourceAccessError>> {
    const uri = resourceUri(record);
    const removed = await this.#blobStore.delete(expected.blob);
    const removalFailed = removed.match({ ok: () => false, err: () => true });
    if (removalFailed) return Result.err(storeAccessFailure(uri, "stale cache cleanup"));
    const cleared = this.#store.clearCache({
      resourceId: record.resourceId,
      expected,
    });
    if (cleared.isErr()) {
      return Result.err(storeAccessFailure(uri, "stale cache repair"));
    }
    if (!cleared.value) return Result.ok(undefined);
    const { cache: _cache, ...uncachedRecord } = record;
    return (await this.#coalescedFill(uncachedRecord, this.#limits.maxBytes, undefined)).map(
      () => undefined,
    );
  }

  async #writeMaterializedFile(input: {
    readonly uri: string;
    readonly path: string;
    readonly read: VerifiedResourceRead;
    readonly file: Awaited<ReturnType<typeof fs.open>>;
    readonly signal?: AbortSignal;
  }): Promise<ResultType<ResourceReadComplete, ResourceAccessError>> {
    const reader = input.read.stream.getReader();
    let writeFailure: ResourceAccessError | null = null;
    let done = false;
    while (!done && writeFailure === null) {
      if (input.signal?.aborted) {
        writeFailure = new ResourceCancelled({
          uri: input.uri,
          message: "Resource materialization was cancelled",
        });
        await reader.cancel();
        break;
      }
      const readChunk = await Result.tryPromise({
        try: () => reader.read(),
        catch: captureResourceFailure,
      });
      if (readChunk.isErr()) {
        if (Panic.is(readChunk.error.cause)) {
          return adaptToolResultToHost(Result.err(readChunk.error.cause));
        }
        writeFailure = new ResourceWriteFailed({
          uri: input.uri,
          path: input.path,
          message: "Resource stream failed during materialization",
        });
        break;
      }
      if (readChunk.value.done) {
        done = true;
        break;
      }
      const value = readChunk.value.value;
      let offset = 0;
      while (offset < value.byteLength && writeFailure === null) {
        const wrote = await Result.tryPromise({
          try: () => input.file.write(value, offset),
          catch: captureResourceFailure,
        });
        if (wrote.isErr()) {
          if (Panic.is(wrote.error.cause)) {
            return adaptToolResultToHost(Result.err(wrote.error.cause));
          }
          writeFailure = new ResourceWriteFailed({
            uri: input.uri,
            path: input.path,
            message: "Could not write materialized resource",
          });
          break;
        }
        offset += wrote.value.bytesWritten;
      }
    }
    const closed = await Result.tryPromise({
      try: () => input.file.close(),
      catch: captureResourceFailure,
    });
    let closeFailed = false;
    if (closed.isErr()) {
      if (Panic.is(closed.error.cause)) {
        return adaptToolResultToHost(Result.err(closed.error.cause));
      }
      closeFailed = true;
    }
    const completion = await input.read.completion;
    const completionError = completion.match({
      ok: () => null,
      err: (error) => error,
    });
    const finalError =
      writeFailure ??
      completionError ??
      (closeFailed
        ? new ResourceWriteFailed({
            uri: input.uri,
            path: input.path,
            message: "Could not close materialized resource",
          })
        : null);
    if (finalError !== null) {
      await Result.tryPromise({
        try: () => fs.unlink(input.path),
        catch: () => undefined,
      });
      return Result.err(finalError);
    }
    return completion;
  }
}

async function readPrefix(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<ResultType<PrefixRead, ResourceCapturedFailure>> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  while (byteLength < maxBytes) {
    const captured = await Result.tryPromise({
      try: () => reader.read(),
      catch: captureResourceFailure,
    });
    if (captured.isErr()) return Result.err(captured.error);
    if (captured.value.done) break;
    const chunk = captured.value.value;
    const remaining = maxBytes - byteLength;
    if (chunk.byteLength <= remaining) {
      chunks.push(chunk);
      byteLength += chunk.byteLength;
      continue;
    }
    chunks.push(chunk.subarray(0, remaining));
    return Result.ok({
      chunks,
      remainder: chunk.subarray(remaining),
      reader,
    });
  }
  return Result.ok({ chunks, reader });
}

function concatenateChunks(chunks: readonly Uint8Array[]): Uint8Array {
  const byteLength = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  const bytes = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function cancelVerifiedResourceRead(read: VerifiedResourceRead): Promise<void> {
  const cancelled = await Result.tryPromise({
    try: () => read.stream.cancel(),
    catch: captureResourceFailure,
  });
  const panic = cancelled.match({
    ok: () => null,
    err: (failure) => (Panic.is(failure.cause) ? failure.cause : null),
  });
  await read.completion;
  if (panic !== null) return adaptToolResultToHost(Result.err(panic));
}

export async function consumeVerifiedResourceRead(
  read: VerifiedResourceRead,
): Promise<ResultType<Uint8Array, ResourceAccessError>> {
  const reader = read.stream.getReader();
  const chunks: Uint8Array[] = [];
  let streamFailed = false;
  let done = false;
  while (!done && !streamFailed) {
    const captured = await Result.tryPromise({
      try: () => reader.read(),
      catch: captureResourceFailure,
    });
    if (captured.isErr()) {
      if (Panic.is(captured.error.cause)) {
        return adaptToolResultToHost(Result.err(captured.error.cause));
      }
      streamFailed = true;
      break;
    }
    if (captured.value.done) {
      done = true;
      break;
    }
    chunks.push(captured.value.value);
  }
  const completed = await read.completion;
  const completionError = completed.match({
    ok: () => null,
    err: (error) => error,
  });
  if (completionError !== null) return Result.err(completionError);
  if (streamFailed) {
    return Result.err(
      new ResourceIntegrityFailure({
        uri: read.descriptor.uri,
        reason: "stream_failed",
        message: "Resource stream failed",
      }),
    );
  }
  return Result.ok(concatenateChunks(chunks));
}
