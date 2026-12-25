import { createHash } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";

import { Result, type Result as ResultType } from "better-result";

import { captureFilesystemOperation, type FileSystemOperationFailed } from "./filesystem-operation";
import { withRegularFile } from "./regular-file";
import { createTextWindowTracker } from "./text-window-tracker";

const BUFFERED_LINE_READ_MAX_BYTES = 16 * 1024 * 1024;

/** Positions count Unicode code points after CRLF normalization, and lines are numbered from 1. */
export type TextScanRequest = {
  readonly start:
    | { readonly type: "line"; readonly line: number; readonly column: number }
    | { readonly type: "offset"; readonly offset: number };
  readonly maxLines: number;
  readonly maxCharacters: number;
};

/** Every host must produce identical values. */
export type TextScan = {
  readonly fileHash: string;
  readonly windowLines: readonly string[];
  readonly totalLines: number;
  readonly selectedLineCount: number;
  readonly firstSelectedLineCharacters: number;
  readonly offsetStartLine?: number;
  readonly offsetStartColumn?: number;
  readonly normalizedStartOffset?: number;
  readonly selectedNextLineOffset?: number;
  readonly sourceOffset: number;
  /** The first selected line longer than hashline allows, with its UTF-16 length. */
  readonly hashlineOverflow?: { readonly line: number; readonly length: number };
};

function resultOutcome<T, E>(
  result: ResultType<T, E>,
): { ok: true; value: T } | { ok: false; error: E } {
  return result.match<{ ok: true; value: T } | { ok: false; error: E }>({
    ok: (value) => ({ ok: true, value }),
    err: (error) => ({ ok: false, error }),
  });
}

export async function scanLocalTextFile(
  canonicalPath: string,
  request: TextScanRequest,
): Promise<ResultType<TextScan, FileSystemOperationFailed>> {
  const { start } = request;
  const decoder = new StringDecoder("utf8");
  const hasher = createHash("sha256");
  const tracker = createTextWindowTracker(request);

  const consumeBufferedFile = (bytes: Buffer) => {
    hasher.update(bytes);
    let lineStart = 0;
    // UTF-8 never uses LF inside a multibyte code point, so line boundaries
    // can be found before decoding the selected window.
    while (true) {
      const newline = bytes.indexOf(0x0a, lineStart);
      if (newline === -1) {
        tracker.consumeBufferedLine(bytes.subarray(lineStart));
        return;
      }

      tracker.consumeBufferedLine(bytes.subarray(lineStart, newline), true);
      tracker.endLine();
      lineStart = newline + 1;
    }
  };

  const consumeLineBytes = (bytes: Buffer) => {
    let offset = 0;
    while (offset < bytes.length) {
      const newline = bytes.indexOf(0x0a, offset);
      const end = newline === -1 ? bytes.length : newline + 1;
      if (tracker.isCurrentLineSelected()) {
        tracker.consumeText(decoder.write(bytes.subarray(offset, end)));
      } else if (newline !== -1) {
        tracker.endLine();
      }
      offset = end;
    }
  };
  const consumeStreamBytes = (bytes: Buffer) => {
    if (start.type === "line") return consumeLineBytes(bytes);
    tracker.consumeText(decoder.write(bytes));
  };
  const bufferedChunks: Buffer[] = [];
  let bufferedBytes = 0;
  let streamHighWaterMark: number | undefined;
  let streamingText = start.type === "offset";
  if (start.type === "line") {
    const stats = resultOutcome(
      await captureFilesystemOperation("stat file for line reading", () => fs.stat(canonicalPath)),
    );
    if (!stats.ok) return Result.err(stats.error);
    if (stats.value.isFile() && stats.value.size > BUFFERED_LINE_READ_MAX_BYTES) {
      streamingText = true;
    } else if (stats.value.isFile() && stats.value.size > 0) {
      streamHighWaterMark = stats.value.size + 1;
    }
  }
  const streamed = resultOutcome(
    await withRegularFile(
      "stream file for reading",
      canonicalPath,
      constants.O_RDONLY,
      async (handle) => {
        for await (const chunk of handle.createReadStream({
          autoClose: false,
          highWaterMark: streamHighWaterMark,
        })) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (!streamingText && bufferedBytes + bytes.length <= BUFFERED_LINE_READ_MAX_BYTES) {
            bufferedChunks.push(bytes);
            bufferedBytes += bytes.length;
            continue;
          }

          if (!streamingText) {
            streamingText = true;
            for (const buffered of bufferedChunks) {
              hasher.update(buffered);
              consumeStreamBytes(buffered);
            }
            bufferedChunks.length = 0;
          }

          hasher.update(bytes);
          consumeStreamBytes(bytes);
        }
      },
    ),
  );
  if (!streamed.ok) return Result.err(streamed.error);

  if (!streamingText) {
    const bytes =
      bufferedChunks.length === 1
        ? bufferedChunks[0]!
        : Buffer.concat(bufferedChunks, bufferedBytes);
    consumeBufferedFile(bytes);
  }

  return Result.ok({
    fileHash: hasher.digest("hex"),
    ...tracker.finish(streamingText ? decoder.end() : ""),
  });
}
