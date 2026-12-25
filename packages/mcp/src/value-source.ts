import path from "node:path";

import { isRecord } from "@stanley2058/lilac-utils";
import { Result, TaggedError, type Result as ResultType } from "better-result";
import { z } from "zod";

import { captureError } from "@stanley2058/lilac-utils/error-capture";
import type { McpValueSource } from "./config-types";
import { opaqueErrorMessage, rethrowPanic } from "@stanley2058/lilac-utils/mcp-error-format";

type JsonValue =
  | null
  | string
  | number
  | boolean
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export class McpValueResolutionError extends TaggedError("McpValueResolutionError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export type McpValueResolution = ResultType<string, McpValueResolutionError>;
export type McpValueMapResolution = ResultType<Record<string, string>, McpValueResolutionError>;

export type McpValueResolutionContext = {
  /** Relative file sources resolve from the directory containing mcp-config.yaml. */
  readonly baseDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly readTextFile?: (filePath: string) => Promise<string>;
};

const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.string(),
    z.number(),
    z.boolean(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

function quoteJsonPointerSegment(segment: string): string {
  return JSON.stringify(segment);
}

function decodeJsonPointerSegment(segment: string): ResultType<string, McpValueResolutionError> {
  if (/~(?:[^01]|$)/.test(segment)) {
    return Result.err(
      new McpValueResolutionError({
        message: `JSON pointer segment ${JSON.stringify(segment)} has invalid escaping`,
      }),
    );
  }
  return Result.ok(segment.replaceAll("~1", "/").replaceAll("~0", "~"));
}

export function resolveJsonPointer(
  document: JsonValue,
  pointer: string,
): ResultType<JsonValue, McpValueResolutionError> {
  if (pointer === "") return Result.ok(document);
  if (!pointer.startsWith("/")) {
    return Result.err(
      new McpValueResolutionError({
        message: `JSON pointer must be empty or start with '/': ${JSON.stringify(pointer)}`,
      }),
    );
  }

  const rawSegments = pointer.slice(1).split("/");
  const resolveAt = (
    current: JsonValue,
    segmentIndex: number,
  ): ResultType<JsonValue, McpValueResolutionError> => {
    const rawSegment = rawSegments[segmentIndex];
    if (rawSegment === undefined) return Result.ok(current);
    const decodedSegment = decodeJsonPointerSegment(rawSegment);
    const continueSegment = decodedSegment.match<
      () => ResultType<JsonValue, McpValueResolutionError>
    >({
      err: (error) => () => Result.err(error),
      ok: (segment) => () => {
        if (Array.isArray(current)) {
          if (!/^(0|[1-9][0-9]*)$/.test(segment)) {
            return Result.err(
              new McpValueResolutionError({
                message: `JSON pointer segment ${quoteJsonPointerSegment(segment)} is not an array index`,
              }),
            );
          }
          const index = Number(segment);
          const value = current[index];
          if (index >= current.length || value === undefined) {
            return Result.err(
              new McpValueResolutionError({
                message: `JSON pointer array index ${segment} is out of bounds`,
              }),
            );
          }
          return resolveAt(value, segmentIndex + 1);
        }
        if (isRecord(current)) {
          const value = current[segment];
          if (!Object.hasOwn(current, segment) || value === undefined) {
            return Result.err(
              new McpValueResolutionError({
                message: `JSON pointer segment ${quoteJsonPointerSegment(segment)} does not exist`,
              }),
            );
          }
          return resolveAt(value, segmentIndex + 1);
        }
        return Result.err(
          new McpValueResolutionError({
            message: `JSON pointer segment ${quoteJsonPointerSegment(segment)} has no parent object`,
          }),
        );
      },
    });
    return continueSegment();
  };
  return resolveAt(document, 0);
}

async function captureTextFileRead(
  filePath: string,
  source: string,
  context: McpValueResolutionContext,
): Promise<McpValueResolution> {
  const captured = await Result.tryPromise({
    try: () => (context.readTextFile ? context.readTextFile(filePath) : Bun.file(filePath).text()),
    catch: (cause) => captureError(cause, "Unknown error"),
  });
  if (captured.isErr()) {
    const { cause } = captured.error;
    rethrowPanic(cause);
    return Result.err(
      new McpValueResolutionError({
        cause,
        message: `failed to read ${source}: ${opaqueErrorMessage(cause)}`,
      }),
    );
  }
  return Result.ok(captured.value);
}

function decodeJsonValue(
  source: string,
  text: string,
): ResultType<JsonValue, McpValueResolutionError> {
  const json = Result.try({
    try: (): unknown => JSON.parse(text),
    catch: (cause) => captureError(cause, `failed to parse ${source}`),
  });
  if (json.isErr()) {
    const { cause } = json.error;
    rethrowPanic(cause);
    return Result.err(
      new McpValueResolutionError({
        cause,
        message: `failed to parse ${source} as JSON: ${opaqueErrorMessage(cause)}`,
      }),
    );
  }
  const parsed = jsonValueSchema.safeParse(json.value);
  if (!parsed.success) {
    return Result.err(
      new McpValueResolutionError({
        cause: parsed.error,
        message: `failed to parse ${source} as JSON: ${parsed.error.message}`,
      }),
    );
  }
  return Result.ok(parsed.data);
}

export async function resolveMcpValueSource(
  source: McpValueSource,
  context: McpValueResolutionContext,
): Promise<McpValueResolution> {
  if (typeof source === "string") return Result.ok(source);

  if ("env" in source) {
    const value = context.env[source.env];
    return value === undefined
      ? Result.err(
          new McpValueResolutionError({
            message: `environment variable ${source.env} is not set`,
          }),
        )
      : Result.ok(`${source.prefix ?? ""}${value}`);
  }

  const filePath = path.isAbsolute(source.file)
    ? source.file
    : path.resolve(context.baseDir, source.file);
  const read = await captureTextFileRead(filePath, source.file, context);
  if (read.isErr()) return Result.err(read.error);
  const { pointer } = source;
  if (pointer === undefined) return Result.ok(`${source.prefix ?? ""}${read.value.trim()}`);
  const document = decodeJsonValue(source.file, read.value);
  if (document.isErr()) return Result.err(document.error);
  const resolved = resolveJsonPointer(document.value, pointer);
  if (resolved.isErr()) {
    return Result.err(
      new McpValueResolutionError({
        cause: resolved.error,
        message: `${source.file}: ${resolved.error.message}`,
      }),
    );
  }
  if (typeof resolved.value !== "string") {
    return Result.err(
      new McpValueResolutionError({
        message: `${source.file}: pointer ${pointer} did not resolve to a string`,
      }),
    );
  }
  return Result.ok(`${source.prefix ?? ""}${resolved.value}`);
}

export async function resolveMcpValueSourceMap(
  sources: Readonly<Record<string, McpValueSource>>,
  context: McpValueResolutionContext,
): Promise<McpValueMapResolution> {
  const values: Record<string, string> = {};
  for (const key of Object.keys(sources).sort()) {
    const source = sources[key];
    if (source === undefined) continue;
    const resolved = await resolveMcpValueSource(source, context);
    if (resolved.isErr()) {
      return Result.err(
        new McpValueResolutionError({
          cause: resolved.error,
          message: `${key}: ${resolved.error.message}`,
        }),
      );
    }
    values[key] = resolved.value;
  }
  return Result.ok(values);
}

const INVALID_HEADER_NAME = /[^!#$%&'*+\-.^_`|~0-9A-Za-z]/;
const INVALID_HEADER_VALUE = /[\0\r\n]/;

export function validateHttpHeaders(
  headers: Readonly<Record<string, string>>,
): ResultType<void, McpValueResolutionError> {
  for (const [name, value] of Object.entries(headers)) {
    if (name.length === 0 || INVALID_HEADER_NAME.test(name)) {
      return Result.err(
        new McpValueResolutionError({
          message: `header name ${JSON.stringify(name)} is not a valid HTTP token`,
        }),
      );
    }
    if (INVALID_HEADER_VALUE.test(value)) {
      return Result.err(
        new McpValueResolutionError({
          message: `header ${name} contains characters that are not valid in an HTTP header value`,
        }),
      );
    }
  }
  return Result.ok();
}
