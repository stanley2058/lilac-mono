import type { NativeClerkAuthenticator } from "./auth-clerk";
import type { NativeAuthError } from "./auth";
import { agentIdentity, nativeUserDisplay } from "@stanley2058/lilac-native-store/identity";
import { readPreviewPrefix, textPreview } from "./resource-preview";
import { isHeic } from "@stanley2058/lilac-transcript/resource/heic";
import { classifyResourcePrefix } from "@stanley2058/lilac-transcript/resource/resource-mime";
import type { PersistedDataError } from "@stanley2058/lilac-utils";
import { materializeBlobRead, type BlobStore } from "@stanley2058/lilac-blob-storage";
import type { ExternalFile } from "./search-external";
import { Result, TaggedError, type Result as ResultType } from "better-result";

import {
  createResourceId,
  formatResourceUri,
  parseResourceUri,
  RESOURCE_MAX_BYTES,
  RESOURCE_MODEL_INLINE_MAX_BYTES,
  type ResourceId,
  type ResourceRecordV1,
} from "@stanley2058/lilac-transcript/resource/contracts";
import {
  ResourceNotFound,
  type ResourceStoreFailure,
} from "@stanley2058/lilac-transcript/resource/errors";
import {
  consumeVerifiedResourceRead,
  type ResourceAccess,
  type ResourceMaterializeOptions,
  type ResourceOpenOptions,
  type VerifiedResourceRead,
} from "@stanley2058/lilac-transcript/resource/service";
import type { ResourceStore } from "@stanley2058/lilac-transcript/resource/store";
import type {
  NativeThreadRecord,
  NativeUploadRecord,
  NativeUser,
} from "@stanley2058/lilac-native-store/codec";
import {
  nativeFailure,
  type NativeStoreFailure,
  type NativeStoreFailureCode,
} from "@stanley2058/lilac-native-store/errors";
import { cutResourceName } from "./output-projection";
import { NATIVE_UPLOAD_STAGING_MS } from "@stanley2058/lilac-native-store/upload-staging";
import {
  DISPLAY_SOURCE_MAX_BYTES,
  type DisplaySize,
  type DisplaySource,
  isResizableImage,
  NativeDisplayImages,
} from "./display-image";

type NativeResourceStateError = NativeStoreFailure | PersistedDataError;
export class NativeUploadSettlementFailed extends TaggedError("NativeUploadSettlementFailed")<{
  readonly uploadFailure: NativeResourceStateError;
  readonly settlementFailure: NativeResourceStateError;
  readonly message: string;
}> {}
export type NativeResourceError =
  | NativeResourceStateError
  | NativeUploadSettlementFailed
  | NativeAuthError;
type NativeResult<T> = ResultType<T, NativeResourceError>;
type NativeStateResult<T> = ResultType<T, NativeResourceStateError>;
type HttpResourceRead = {
  stream: ReadableStream<Uint8Array>;
  completion: Promise<NativeStateResult<void>>;
  sha256: string;
  size: number;
  mediaType: string;
  filename: string;
};

export interface NativeUploadStore {
  hasDeferredUpload(uploadId: string): NativeStateResult<boolean>;
  skipUnreadable<T, E extends Error>(
    id: string,
    result: ResultType<T, E>,
  ): ResultType<T | undefined, E>;
  setUserProfile?(
    actorId: string,
    input: { avatar?: NativeUser["avatar"] | null; providerAvatarUrl?: string | null },
  ): NativeStateResult<NativeUser>;
  setAgentIdentity?(
    actorId: string,
    input: { displayName?: string; avatar?: NativeUser["avatar"] | null },
  ): NativeStateResult<NativeUser>;
  getUser(actorId: string): NativeStateResult<NativeUser>;
  getThreadRecord(threadId: string): NativeStateResult<NativeThreadRecord>;
  authorizeThread(
    actorId: string,
    threadId: string,
    edit?: boolean,
  ): NativeStateResult<NativeThreadRecord>;
  reserveUpload(
    actorId: string,
    input: {
      threadId: string;
      filename: string;
      mediaType: string;
      size: number;
      commandId?: string;
    },
  ): NativeStateResult<NativeUploadRecord>;
  getUpload(uploadId: string): NativeStateResult<NativeUploadRecord>;
  readUpload(actorId: string, uploadId: string): NativeStateResult<NativeUploadRecord>;
  claimUpload(actorId: string, uploadId: string): NativeStateResult<NativeUploadRecord>;
  settleUpload(
    uploadId: string,
    input: {
      attempt: number;
      historyGeneration: number;
      state: "ready" | "failed";
      resourceUri?: string;
    },
  ): NativeStateResult<NativeUploadRecord>;
}

export interface NativeResourceReferences {
  retainNativeResource(input: {
    uploadId: string;
    threadId: string;
    resourceId: ResourceId;
  }): ResultType<void, ResourceStoreFailure>;
  releaseNativeResource(uploadId: string): ResultType<void, ResourceStoreFailure>;
  listNativeResourceReferences(): ResultType<
    readonly { uploadId: string; threadId: string; resourceId: ResourceId }[],
    ResourceStoreFailure
  >;
}

export type NativeResourceProgress = {
  uploadId: string;
  threadId: string;
  transferred: number;
  size: number;
};
export type NativeModelAttachment =
  | { type: "resource"; uri: string; filename: string; mediaType: string }
  | { type: "image"; image: Uint8Array; mediaType: string }
  | { type: "file"; data: Uint8Array; mediaType: string; filename: string };

