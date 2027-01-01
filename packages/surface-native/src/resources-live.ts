import { parseReferenceHref } from "@stanley2058/lilac-client-protocol";
import { nativeSessionId } from "@stanley2058/lilac-surface-contracts/native/native-protocol";
import { markdownDestinations } from "./readable-files";
import type { NativeResourceService } from "./resources";
import type { NativeOutputEvent } from "./output";
import { realpath } from "node:fs/promises";
import { basename, posix } from "node:path";
import type { FileSystem } from "@stanley2058/lilac-fs";
import type { PersistedDataError } from "@stanley2058/lilac-utils";
import { Result, type Result as ResultType } from "better-result";
import { RESOURCE_MAX_BYTES } from "@stanley2058/lilac-transcript/resource/contracts";
import {
  inferMimeTypeFromFilename,
  isPathInside,
  resolveRestrictedSessionTmpDir,
  resolveToolPathForRequestContextResult,
} from "@stanley2058/lilac-fs/attachment-utils";
import { parseSshCwdTarget } from "@stanley2058/lilac-execution/ssh/ssh-cwd";
import { remoteReadFileBytes } from "@stanley2058/lilac-execution/fs/remote-fs";
import type { SessionSafetyMode } from "@stanley2058/lilac-surface-contracts/session-policy";
import type { NativeThreadRecord, NativeUser } from "@stanley2058/lilac-native-store/codec";
import { NATIVE_TEXT_PREVIEW_BYTES, previewErrorStatus, textPreview } from "./resource-preview";
import { nativeFailure, type NativeStoreFailure } from "@stanley2058/lilac-native-store/errors";
import { isCostlyMarkdown } from "./markdown-cost";

type NativeFileError = NativeStoreFailure | PersistedDataError;
type NativeFileResult<T> = ResultType<T, NativeFileError>;
export type PublishedNativePath = { id: string; threadId: string; path: string; cwd?: string };

export class NativeLiveFileService {
  // The filesystem checks the revision and then writes asynchronously, so competing editor saves
  // for one file must run one at a time or both can pass the same revision check.
  private readonly saves = new Map<string, Promise<void>>();

  constructor(
    readonly dependencies: {
      native: {
        readPublishedPath(actorId: string, id: string): NativeFileResult<PublishedNativePath>;
        getThreadRecord(threadId: string): NativeFileResult<NativeThreadRecord>;
        getUser(actorId: string): NativeFileResult<NativeUser>;
        authorizeThread(
          actorId: string,
          threadId: string,
          edit?: boolean,
        ): NativeFileResult<NativeThreadRecord>;
        registerPublishedPath(
          actorId: string,
          threadId: string,
          path: string,
          cwd?: string,
        ): NativeFileResult<PublishedNativePath>;
        ensureDirectThread(actorId: string): NativeFileResult<{ readonly id: string }>;
      };
      filesystem: FileSystem;
      toolRoot: string;
      remoteDenyPaths: readonly string[];
    },
  ) {}

  async resolve(
    actorId: string,
    threadId: string | undefined,
    inputPath: string,
    signal?: AbortSignal,
  ) {
    return Result.gen(async function* () {
      const reference = yield* this.publish(actorId, threadId, inputPath);
      const file = yield* Result.await(this.read(actorId, reference.id, signal, true));
      return Result.ok({
        path: reference.path,
        name: file.filename,
        mediaType: file.mediaType,
        href: `/api/files/${reference.id}`,
      });
    }, this);
  }

  /**
   * A restricted run reads only from its own session directory, even when the thread starter has
   * broader access.
   */
  async readRunFile(
    actorId: string,
    threadId: string,
    inputPath: string,
    run: { readonly sessionId: string; readonly safetyMode: SessionSafetyMode },
    maxBytes: number,
  ) {
    return Result.gen(async function* () {
      const thread = yield* this.threadFileRoot(actorId, threadId);
      const restricted = thread.restricted || run.safetyMode === "restricted";
      const resolved = yield* resolveToolPathForRequestContextResult({
        cwd: restricted ? "/tmp" : this.dependencies.toolRoot,
        inputPath,
        context: { sessionId: run.sessionId, safetyMode: restricted ? "restricted" : "trusted" },
      }).mapError(() => nativeFailure("forbidden", "File path is outside this thread's access"));
      if (restricted) yield* Result.await(this.canonicalPath(resolved, run.sessionId));
      // The reader checks deny paths against both the requested and the canonical path.
      const read = await this.dependencies.filesystem.readFileBytes({ path: resolved, maxBytes });
      if (!read.success && read.error.code === "MEDIA_TOO_LARGE")
        return Result.err(nativeFailure("invalid", "File exceeds the preview size limit"));
      if (!read.success)
        return Result.err(nativeFailure("not-found", "File is missing or unreadable"));
      return Result.ok({ bytes: read.bytes, path: resolved });
    }, this);
  }

