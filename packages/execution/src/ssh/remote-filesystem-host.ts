import {
  FileSystemOperationFailed,
  HASHLINE_MAX_LINE_CHARS,
  RipgrepExecutionFailed,
  type FileSystemHost,
  type RipgrepError,
  type RipgrepResult,
  type SearchBackend,
} from "@stanley2058/lilac-fs";
import { Result, TaggedError, type Result as ResultType } from "better-result";
import { z } from "zod";

import { sshCallRunner } from "./ssh-exec";

/** Cap on one runner response; file contents travel as JSON and base64. */
const MAX_RESPONSE_CHARS = 128 * 1024 * 1024;

export class RemoteHostUnavailableError extends TaggedError("RemoteHostUnavailableError")<{
  readonly message: string;
}> {}

const fileTypeSchema = z.enum([
  "symlink",
  "file",
  "directory",
  "socket",
  "block_device",
  "character_device",
  "fifo",
  "unknown",
]);
const fsErrorSchema = z.object({ code: z.string(), message: z.string() });
const envelopeSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), value: z.unknown() }),
  z.object({ ok: z.literal(false), error: fsErrorSchema }),
]);
const envSchema = z.object({ home: z.string(), denyPaths: z.array(z.array(z.string())) });
const statsSchema = z.object({ type: fileTypeSchema, size: z.number() });
const bytesSchema = z.object({ base64: z.string(), totalBytes: z.number() });
const scanSchema = z.object({
  fileHash: z.string(),
  windowLines: z.array(z.string()),
  totalLines: z.number(),
  selectedLineCount: z.number(),
  firstSelectedLineCharacters: z.number(),
  offsetStartLine: z.number().optional(),
  offsetStartColumn: z.number().optional(),
  normalizedStartOffset: z.number().optional(),
  selectedNextLineOffset: z.number().optional(),
  sourceOffset: z.number(),
  hashlineOverflow: z.object({ line: z.number(), length: z.number() }).optional(),
});
const grepSchema = z.object({
  matches: z.array(
    z.object({
      file: z.string(),
      line: z.number(),
      column: z.number(),
      text: z.string(),
      submatches: z
        .array(z.object({ match: z.string(), start: z.number(), end: z.number() }))
        .optional(),
    }),
  ),
  truncated: z.boolean(),
});
type RemoteEnv = {
  readonly home: string;
  readonly denyPaths: ReadonlyMap<string, readonly string[]>;
};

type CallContext = {
  readonly host: string;
  readonly deadline: number;
  readonly signal?: AbortSignal;
};

function failure(code: string, message: string): FileSystemOperationFailed {
  return new FileSystemOperationFailed({ code, message });
}

async function call<T>(
  context: CallContext,
  operation: string,
  request: Readonly<Record<string, unknown>>,
  schema: z.ZodType<T>,
): Promise<ResultType<T, FileSystemOperationFailed>> {
  if (context.signal?.aborted) return Result.err(failure("ECANCELED", "aborted"));
  const remainingMs = context.deadline - Date.now();
  if (remainingMs <= 0) {
    return Result.err(failure("ETIMEDOUT", `remote ${operation} timed out`));
  }
  const outcome = await sshCallRunner({
    host: context.host,
    request,
    timeoutMs: remainingMs,
    signal: context.signal,
    maxOutputChars: MAX_RESPONSE_CHARS,
  });
  if (outcome.kind === "rejected") {
    return Result.err(failure("ENOHOST", outcome.message));
  }
  if (outcome.kind === "unsupported") {
    return Result.err(failure("ENOTSUP", `remote host unsupported: ${outcome.reason}`));
  }
  const result = outcome.result;
  if (result.aborted) return Result.err(failure("ECANCELED", "aborted"));
  if (result.timedOut) {
    return Result.err(failure("ETIMEDOUT", `remote ${operation} timed out`));
  }
  if (result.capped.stdout) {
    return Result.err(failure("E2BIG", `remote ${operation} response too large`));
  }
  if (result.transportError) {
    return Result.err(failure("EREMOTE", result.transportError.message));
  }
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim();
    return Result.err(
      failure(
        "EREMOTE",
        `remote runner exited with code ${result.exitCode}${detail ? `: ${detail}` : ""}`,
      ),
    );
  }
  return decodeRemoteRunnerEnvelope(operation, result.stdout, schema);
}

export function decodeRemoteRunnerEnvelope<T>(
  operation: string,
  text: string,
  schema: z.ZodType<T>,
): ResultType<T, FileSystemOperationFailed> {
  const parsed = Result.try({
    try: (): unknown => JSON.parse(text),
    catch: () => failure("EREMOTE", `remote ${operation} returned malformed JSON`),
  });
  if (parsed.isErr()) return Result.err(parsed.error);
  const envelope = envelopeSchema.safeParse(parsed.value);
  if (!envelope.success) {
    return Result.err(failure("EREMOTE", `remote ${operation} returned a bad envelope`));
  }
  if (!envelope.data.ok) {
    return Result.err(failure(envelope.data.error.code, envelope.data.error.message));
  }
  const decoded = schema.safeParse(envelope.data.value);
  return decoded.success
    ? Result.ok(decoded.data)
    : Result.err(failure("EREMOTE", `remote ${operation} returned a bad payload`));
}