export class NativeResourceService {
  readonly #active = new Map<
    string,
    { controller: AbortController; completion: Promise<NativeResult<NativeUploadRecord>> }
  >();
  #stopped = false;
  readonly #now: () => number;
  readonly #displayImages: NativeDisplayImages;
  // Display reads outlive the request that started them, so shutdown cancels them here.
  readonly #displayReads = new AbortController();
  constructor(
    readonly dependencies: {
      native: NativeUploadStore;
      profileProvider?: Pick<NativeClerkAuthenticator, "updateAvatar">;
      resources: ResourceStore & NativeResourceReferences;
      access: ResourceAccess;
      blobs: BlobStore;
      externalFile?: (actorId: string, id: string) => NativeStateResult<ExternalFile>;
      now?: () => number;
      onProgress?: (progress: NativeResourceProgress) => void;
      reportFatalError: (error: Error) => void;
    },
  ) {
    this.#now = dependencies.now ?? Date.now;
    this.#displayImages = new NativeDisplayImages(dependencies.reportFatalError);
  }

  reserve(
    actorId: string,
    input: {
      threadId: string;
      filename: string;
      mediaType: string;
      size: number;
      commandId?: string;
    },
  ): NativeResult<NativeUploadRecord> {
    if (this.#stopped) return Result.err(nativeFailure("stale", "Uploads are shutting down"));
    if (!Number.isSafeInteger(input.size) || input.size < 0 || input.size > RESOURCE_MAX_BYTES)
      return Result.err(nativeFailure("invalid", "File exceeds the upload size limit"));
    if (
      !input.filename.trim() ||
      input.filename.length > 1024 ||
      ["\r", "\n", "\0"].some((character) => input.filename.includes(character))
    )
      return Result.err(nativeFailure("invalid", "Invalid filename"));
    if (input.mediaType.length > 256)
      return Result.err(nativeFailure("invalid", "Invalid media type"));
    return this.dependencies.native.reserveUpload(actorId, {
      ...input,
      filename: cutResourceName(input.filename),
      mediaType:
        input.mediaType.split(";", 1)[0]?.trim().toLowerCase() || "application/octet-stream",
    });
  }

  async ingest(
    actorId: string,
    threadId: string,
    input: { filename: string; mediaType: string; bytes: Uint8Array },
  ): Promise<NativeResult<NativeUploadRecord>> {
    const reservation = this.reserve(actorId, {
      threadId,
      filename: input.filename,
      mediaType: input.mediaType,
      size: input.bytes.byteLength,
    });
    const upload = reservation.match({ ok: (value) => value, err: () => null });
    if (!upload) return reservation;
    const bytes = input.bytes;
    return this.upload(
      actorId,
      upload.id,
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
    );
  }

  get(actorId: string, uploadId: string): NativeResult<NativeUploadRecord> {
    return this.dependencies.native.readUpload(actorId, uploadId);
  }

  async upload(
    actorId: string,
    uploadId: string,
    source: ReadableStream<Uint8Array>,
    signal?: AbortSignal,
  ): Promise<NativeResult<NativeUploadRecord>> {
    if (this.#stopped) return Result.err(nativeFailure("stale", "Uploads are shutting down"));
    if (this.#active.has(uploadId))
      return Result.err(nativeFailure("conflict", "This file is already uploading"));
    const existing = this.dependencies.native
      .getUpload(uploadId)
      .match({ ok: (value) => value, err: () => null });
    if (existing?.state === "ready") {
      if (existing.ownerId !== actorId)
        return Result.err(nativeFailure("forbidden", "Only the uploader can complete this file"));
      return this.dependencies.native
        .authorizeThread(actorId, existing.threadId, true)
        .map(() => existing);
    }
    const claim = this.dependencies.native.claimUpload(actorId, uploadId);
    const claimed = claim.match({ ok: (value) => value, err: () => null });
    if (claimed === null) return claim;
    const controller = new AbortController();
    const combinedSignal = signal
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;
    const completion = this.#completeUpload(actorId, claimed, source, combinedSignal);
    this.#active.set(uploadId, { controller, completion });
    const outcome = await completion;
    this.#active.delete(uploadId);
    return outcome;
  }

  async #completeUpload(
    actorId: string,
    claimed: NativeUploadRecord,
    source: ReadableStream<Uint8Array>,
    signal: AbortSignal,
  ): Promise<NativeResult<NativeUploadRecord>> {
    const operation = await this.#uploadClaimed(actorId, claimed, source, signal);
    const uploadFailure = operation.match({ ok: () => null, err: (error) => error });
    if (uploadFailure === null) return operation;
    const settlement = this.dependencies.native.settleUpload(claimed.id, {
      attempt: claimed.attempt,
      historyGeneration: claimed.historyGeneration,
      state: "failed",
    });
    const settlementFailure = settlement.match({ ok: () => null, err: (error) => error });
    if (settlementFailure === null) return operation;
    if (
      settlementFailure._tag === "NativeStoreFailure" &&
      (settlementFailure.code === "stale" || settlementFailure.code === "not-found")
    )
      return operation;
    return Result.err(
      new NativeUploadSettlementFailed({
        uploadFailure,
        settlementFailure,
        message: "Upload failed and its failure state could not be persisted",
      }),
    );
  }

  async stop(): Promise<NativeResult<void>> {
    this.#stopped = true;
    this.#displayReads.abort();
    await this.#displayImages.drain();
    const active = [...this.#active.values()];
    for (const upload of active) upload.controller.abort();
    const outcomes = await Promise.all(active.map((upload) => upload.completion));
    for (const outcome of outcomes) {
      const failure = outcome.match({ ok: () => null, err: (error) => error });
      if (failure?._tag === "NativeUploadSettlementFailed") return Result.err(failure);
    }
    return Result.ok(undefined);
  }

  async #uploadClaimed(
    actorId: string,
    upload: NativeUploadRecord,
    source: ReadableStream<Uint8Array>,
    signal?: AbortSignal,
  ): Promise<NativeStateResult<NativeUploadRecord>> {
    return Result.gen(async function* () {
      const bounded = this.#uploadStream(upload, source, signal);
      const transfer = yield* Result.await(
        this.dependencies.blobs
          .startStagedUpload({
            source: bounded,
            stagingExpiresAt: this.#now() + NATIVE_UPLOAD_STAGING_MS,
            expectedByteLength: upload.size,
          })
          .then((result) =>
            result.mapError(() => nativeFailure("invalid", "Upload could not start")),
          ),
      );
      const blob = yield* Result.await(
        transfer.completion.then((result) =>
          result.mapError(() =>
            nativeFailure("invalid", "Upload was interrupted or did not match its declared size"),
          ),
        ),
      );
      yield* this.dependencies.native.authorizeThread(actorId, upload.threadId, true);
      const current = yield* this.dependencies.native.getUpload(upload.id);
      if (
        current.state === "canceled" ||
        current.attempt !== upload.attempt ||
        current.historyGeneration !== upload.historyGeneration
      )
        return Result.err(nativeFailure("stale", "Upload no longer belongs to an active input"));
      const registered = yield* this.dependencies.resources
        .registerOrGet({
          candidateResourceId: createResourceId(),
          origin: {
            version: 1,
            kind: "native-upload",
            threadId: upload.threadId,
            uploadId: upload.id,
            uploaderId: actorId,
          },
          filename: upload.filename,
          declaredMediaType: upload.mediaType,
          reportedByteLength: upload.size,
          createdAt: this.#now(),
        })
        .mapError(() => nativeFailure("sqlite", "File metadata could not be stored"));
      if (registered.kind === "collision")
        return Result.err(
          nativeFailure("conflict", "Upload resource identity collided; retry the transfer"),
        );
      const record = registered.record;
      yield* this.dependencies.resources
        .retainNativeResource({
          uploadId: upload.id,
          threadId: upload.threadId,
          resourceId: record.resourceId,
        })
        .mapError(() => nativeFailure("sqlite", "File ownership could not be stored"));
      const adopted = yield* Result.await(
        this.dependencies.blobs
          .adopt(transfer.handle)
          .then((result) =>
            result.mapError(() => nativeFailure("invalid", "Uploaded bytes are unavailable")),
          ),
      );
      const attachment = this.dependencies.resources.compareAndSwapCache({
        resourceId: record.resourceId,
        ...(record.cache ? { expected: record.cache } : {}),
        next: { blob: adopted, cachedAt: this.#now() },
      });
      const attached = attachment.match({
        ok: (value) => value.kind === "attached",
        err: () => false,
      });
      if (!attached) {
        yield* Result.await(
          this.dependencies.blobs
            .delete(adopted)
            .then((result) =>
              result.mapError(() =>
                nativeFailure("sqlite", "Discarded upload bytes could not be released"),
              ),
            ),
        );
        return Result.err(nativeFailure("stale", "File was removed while uploading"));
      }
      if (record.cache && record.cache.blob.objectId !== blob.objectId)
        yield* Result.await(
          this.dependencies.blobs
            .delete(record.cache.blob)
            .then((result) =>
              result.mapError(() =>
                nativeFailure("sqlite", "Previous upload bytes could not be released"),
              ),
            ),
        );
      return this.dependencies.native.settleUpload(upload.id, {
        attempt: upload.attempt,
        historyGeneration: upload.historyGeneration,
        state: "ready",
        resourceUri: formatResourceUri(record.resourceId),
      });
    }, this);
  }

  #uploadStream(
    upload: NativeUploadRecord,
    source: ReadableStream<Uint8Array>,
    signal?: AbortSignal,
  ): ReadableStream<Uint8Array> {
    let transferred = 0;
    let lastReportedAt = 0;
    const now = this.#now;
    const onProgress = this.dependencies.onProgress;
    return source.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          if (signal?.aborted) {
            signalNativeResourceStreamFailure(
              controller,
              nativeFailure("stale", "Upload canceled"),
            );
            return;
          }
          transferred += chunk.byteLength;
          if (transferred > upload.size || transferred > RESOURCE_MAX_BYTES) {
            signalNativeResourceStreamFailure(
              controller,
              nativeFailure("invalid", "Upload exceeds its declared size"),
            );
            return;
          }
          const at = now();
          if (at - lastReportedAt >= 250 || transferred === upload.size) {
            lastReportedAt = at;
            onProgress?.({
              uploadId: upload.id,
              threadId: upload.threadId,
              transferred,
              size: upload.size,
            });
          }
          controller.enqueue(chunk);
        },
      }),
      signal ? { signal } : undefined,
    );
  }

  authorize(actorId: string, uri: string): NativeResult<ResourceRecordV1> {
    return Result.gen(function* () {
      const id = yield* parseResourceUri(uri).mapError(() =>
        nativeFailure("invalid", "Invalid resource reference"),
      );
      const record = yield* this.dependencies.resources
        .getRetained(id)
        .mapError(() => nativeFailure("sqlite", "File metadata is unavailable"));
      if (!record) return Result.err(nativeFailure("not-found", "File is unavailable"));
      if (record.origin.kind === "discord-attachment") {
        const user = yield* this.dependencies.native.getUser(actorId);
        if (user.role !== "owner")
          return Result.err(
            nativeFailure("forbidden", "Only the owner can read external attachments"),
          );
        return Result.ok(record);
      }
      yield* this.dependencies.native.authorizeThread(actorId, record.origin.threadId);
      const upload = yield* this.dependencies.native.readUpload(actorId, record.origin.uploadId);
      if (upload.state !== "ready" || upload.resourceUri !== uri)
        return Result.err(nativeFailure("not-found", "File is unavailable"));
      return Result.ok(record);
    }, this);
  }

  validateReference(actorId: string, destinationThreadId: string, uri: string): NativeResult<void> {
    return Result.gen(function* () {
      yield* this.dependencies.native.authorizeThread(actorId, destinationThreadId, true);
      yield* this.authorize(actorId, uri);
      return Result.ok(undefined);
    }, this);
  }

  async open(
    actorId: string,
    uri: string,
    signal?: AbortSignal,
    maxBytes = RESOURCE_MAX_BYTES,
  ): Promise<NativeResult<VerifiedResourceRead>> {
    const authorization = this.authorize(actorId, uri);
    const error = authorization.match({ ok: () => null, err: (failure) => failure });
    if (error) return Result.err(error);
    return (
      await this.dependencies.access.open(uri, {
        maxBytes,
        expected: "any",
        ...(signal ? { signal } : {}),
      })
    ).mapError(() => nativeFailure("not-found", "File bytes are unavailable"));
  }

  async readBytes(
    actorId: string,
    uri: string,
  ): Promise<NativeResult<{ bytes: Uint8Array; mediaType: string }>> {
    return Result.gen(async function* () {
      const read = yield* Result.await(this.open(actorId, uri));
      const bytes = yield* Result.await(
        consumeVerifiedResourceRead(read).then((result) =>
          result.mapError(() => nativeFailure("invalid", "File verification failed")),
        ),
      );
      return Result.ok({
        bytes,
        mediaType: read.classification.mediaType ?? "application/octet-stream",
      });
    }, this);
  }

  scopedAccess(actorId: string): ResourceAccess {
    const verify = (uri: string) =>
      this.authorize(actorId, uri).mapError(
        () => new ResourceNotFound({ uri, message: "Resource is unavailable to this thread" }),
      );
    return {
      describe: (uri) => {
        return verify(uri).andThen(() => this.dependencies.access.describe(uri));
      },
      open: async (uri: string, options: ResourceOpenOptions) => {
        const authorization = verify(uri);
        const error = authorization.match({ ok: () => null, err: (failure) => failure });
        if (error) return Result.err(error);
        return this.dependencies.access.open(uri, options);
      },
      materialize: async (uri: string, options: ResourceMaterializeOptions) => {
        const authorization = verify(uri);
        const error = authorization.match({ ok: () => null, err: (failure) => failure });
        if (error) return Result.err(error);
        return this.dependencies.access.materialize(uri, options);
      },
    };
  }

  async modelAttachment(
    actorId: string,
    uri: string,
    supports: (mediaType: string) => boolean,
  ): Promise<NativeResult<NativeModelAttachment>> {
    return Result.gen(async function* () {
      const record = yield* this.authorize(actorId, uri);
      const fallback: NativeModelAttachment = {
        type: "resource",
        uri,
        filename: record.filename ?? "attachment",
        mediaType:
          record.detectedMediaType ?? record.declaredMediaType ?? "application/octet-stream",
      };
      if (
        (record.cache?.blob.byteLength ?? Infinity) > RESOURCE_MODEL_INLINE_MAX_BYTES ||
        !supports(fallback.mediaType)
      )
        return Result.ok(fallback);
      const read = yield* Result.await(this.open(actorId, uri));
      const bytes = yield* Result.await(
        consumeVerifiedResourceRead(read).then((result) =>
          result.mapError(() => nativeFailure("invalid", "File verification failed")),
        ),
      );
      const mediaType = read.classification.mediaType ?? "application/octet-stream";
      if (!supports(mediaType)) return Result.ok(fallback);
      if (read.classification.kind === "image")
        return Result.ok<NativeModelAttachment>({ type: "image", image: bytes, mediaType });
      return Result.ok<NativeModelAttachment>({
        type: "file",
        data: bytes,
        mediaType,
        filename: fallback.filename,
      });
    }, this);
  }

  async handleAvatar(request: Request, actorId: string, targetId = "lilac"): Promise<Response> {
    const result = await Result.gen(async function* () {
      const actor = yield* this.dependencies.native.getUser(actorId);
      const identity = yield* this.dependencies.native.getUser(targetId);
      if (request.method === "GET") {
        if (!identity.avatar)
          return Result.err(nativeFailure("not-found", "Avatar is unavailable"));
        const avatar = identity.avatar;
        const etag = `"${avatar.blob.sha256}"`;
        const currentRevision =
          new URL(request.url).searchParams.get("revision") === avatar.blob.sha256;
        const headers = {
          "Content-Type": avatar.mediaType,
          "Cache-Control": currentRevision
            ? "private, max-age=86400, immutable"
            : "private, no-cache",
          ETag: etag,
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "sandbox; default-src 'none'",
        };
        if (request.headers.get("if-none-match") === etag)
          return Result.ok(new Response(null, { status: 304, headers }));
        const opened = yield* Result.await(
          this.dependencies.blobs
            .open(avatar.blob)
            .then((value) =>
              value.mapError(() => nativeFailure("not-found", "Avatar is unavailable")),
            ),
        );
        const bytes = yield* Result.await(
          Result.tryPromise({
            try: () => new Response(opened.stream).arrayBuffer(),
            catch: () => nativeFailure("not-found", "Avatar is unavailable"),
          }),
        );
        yield* Result.await(
          opened.completion.then((value) =>
            value.mapError(() => nativeFailure("invalid", "Avatar verification failed")),
          ),
        );
        return Result.ok(new Response(bytes, { headers }));
      }
      if (targetId !== "lilac" && (targetId !== actorId || actor.role === "service"))
        return Result.err(nativeFailure("forbidden", "You can only edit your own profile"));
      if (targetId === "lilac" && actor.role !== "owner")
        return Result.err(nativeFailure("forbidden", "Only the owner can change agent identity"));
      const update = (
        targetId === "lilac"
          ? this.dependencies.native.setAgentIdentity
          : this.dependencies.native.setUserProfile
      )?.bind(this.dependencies.native);
      const project = targetId === "lilac" ? agentIdentity : nativeUserDisplay;
      const provider = targetId !== "lilac" ? this.dependencies.profileProvider : undefined;
      if (!update) return Result.err(nativeFailure("invalid", "Agent identity is unavailable"));
      if (request.method === "DELETE") {
        if (provider)
          return Result.ok(yield* Result.await(this.updateProviderAvatar(identity, null)));
        const changed = yield* update(actorId, { avatar: null });
        if (identity.avatar)
          yield* Result.await(
            this.dependencies.blobs
              .delete(identity.avatar.blob)
              .then((value) =>
                value.mapError(() =>
                  nativeFailure("sqlite", "Previous avatar could not be removed"),
                ),
              ),
          );
        return Result.ok(
          Response.json(project(changed), { headers: { "Cache-Control": "no-store" } }),
        );
      }
      if (request.method !== "PUT") return Result.ok(new Response(null, { status: 405 }));
      const size = Number(request.headers.get("content-length"));
      if (size > 2_097_152) return Result.err(nativeFailure("invalid", "Avatar exceeds 2 MiB"));
      if (!request.body) return Result.err(nativeFailure("invalid", "Avatar bytes are required"));
      const bytes = yield* Result.await(readAvatarBytes(request.body));
      const classification = yield* Result.await(
        Result.tryPromise({
          try: () =>
            classifyResourcePrefix({
              prefix: bytes,
              filename: "avatar",
              declaredMediaType: request.headers.get("content-type") ?? undefined,
            }),
          catch: () => nativeFailure("invalid", "Avatar could not be read"),
        }),
      );
      const mediaType = classification.mediaType;
      if (
        mediaType !== "image/png" &&
        mediaType !== "image/jpeg" &&
        mediaType !== "image/webp" &&
        mediaType !== "image/gif"
      )
        return Result.err(nativeFailure("invalid", "Choose a PNG, JPEG, WebP or GIF image"));
      if (provider)
        return Result.ok(
          yield* Result.await(
            this.updateProviderAvatar(
              identity,
              new File([new Uint8Array(bytes)], "avatar", { type: mediaType }),
            ),
          ),
        );
      const transfer = yield* Result.await(
        this.dependencies.blobs
          .startUpload({ source: bytes, retention: { kind: "durable" } })
          .then((value) =>
            value.mapError(() => nativeFailure("invalid", "Avatar upload could not start")),
          ),
      );
      const blob = yield* Result.await(
        transfer.completion.then((value) =>
          value.mapError(() => nativeFailure("invalid", "Avatar upload failed")),
        ),
      );
      const persisted = Result.gen(function* () {
        const previous = yield* this.dependencies.native.getUser(targetId);
        const changed = yield* update(actorId, { avatar: { blob, mediaType } });
        return Result.ok({ previous, changed });
      }, this);
      const failure = persisted.match({ ok: () => null, err: (error) => error });
      if (failure) {
        yield* Result.await(
          this.dependencies.blobs
            .delete(blob)
            .then((value) =>
              value.mapError(() => nativeFailure("sqlite", "Unused avatar could not be removed")),
            ),
        );
        return Result.err(failure);
      }
      const { previous, changed } = yield* persisted;
      if (previous.avatar)
        yield* Result.await(
          this.dependencies.blobs
            .delete(previous.avatar.blob)
            .then((value) =>
              value.mapError(() => nativeFailure("sqlite", "Previous avatar could not be removed")),
            ),
        );
      return Result.ok(
        Response.json(project(changed), { headers: { "Cache-Control": "no-store" } }),
      );
    }, this);
    return result.match({ ok: (response) => response, err: resourceFailureResponse });
  }

  async updateProviderAvatar(
    identity: NativeUser,
    file: File | null,
  ): Promise<NativeResult<Response>> {
    return Result.gen(async function* () {
      const provider = this.dependencies.profileProvider;
      const update = this.dependencies.native.setUserProfile?.bind(this.dependencies.native);
      if (!provider || !update)
        return Result.err(nativeFailure("invalid", "Profile provider is unavailable"));
      const profile = yield* Result.await(provider.updateAvatar(identity.providerId, file));
      const changed = yield* update(identity.id, {
        providerAvatarUrl: profile.avatarUrl ?? null,
        avatar: null,
      });
      if (identity.avatar)
        yield* Result.await(
          this.dependencies.blobs
            .delete(identity.avatar.blob)
            .then((value) =>
              value.mapError(() => nativeFailure("sqlite", "Previous avatar could not be removed")),
            ),
        );
      return Result.ok(
        Response.json(nativeUserDisplay(changed), { headers: { "Cache-Control": "no-store" } }),
      );
    }, this);
  }

  private async openExternalFile(
    actorId: string,
    id: string,
  ): Promise<NativeResult<HttpResourceRead>> {
    return Result.gen(async function* () {
      const resolve = this.dependencies.externalFile;
      if (!resolve) return Result.err(nativeFailure("not-found", "File is unavailable"));
      const file = yield* resolve(actorId, id);
      const blob =
        file.type === "pending-blob"
          ? yield* Result.await(
              this.dependencies.blobs
                .resolve(file.blob, { timeoutMs: 0 })
                .then((result) =>
                  result.mapError(() => nativeFailure("not-found", "File bytes are unavailable")),
                ),
            )
          : file.blob;
      if (blob.byteLength > RESOURCE_MAX_BYTES)
        return Result.err(nativeFailure("invalid", "File exceeds preview limit"));
      const opened = yield* Result.await(
        this.dependencies.blobs
          .open(blob)
          .then((result) =>
            result.mapError(() => nativeFailure("not-found", "File bytes are unavailable")),
          ),
      );
      const bytes = yield* Result.await(
        materializeBlobRead(opened).then((result) =>
          result.mapError(() => nativeFailure("not-found", "File bytes are unavailable")),
        ),
      );
      const classification = yield* Result.await(
        Result.tryPromise({
          try: () =>
            classifyResourcePrefix({
              prefix: bytes,
              filename: file.filename,
              declaredMediaType: file.mediaType,
            }),
          catch: () => nativeFailure("not-found", "File bytes are unavailable"),
        }),
      );
      return Result.ok({
        completion: Promise.resolve(Result.ok(undefined)),
        stream: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
        sha256: blob.sha256,
        size: bytes.byteLength,
        mediaType: classification.mediaType ?? "application/octet-stream",
        filename: file.filename ?? "attachment",
      });
    }, this);
  }

  private async openHttpResource(
    actorId: string,
    id: string,
    signal: AbortSignal,
  ): Promise<NativeResult<HttpResourceRead>> {
    if (id.startsWith("xf_") || id.startsWith("xo_")) return this.openExternalFile(actorId, id);
    return Result.gen(async function* () {
      const uri = yield* this.resourceUri(actorId, id);
      const read = yield* Result.await(this.open(actorId, uri, signal));
      return Result.ok({
        completion: read.completion.then((result) =>
          result
            .map(() => undefined)
            .mapError(() => nativeFailure("invalid", "File integrity verification failed")),
        ),
        stream: read.stream,
        sha256: read.blob.sha256,
        size: read.blob.byteLength,
        mediaType: read.classification.mediaType ?? "application/octet-stream",
        filename: read.descriptor.filename ?? "attachment",
      });
    }, this);
  }

  private resourceUri(actorId: string, id: string): NativeStateResult<string> {
    if (/^r1_[0-9a-f]{32}$/u.test(id)) return Result.ok(`resource://${id}`);
    return this.dependencies.native
      .readUpload(actorId, id)
      .andThen((upload) =>
        upload.state === "ready" && upload.resourceUri
          ? Result.ok(upload.resourceUri)
          : Result.err(nativeFailure("conflict", "File is not ready")),
      );
  }

  private async displayImageResponse(
    request: Request,
    actorId: string,
    id: string,
    size: DisplaySize,
  ): Promise<Response | undefined> {
    if (id.startsWith("xf_") || id.startsWith("xo_")) return undefined;
    const authorized = this.resourceUri(actorId, id).andThen((uri) =>
      this.authorize(actorId, uri).map((record) => ({ uri, record })),
    );
    if (authorized.isErr()) return resourceFailureResponse(authorized.error);
    const { uri, record } = authorized.value;
    // A new upload has no detected type until its first full read; the resize checks the bytes.
    const mediaType = record.detectedMediaType ?? record.declaredMediaType;
    const heic =
      isHeic(mediaType) ||
      ((!mediaType || mediaType === "application/octet-stream") &&
        /\.hei[cf]$/iu.test(record.filename ?? ""));
    if (heic && record.origin.kind !== "native-upload") return undefined;
    if (!heic && (size === "full" || !isResizableImage(mediaType))) return undefined;
    if ((record.cache?.blob.byteLength ?? 0) > DISPLAY_SOURCE_MAX_BYTES) return undefined;
    // The source opens inside a render slot and outlives this request, so requests that join the
    // render still get the copy if this one disconnects.
    const rendering = this.#displayImages.render(
      uri,
      record.cache?.blob.sha256,
      () => this.readDisplaySource(actorId, uri),
      record.origin.kind === "native-upload" ? size : "external-thumbnail",
    );
    const image = await Promise.race([rendering, requestAborted(request.signal)]);
    if (!image || image.kind === "original") return undefined;
    const etag = `"display-1-${size}-${image.sha256}"`;
    const headers = {
      "Content-Type": image.body.type,
      "Cache-Control": "private, no-cache",
      ETag: etag,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'",
    };
    if (matchesEntityTag(request.headers.get("if-none-match"), etag))
      return new Response(null, { status: 304, headers });
    if (request.method === "HEAD")
      return new Response(null, {
        headers: { ...headers, "Content-Length": String(image.body.size) },
      });
    return new Response(image.body, { headers });
  }

  private async readDisplaySource(
    actorId: string,
    uri: string,
  ): Promise<DisplaySource | undefined> {
    const signal = this.#displayReads.signal;
    if (signal.aborted) return undefined;
    const opened = await this.open(actorId, uri, signal, DISPLAY_SOURCE_MAX_BYTES);
    if (opened.isErr()) return undefined;
    const bytes = await consumeVerifiedResourceRead(opened.value);
    const sha256 = opened.value.blob.sha256;
    return bytes.match({
      ok: (value) => ({ sha256, bytes: value, mediaType: opened.value.classification.mediaType }),
      err: () => undefined,
    });
  }

  async handle(request: Request, actorId: string): Promise<Response | undefined> {
    const url = new URL(request.url);
    if (url.pathname === "/api/identity/avatar") return this.handleAvatar(request, actorId);
    if (url.pathname === "/api/profile/avatar") return this.handleAvatar(request, actorId, actorId);
    const avatarUserId = /^\/api\/users\/([^/]+)\/avatar$/u.exec(url.pathname)?.[1];
    if (avatarUserId && request.method === "GET") {
      const decoded = Result.try({
        try: () => decodeURIComponent(avatarUserId),
        catch: () => nativeFailure("invalid", "Invalid avatar user ID"),
      }).match<{ id: string } | { response: Response }>({
        ok: (id) => ({ id }),
        err: (error) => ({ response: resourceFailureResponse(error) }),
      });
      if ("response" in decoded) return decoded.response;
      return this.handleAvatar(request, actorId, decoded.id);
    }
    const uploadId = /^\/api\/uploads\/([^/]+)$/u.exec(url.pathname)?.[1];
    if (uploadId !== undefined && request.method === "PUT") {
      if (!request.body) return Response.json({ error: "Missing upload bytes" }, { status: 400 });
      const result = await this.upload(actorId, uploadId, request.body, request.signal);
      return result.match({
        ok: (upload) => Response.json({ id: upload.id, state: upload.state }),
        err: resourceFailureResponse,
      });
    }
    const resourceMatch = /^\/api\/resources\/([^/]+)(\/preview|\/display)?$/u.exec(url.pathname);
    const resourceId = resourceMatch?.[1];
    if (resourceId === undefined || (request.method !== "GET" && request.method !== "HEAD"))
      return undefined;
    const display =
      resourceMatch?.[2] === "/display"
        ? await this.displayImageResponse(
            request,
            actorId,
            resourceId,
            url.searchParams.get("size") === "full" ? "full" : "thumbnail",
          )
        : undefined;
    if (display) return display;
    const result = await this.openHttpResource(actorId, resourceId, request.signal);
    if (result.isErr()) return resourceFailureResponse(result.error);
    const read = result.value;
    if (!read) return new Response(null, { status: 404 });
    if (resourceMatch?.[2] === "/preview") {
      const preview = await readPreviewPrefix(read.stream);
      return preview
        .andThen((bytes) => textPreview(bytes, read.size))
        .match({
          ok: (value) =>
            Response.json(value, {
              headers: {
                "Cache-Control": "private, no-store",
                "X-Content-Type-Options": "nosniff",
              },
            }),
          err: (error) =>
            Response.json(
              { error: error.message },
              {
                status: error.code === "invalid" ? 422 : 404,
                headers: { "Cache-Control": "no-store" },
              },
            ),
        });
    }
    const mediaType = read.mediaType;
    const etag = mediaType.startsWith("image/") ? `"${read.sha256}"` : undefined;
    const sharedHeaders = {
      "Cache-Control": etag ? "private, no-cache" : "private, no-store",
      ...(etag ? { ETag: etag } : {}),
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'",
    };
    if (etag && matchesEntityTag(request.headers.get("if-none-match"), etag)) {
      await read.stream.cancel();
      return new Response(null, { status: 304, headers: sharedHeaders });
    }
    const size = read.size;
    const ifRange = request.headers.get("if-range");
    const rangeHeader = etag && ifRange && ifRange !== etag ? null : request.headers.get("range");
    const range = parseByteRange(rangeHeader, size);
    if (range === "invalid") {
      await read.stream.cancel();
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
    }
    const safeInline = [
      "image/png",
      "image/jpeg",
      "image/webp",
      "image/gif",
      "application/pdf",
      "text/plain",
    ].includes(mediaType);
    const filename = read.filename;
    const headers = new Headers({
      ...sharedHeaders,
      "Content-Type": mediaType,
      "Content-Length": String(range ? range.end - range.start + 1 : size),
      "Accept-Ranges": "bytes",
      "Content-Disposition": `${safeInline && url.searchParams.get("download") !== "1" ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(filename).replaceAll("'", "%27")}`,
    });
    if (range) headers.set("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
    if (request.method === "HEAD") {
      await read.stream.cancel();
      return new Response(null, { status: range ? 206 : 200, headers });
    }
    let offset = 0;
    const body = read.stream.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          const start = range ? Math.max(0, range.start - offset) : 0;
          const end = range ? Math.min(chunk.byteLength, range.end + 1 - offset) : chunk.byteLength;
          offset += chunk.byteLength;
          if (end > start) controller.enqueue(chunk.subarray(start, end));
        },
        async flush(controller) {
          const failure = (await read.completion).match({ ok: () => null, err: (error) => error });
          if (failure)
            signalNativeResourceStreamFailure(
              controller,
              nativeFailure("invalid", "File integrity verification failed"),
            );
        },
      }),
    );
    return new Response(body, { status: range ? 206 : 200, headers });
  }

  reconcileReferences(): NativeResult<number> {
    return Result.gen(function* () {
      const references = yield* this.dependencies.resources
        .listNativeResourceReferences()
        .mapError(() => nativeFailure("sqlite", "File ownership could not be read"));
      let released = 0;
      for (const reference of references) {
        if (yield* this.dependencies.native.hasDeferredUpload(reference.uploadId)) continue;
        const stored = this.dependencies.native
          .getUpload(reference.uploadId)
          .map<NativeUploadRecord | null>((value) => value)
          .tryRecover((error) =>
            error._tag === "NativeStoreFailure" && error.code === "not-found"
              ? Result.ok(null)
              : Result.err(error),
          );
        const upload = yield* this.dependencies.native.skipUnreadable(reference.uploadId, stored);
        if (upload === undefined) continue;
        const thread = upload
          ? yield* this.dependencies.native.skipUnreadable(
              upload.threadId,
              this.dependencies.native.getThreadRecord(upload.threadId),
            )
          : null;
        if (thread === undefined) continue;
        const active = thread && !thread.deleted && upload;
        const sameGeneration =
          upload && thread && upload.historyGeneration === thread.historyGeneration;
        const withinStagingLifetime =
          upload && this.#now() - upload.createdAt < NATIVE_UPLOAD_STAGING_MS;
        if (
          active &&
          ((upload.state === "ready" && (upload.published || withinStagingLifetime)) ||
            (upload.state === "pending" && sameGeneration && withinStagingLifetime))
        )
          continue;
        yield* this.dependencies.resources
          .releaseNativeResource(reference.uploadId)
          .mapError(() => nativeFailure("sqlite", "File ownership could not be released"));
        released += 1;
      }
      return Result.ok(released);
    }, this);
  }
}

