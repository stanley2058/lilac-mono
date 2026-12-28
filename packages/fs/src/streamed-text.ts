import { localRunner, type RunnerFailure } from "@stanley2058/lilac-remote-runner";
import type { Result as ResultType } from "better-result";

import { textWindowRequest } from "./fs-impl";
import {
  grepTextResultSchema,
  readFileSuccessSchema,
  type GrepTextResult,
  type ReadFileResult,
  type ReadFileStart,
} from "./results";

/** Reads a window of text that is not in a file. */
export async function readTextWindow(params: {
  readonly chunks: AsyncIterable<Uint8Array>;
  readonly resolvedPath: string;
  readonly fileHash: string;
  readonly start?: ReadFileStart;
  readonly maxLines?: number;
  readonly maxCharacters?: number;
  readonly maxOutputBytes: number;
  readonly format?: "raw" | "numbered";
  readonly signal?: AbortSignal;
}): Promise<ResultType<Extract<ReadFileResult, { success: true }>, RunnerFailure>> {
  const reply = await localRunner.call(
    {
      op: "text_window",
      resolvedPath: params.resolvedPath,
      fileHash: params.fileHash,
      ...textWindowRequest(params),
      maxBytes: params.maxOutputBytes,
      format: params.format ?? "raw",
    },
    readFileSuccessSchema,
    { effect: "read", input: params.chunks, signal: params.signal },
  );
  return reply.map(({ value }) => value);
}

/** Searches text that is not in a file. */
export async function grepText(params: {
  readonly content: string;
  readonly reportedPath: string;
  readonly pattern: string;
  readonly regex?: boolean;
  readonly maxMatches?: number;
  readonly signal?: AbortSignal;
}): Promise<ResultType<GrepTextResult, RunnerFailure>> {
  const reply = await localRunner.call(
    {
      op: "grep_text",
      reportedPath: params.reportedPath,
      pattern: params.pattern,
      regex: params.regex ?? false,
      maxMatches: Math.max(1, params.maxMatches ?? 200),
    },
    grepTextResultSchema,
    { effect: "read", input: encodeText(params.content), signal: params.signal },
  );
  return reply.map(({ value }) => value);
}

async function* encodeText(content: string): AsyncGenerator<Uint8Array> {
  yield new TextEncoder().encode(content);
}