  /** Without a thread, trusted users browse the workspace. Restricted files live in a thread. */
  private threadFileRoot(
    actorId: string,
    threadId: string | undefined,
  ): NativeFileResult<{ readonly restricted: boolean; readonly root: string }> {
    return Result.gen(function* () {
      const actor = yield* this.dependencies.native.getUser(actorId);
      if (threadId === undefined) {
        if (actor.toolMode === "restricted")
          return Result.err(nativeFailure("forbidden", "Start a conversation to browse files"));
        return Result.ok({ restricted: false, root: this.dependencies.toolRoot });
      }
      const thread = yield* this.dependencies.native.authorizeThread(actorId, threadId, true);
      const starter = yield* this.dependencies.native.getUser(thread.starterId);
      if (actor.toolMode === "restricted" && starter.toolMode !== "restricted")
        return Result.err(nativeFailure("forbidden", "File browsing is outside your tool access"));
      const restricted = starter.toolMode === "restricted";
      return Result.ok({ restricted, root: restricted ? "/tmp" : this.dependencies.toolRoot });
    }, this);
  }

  private editorPath(actorId: string, threadId: string | undefined, inputPath: string) {
    return Result.gen(async function* () {
      const { restricted, root } = yield* this.threadFileRoot(actorId, threadId);
      const path = posix.resolve(root, inputPath);
      const sessionId = threadId === undefined ? undefined : nativeSessionId(threadId);
      const resolved = yield* resolveToolPathForRequestContextResult({
        cwd: root,
        inputPath: path,
        context: { sessionId, safetyMode: restricted ? "restricted" : "trusted" },
      }).mapError(() => nativeFailure("forbidden", "File path is outside this thread's access"));
      const canonical = yield* Result.await(
        this.canonicalPath(resolved, restricted ? sessionId : undefined),
      );
      return Result.ok({ root, path, resolved, canonical });
    }, this);
  }

  // Restricted paths are checked lexically; a symlink in the session directory must not lead
  // Core outside it. A restricted caller passes its session ID to check the canonical path.
  private canonicalPath(resolved: string, restrictedSessionId?: string) {
    return Result.gen(async function* () {
      const canonical = yield* Result.await(
        Result.tryPromise({
          try: () => realpath(resolved),
          catch: () => nativeFailure("not-found", "File not found"),
        }),
      );
      if (restrictedSessionId === undefined) return Result.ok(canonical);
      const sessionRoot = yield* Result.await(
        Result.tryPromise({
          try: () => realpath(resolveRestrictedSessionTmpDir(restrictedSessionId)),
          catch: () => nativeFailure("not-found", "File not found"),
        }),
      );
      if (!isPathInside(sessionRoot, canonical))
        return Result.err(nativeFailure("forbidden", "File path is outside this thread's access"));
      return Result.ok(canonical);
    });
  }

  /** `task` must resolve with a Result instead of rejecting. */
  private exclusive<T>(key: string, task: () => Promise<T>): Promise<T> {
    const run = (this.saves.get(key) ?? Promise.resolve()).then(task);
    const tail = run.then(() => {
      if (this.saves.get(key) === tail) this.saves.delete(key);
    });
    this.saves.set(key, tail);
    return run;
  }

  async tree(actorId: string, threadId: string | undefined) {
    return Result.gen(async function* () {
      const location = yield* Result.await(this.editorPath(actorId, threadId, "."));
      const listing = await this.dependencies.filesystem.glob({
        baseDir: location.resolved,
        patterns: ["**/*", "!**/.git/**", "!**/node_modules/**"],
        maxEntries: 10_000,
        mode: "detailed",
      });
      if (listing.error || listing.mode !== "detailed")
        return Result.err(nativeFailure("not-found", "Could not list workspace files"));
      return Result.ok({
        root: location.root,
        paths: listing.entries
          .filter((entry) => entry.type === "file")
          .map((entry) => entry.path)
          .sort(),
        truncated: listing.truncated,
      });
    }, this);
  }