async function loadEnv(
  context: CallContext,
  denyPaths: readonly string[],
): Promise<ResultType<RemoteEnv, FileSystemOperationFailed>> {
  // Deny paths are canonicalized on every call: a cached form would miss a retargeted symlink.
  const loaded = await call(context, "env", { op: "env", denyPaths: [...denyPaths] }, envSchema);
  return loaded.map((value) => {
    const resolvedDenyPaths = new Map<string, readonly string[]>();
    for (const forms of value.denyPaths) {
      const [resolved] = forms;
      if (resolved) resolvedDenyPaths.set(resolved, forms);
    }
    return { home: value.home, denyPaths: resolvedDenyPaths };
  });
}

function decodeBase64(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64"));
}

function remoteSearchBackend(context: CallContext): SearchBackend {
  return {
    async grep(options) {
      const grepped = await call(
        context,
        "grep",
        {
          op: "grep",
          cwd: options.cwd,
          searchPath: options.searchPath ?? null,
          pattern: options.pattern,
          regex: options.regex ?? false,
          globs: [...(options.globs ?? [])],
          maxMatches: options.maxMatches ?? 200,
        },
        grepSchema,
      );
      return grepped.match<ResultType<RipgrepResult, RipgrepError>>({
        ok: (value) => Result.ok({ ...value, effectiveBackend: "native" }),
        err: (error) =>
          Result.err(new RipgrepExecutionFailed({ code: null, message: error.message })),
      });
    },
  };
}

/**
 * Loads the remote home directory and canonical deny paths first, because `FileSystem` needs both
 * synchronously.
 */
export async function createRemoteFileSystemHost(params: {
  readonly host: string;
  readonly denyPaths: readonly string[];
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}): Promise<ResultType<FileSystemHost, RemoteHostUnavailableError>> {
  const context: CallContext = {
    host: params.host,
    deadline: Date.now() + params.timeoutMs,
    signal: params.signal,
  };
  const loaded = await loadEnv(context, params.denyPaths);
  return loaded.match<ResultType<FileSystemHost, RemoteHostUnavailableError>>({
    err: (error) => Result.err(new RemoteHostUnavailableError({ message: error.message })),
    ok: (env) => Result.ok(remoteHost(context, env)),
  });
}

function remoteHost(context: CallContext, env: RemoteEnv): FileSystemHost {
  return {
    homeDir: env.home,
    canonicalizeDenyPath: (resolvedPath) => env.denyPaths.get(resolvedPath) ?? [resolvedPath],
    realpath: (target) => call(context, "realpath", { op: "realpath", path: target }, z.string()),
    canonicalizeAsFarAsExists: (target) =>
      call(
        context,
        "canonicalize",
        { op: "canonicalize_as_far_as_exists", path: target },
        z.string(),
      ),
    stat: (target) => call(context, "stat", { op: "stat", path: target }, statsSchema),
    scanText: (canonicalPath, request) =>
      call(
        context,
        "read",
        {
          op: "scan_text",
          path: canonicalPath,
          start: request.start,
          maxLines: request.maxLines,
          maxCharacters: request.maxCharacters,
          hashlineMaxLineChars: HASHLINE_MAX_LINE_CHARS,
        },
        scanSchema,
      ),
    readBytePrefix: async (canonicalPath, limit) =>
      (
        await call(
          context,
          "read byte prefix",
          { op: "read_prefix", path: canonicalPath, limit },
          bytesSchema,
        )
      ).map((value) => ({ bytes: decodeBase64(value.base64), totalBytes: value.totalBytes })),
    readBytes: async (canonicalPath) =>
      (
        await call(
          context,
          "read byte file",
          { op: "read_bytes", path: canonicalPath },
          bytesSchema,
        )
      ).map((value) => decodeBase64(value.base64)),
    readText: (target) => call(context, "read", { op: "read_text", path: target }, z.string()),
    hashTextFiles: async (paths) =>
      (
        await call(
          context,
          "hash",
          { op: "hash_text_files", paths: [...paths] },
          z.record(z.string(), z.string()),
        )
      ).map((value) => new Map(Object.entries(value))),
    writeText: (target, content, options) =>
      call(
        context,
        "write",
        { op: "write_text", path: target, content, createParents: options.createParents },
        z.null(),
      ).then((result) => result.map(() => undefined)),
    unlink: (target) =>
      call(context, "delete", { op: "unlink", path: target }, z.null()).then((result) =>
        result.map(() => undefined),
      ),
    search: remoteSearchBackend(context),
  };
}