// The shared render keeps going for other requests; this request stops waiting when it aborts,
// which also lets gateway shutdown drain it.
function requestAborted(signal: AbortSignal): Promise<undefined> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve(undefined);
    signal.addEventListener("abort", () => resolve(undefined), { once: true });
  });
}

function matchesEntityTag(header: string | null, etag: string): boolean {
  if (header?.trim() === "*") return true;
  return header?.split(",").some((tag) => tag.trim().replace(/^W\//u, "") === etag) ?? false;
}

function resourceFailureResponse(error: NativeResourceError): Response {
  if (error._tag === "NativeAuthError")
    return Response.json(
      { error: error.message },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  if (error._tag !== "NativeStoreFailure")
    return Response.json({ error: "File metadata is unavailable" }, { status: 503 });
  const statusByCode = {
    forbidden: 403,
    "not-found": 404,
    conflict: 409,
    stale: 409,
    invalid: 400,
    sqlite: 503,
  } satisfies Record<NativeStoreFailureCode, number>;
  const status = statusByCode[error.code];
  return Response.json(
    { error: error.message },
    { status, headers: { "Cache-Control": "no-store" } },
  );
}

function parseByteRange(
  header: string | null,
  size: number,
): { start: number; end: number } | "invalid" | null {
  if (header === null) return null;
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header);
  if (!match || size === 0 || (!match[1] && !match[2])) return "invalid";
  if (!match[1]) {
    const count = Number(match[2]);
    return Number.isSafeInteger(count) && count > 0
      ? { start: Math.max(0, size - count), end: size - 1 }
      : "invalid";
  }
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || start > end)
    return "invalid";
  return { start, end: Math.min(end, size - 1) };
}

export function signalNativeResourceStreamFailure(
  controller: TransformStreamDefaultController<Uint8Array>,
  error: NativeStoreFailure,
): void {
  controller.error(error);
}

async function readAvatarBytes(
  stream: ReadableStream<Uint8Array>,
): Promise<NativeStateResult<Uint8Array>> {
  const reader = stream.getReader();
  const result = await Result.tryPromise({
    try: async () => {
      const bytes = new Uint8Array(2_097_153);
      let size = 0;
      while (size < bytes.byteLength) {
        const next = await reader.read();
        if (next.done) break;
        const part = next.value.subarray(0, bytes.byteLength - size);
        bytes.set(part, size);
        size += part.byteLength;
      }
      return bytes.subarray(0, size);
    },
    catch: () => nativeFailure("invalid", "Avatar upload failed"),
  });
  const cleanup = await Result.tryPromise({
    try: () => reader.cancel(),
    catch: () => nativeFailure("invalid", "Avatar upload failed"),
  });
  reader.releaseLock();
  return Result.all([result, cleanup]).andThen(([bytes]) =>
    bytes.byteLength > 2_097_152
      ? Result.err(nativeFailure("invalid", "Avatar exceeds 2 MiB"))
      : Result.ok(bytes),
  );
}