  async document(actorId: string, threadId: string | undefined, inputPath: string) {
    return Result.gen(async function* () {
      const location = yield* Result.await(this.editorPath(actorId, threadId, inputPath));
      const read = await this.dependencies.filesystem.readFileBytes({
        path: location.resolved,
        maxBytes: 262_144,
      });
      if (!read.success)
        return Result.err(
          nativeFailure(
            "invalid",
            "Cannot edit this file. It must be readable and no larger than 256 KiB.",
          ),
        );
      const text = yield* Result.try({
        try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(read.bytes),
        catch: () => nativeFailure("invalid", "Only UTF-8 text files can be edited"),
      });
      if (text.includes("\0"))
        return Result.err(nativeFailure("invalid", "Binary files cannot be edited"));
      return Result.ok({ path: location.path, text, revision: read.fileHash });
    }, this);
  }

  async saveDocument(
    actorId: string,
    input: { threadId?: string; path: string; text: string; expectedRevision: string },
  ) {
    return Result.gen(async function* () {
      if (Buffer.byteLength(input.text) > 262_144 || input.text.includes("\0"))
        return Result.err(nativeFailure("invalid", "Only text files up to 256 KiB can be saved"));
      const location = yield* Result.await(this.editorPath(actorId, input.threadId, input.path));
      const written = yield* Result.await(
        this.exclusive(location.canonical, () =>
          Result.tryPromise({
            try: () =>
              this.dependencies.filesystem.writeFile({
                path: location.resolved,
                content: input.text,
                overwrite: true,
                expectedHash: input.expectedRevision,
                createParents: false,
              }),
            catch: () => nativeFailure("forbidden", "Could not save this file"),
          }),
        ),
      );
      if (!written.success) {
        const conflict =
          written.error.code === "HASH_MISMATCH" || written.error.code === "NOT_FOUND";
        return Result.err(
          nativeFailure(
            conflict ? "conflict" : "forbidden",
            conflict
              ? "File changed on disk. Reload it before saving."
              : "Could not save this file",
          ),
        );
      }
      return Result.ok({ path: location.path, text: input.text, revision: written.fileHash });
    }, this);
  }

  private publish(
    actorId: string,
    threadId: string | undefined,
    inputPath: string,
  ): NativeFileResult<PublishedNativePath> {
    return Result.gen(function* () {
      const { restricted, root: cwd } = yield* this.threadFileRoot(actorId, threadId);
      const resolved = yield* resolveToolPathForRequestContextResult({
        cwd,
        inputPath,
        context: {
          ...(threadId === undefined ? {} : { sessionId: nativeSessionId(threadId) }),
          safetyMode: restricted ? "restricted" : "trusted",
        },
      }).mapError(() => nativeFailure("forbidden", "File path is outside this thread's access"));
      // Restricted paths stay virtual so the existing reader applies its session sandbox mapping once.
      const path = restricted ? posix.resolve(cwd, inputPath) : resolved;
      // A published path belongs to a thread, and only the caller can read their own DM.
      const ownerId = threadId ?? (yield* this.dependencies.native.ensureDirectThread(actorId)).id;
      return this.dependencies.native.registerPublishedPath(actorId, ownerId, path, cwd);
    }, this);
  }

