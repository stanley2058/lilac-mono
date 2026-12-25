import type { ReadFileStart, ReadFileResult } from "./fs-impl";
import { renderTextScan, textScanRequest } from "./text-scan-render";
import { createTextWindowTracker } from "./text-window-tracker";

export function createStreamingTextWindow(params: {
  readonly resolvedPath: string;
  readonly fileHash: string;
  readonly start?: ReadFileStart;
  readonly maxLines?: number;
  readonly maxCharacters?: number;
  readonly maxOutputBytes: number;
  readonly format?: "raw" | "numbered";
}) {
  const request = textScanRequest(params);
  const tracker = createTextWindowTracker(request);
  const decoder = new TextDecoder("utf-8", { fatal: true });

  return {
    consume(chunk: Uint8Array) {
      tracker.consumeText(decoder.decode(chunk, { stream: true }));
    },
    finish(): Extract<ReadFileResult, { success: true }> {
      const scan = { ...tracker.finish(decoder.decode()), fileHash: params.fileHash };
      return renderTextScan(request, scan, {
        resolvedPath: params.resolvedPath,
        maxBytes: params.maxOutputBytes,
        format: params.format ?? "raw",
      });
    },
  };
}