  async read(
    actorId: string,
    pathId: string,
    signal?: AbortSignal,
    preview = false,
  ): Promise<
    NativeFileResult<{ bytes: Uint8Array; filename: string; mediaType: string; byteLength: number }>
  > {
    return Result.gen(async function* () {
      const reference = yield* this.dependencies.native.readPublishedPath(actorId, pathId);
      const thread = yield* this.dependencies.native.getThreadRecord(reference.threadId);
      const starter = yield* this.dependencies.native.getUser(thread.starterId);
      const target = parseSshCwdTarget(reference.cwd);
      if (target.kind === "ssh" && starter.toolMode === "restricted")
        return Result.err(
          nativeFailure("forbidden", "Remote file preview is unavailable for this thread"),
        );
      if (target.kind === "ssh") {
        const read = await remoteReadFileBytes({
          host: target.host,
          cwd: target.cwd,
          filePath: reference.path,
          denyPaths: this.dependencies.remoteDenyPaths,
          maxBytes: preview ? NATIVE_TEXT_PREVIEW_BYTES : RESOURCE_MAX_BYTES,
          ...(preview ? { prefixBytes: NATIVE_TEXT_PREVIEW_BYTES } : {}),
          ...(signal ? { signal } : {}),
        });
        if (!read.success)
          return Result.err(nativeFailure("not-found", "File is missing or unreadable"));
        if (read.bytes.byteLength > RESOURCE_MAX_BYTES)
          return Result.err(nativeFailure("invalid", "File exceeds the preview size limit"));
        yield* this.dependencies.native.readPublishedPath(actorId, pathId);
        return Result.ok({
          bytes: read.bytes,
          byteLength: read.totalBytes ?? read.bytes.byteLength,
          filename: basename(reference.path),
          mediaType: inferMimeTypeFromFilename(reference.path),
        });
      }
      const path = yield* resolveToolPathForRequestContextResult({
        cwd: reference.cwd ?? this.dependencies.toolRoot,
        inputPath: reference.path,
        context: {
          sessionId: nativeSessionId(reference.threadId),
          safetyMode: starter.toolMode === "restricted" ? "restricted" : "trusted",
        },
      }).mapError(() => nativeFailure("forbidden", "File path is outside this thread's access"));
      const read = await this.dependencies.filesystem.readFileBytes({
        path,
        maxBytes: preview ? NATIVE_TEXT_PREVIEW_BYTES : RESOURCE_MAX_BYTES,
        ...(preview ? { prefixBytes: NATIVE_TEXT_PREVIEW_BYTES } : {}),
      });
      if (!read.success)
        return Result.err(nativeFailure("not-found", "File is missing or unreadable"));
      if (read.bytes.byteLength > RESOURCE_MAX_BYTES)
        return Result.err(nativeFailure("invalid", "File exceeds the preview size limit"));
      yield* this.dependencies.native.readPublishedPath(actorId, pathId);
      return Result.ok({
        bytes: read.bytes,
        byteLength: read.totalBytes ?? read.bytes.byteLength,
        filename: basename(reference.path),
        mediaType: inferMimeTypeFromFilename(reference.path),
      });
    }, this);
  }

  async handle(request: Request, actorId: string): Promise<Response | undefined> {
    const match = /^\/api\/files\/([^/]+)(\/preview)?$/u.exec(new URL(request.url).pathname);
    const pathId = match?.[1];
    if (pathId === undefined || request.method !== "GET") return undefined;
    const result = await this.read(actorId, pathId, request.signal, !!match?.[2]);
    if (match?.[2])
      return result
        .andThen((file) => textPreview(file.bytes, file.byteLength))
        .match({
          ok: (preview) =>
            Response.json(preview, {
              headers: {
                "Cache-Control": "private, no-store",
                "X-Content-Type-Options": "nosniff",
              },
            }),
          err: (error) =>
            Response.json(
              { error: error.message },
              {
                status: previewErrorStatus(error),
                headers: { "Cache-Control": "no-store" },
              },
            ),
        });
    return result.match({
      ok: (file) =>
        new Response(new Blob([Uint8Array.from(file.bytes)]), {
          headers: {
            "Content-Type": file.mediaType,
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "sandbox; default-src 'none'",
            "Content-Disposition": `${["image/png", "image/jpeg", "image/webp", "image/gif", "application/pdf", "text/plain", "application/json"].includes(file.mediaType) ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(file.filename).replaceAll("'", "%27")}`,
          },
        }),
      err: (error) =>
        Response.json(
          { error: "File is missing or unavailable" },
          {
            status: fileErrorStatus(error),
            headers: { "Cache-Control": "no-store" },
          },
        ),
    });
  }
}

function localFileLinks(text: string) {
  const { nodes, destinations } = markdownDestinations(text);
  const links: { start: number; end: number; path: string }[] = [];
  for (const node of nodes) {
    if (node.type !== "link" && node.type !== "image") continue;
    const span = destinations.get(node);
    const path = publishedFilesystemPath(node.url);
    if (span && path !== null) links.push({ ...span, path });
  }
  return links.sort((a, b) => a.start - b.start);
}

/** Stage the bytes before the event goes to the bus. Replaying it never reads the source again. */
export function createOutputFileSnapshots(input: {
  files: Pick<NativeLiveFileService, "readRunFile">;
  resources: Pick<NativeResourceService, "ingest">;
  threadId: string;
  starterId: () => string | undefined;
  sessionId: string;
  getSafetyMode: () => SessionSafetyMode | undefined;
}) {
  const prefixes = new Map<number, string>();
  const captured = new Map<string, string>();
  const destinations = new Map<string, string>();
  async function capture(event: NativeOutputEvent, position: number, path: string) {
    const actorId = input.starterId();
    if (!actorId) return;
    const run = { sessionId: input.sessionId, safetyMode: input.getSafetyMode() ?? "restricted" };
    const file = (
      await input.files.readRunFile(actorId, input.threadId, path, run, RESOURCE_MAX_BYTES)
    ).unwrapOr(null);
    if (!file || file.bytes.byteLength > RESOURCE_MAX_BYTES) return;
    const key = JSON.stringify([event.attemptId, position, file.path]);
    const known = captured.get(key);
    if (known) return known;
    const filename = basename(file.path);
    const upload = await input.resources.ingest(actorId, input.threadId, {
      filename,
      mediaType: inferMimeTypeFromFilename(filename),
      bytes: file.bytes,
      pendingOutput: { turnId: event.turnId, run: event.run ?? 0 },
    });
    const id = upload.unwrapOr(null)?.id;
    if (id) captured.set(key, id);
    return id;
  }
  return async (event: NativeOutputEvent): Promise<NativeOutputEvent> => {
    const { payload } = event;
    if (payload.type !== "text") return event;
    // Only the full Markdown prefix can distinguish a link from a continuation of a code example.
    const prefix = prefixes.get(payload.position) ?? "";
    const source = prefix + payload.text;
    prefixes.set(payload.position, source);
    if (!payload.text.includes("](")) return event;
    const linkedUploadIds = new Set<string>();
    let text = "";
    let offset = prefix.length;
    for (const link of localFileLinks(source)) {
      if (link.start < prefix.length) continue;
      const key = JSON.stringify([event.attemptId, payload.position, link.path]);
      const id = destinations.get(key) ?? (await capture(event, payload.position, link.path));
      if (id) {
        destinations.set(key, id);
        linkedUploadIds.add(id);
      }
      // Never let a missing file point at a future file with the same path.
      text += source.slice(offset, link.start) + "/api/resources/" + (id ?? "unavailable");
      offset = link.end;
    }
    text += source.slice(offset);
    return { ...event, payload: { ...payload, text, linkedUploadIds: [...linkedUploadIds] } };
  };
}

/** Events written before file snapshots carry only the original Markdown. */
export function rewriteNativePublishedFileLinks(input: {
  text: string;
  threadId: string;
  actorId: string;
  cwd: string;
  register: (
    actorId: string,
    threadId: string,
    path: string,
    cwd?: string,
  ) => NativeFileResult<PublishedNativePath>;
}): NativeFileResult<string> {
  if (!input.text.includes("](") || isCostlyMarkdown(input.text)) return Result.ok(input.text);
  return Result.gen(function* () {
    let text = input.text;
    for (const link of localFileLinks(input.text).toReversed()) {
      const reference = yield* input.register(input.actorId, input.threadId, link.path, input.cwd);
      text = `${text.slice(0, link.start)}/api/files/${reference.id}${text.slice(link.end)}`;
    }
    return Result.ok(text);
  });
}

function publishedFilesystemPath(url: string): string | null {
  if (url.startsWith("/api/resources/") || url.startsWith("/api/files/")) return null;
  if (url.startsWith("/?") && parseReferenceHref(url)) return null;
  if (url.startsWith("/") && !url.startsWith("//")) return url;
  if (url.startsWith("./") || url.startsWith("../")) return url;
  if (!url.startsWith("file://") || !URL.canParse(url)) return null;
  const parsed = new URL(url);
  if (parsed.hostname && parsed.hostname !== "localhost") return null;
  const decoded = Result.try({ try: () => decodeURIComponent(parsed.pathname), catch: () => null });
  return decoded.unwrapOr(null);
}

function fileErrorStatus(error: NativeFileError): number {
  if (error._tag === "NativeStoreFailure" && error.code === "invalid") return 404;
  return previewErrorStatus(error);
}
