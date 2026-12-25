import type { ReadFileResult, ReadFileStart, ReadFileSuccessBase } from "./fs-impl";
import { buildHashlineWarning, formatHashlineWindow, type HashlineWarning } from "./hashline";
import type { TextScan, TextScanRequest } from "./text-scan";

/** Applies the read defaults and rounds positions and limits to usable integers. */
export function textScanRequest(params: {
  readonly start?: ReadFileStart;
  readonly maxLines?: number;
  readonly maxCharacters?: number;
}): TextScanRequest {
  const { start = { type: "line", line: 1 }, maxLines = 2_000, maxCharacters = 10_000 } = params;
  return {
    start:
      start.type === "line"
        ? {
            type: "line",
            line: Math.max(1, Math.floor(start.line)),
            column: Math.max(0, Math.floor(start.column ?? 0)),
          }
        : { type: "offset", offset: Math.max(0, Math.floor(start.offset)) },
    maxLines: Number.isFinite(maxLines) ? Math.max(1, Math.floor(maxLines)) : 2_000,
    maxCharacters: Number.isFinite(maxCharacters) ? Math.max(1, Math.floor(maxCharacters)) : 10_000,
  };
}

export function renderTextScan(
  request: TextScanRequest,
  scan: TextScan,
  options: {
    readonly resolvedPath: string;
    readonly maxBytes: number;
    readonly format: "raw" | "numbered" | "hashline";
  },
): Extract<ReadFileResult, { success: true }> {
  const { start } = request;
  const { resolvedPath, maxBytes, format } = options;
  const {
    fileHash,
    windowLines,
    totalLines,
    selectedLineCount,
    firstSelectedLineCharacters,
    offsetStartLine,
    offsetStartColumn,
    normalizedStartOffset,
    selectedNextLineOffset,
    sourceOffset,
    hashlineOverflow,
  } = scan;
  const normalizedStartLine =
    start.type === "line" ? Math.min(start.line, totalLines + 1) : (offsetStartLine ?? totalLines);
  const normalizedStartColumn =
    start.type === "line"
      ? Math.min(start.column, firstSelectedLineCharacters)
      : (offsetStartColumn ?? 0);
  const windowEndLine = normalizedStartLine + selectedLineCount - 1;

  let output: string;
  let warnings: HashlineWarning[] | undefined;
  let degradedFromHashline = false;
  let effectiveFormat: "raw" | "numbered" | "hashline" = format;

  if (format === "numbered") {
    const digits = Math.max(1, String(Math.max(windowEndLine, normalizedStartLine)).length);
    output = windowLines
      .map((line, i) => `${String(normalizedStartLine + i).padStart(digits, " ")}| ${line}`)
      .join("\n");
  } else if (format === "hashline") {
    if (normalizedStartColumn > 0) {
      effectiveFormat = "raw";
      degradedFromHashline = true;
      output = windowLines.join("\n");
    } else if (hashlineOverflow) {
      effectiveFormat = "raw";
      degradedFromHashline = true;
      warnings = [buildHashlineWarning(hashlineOverflow.line, hashlineOverflow.length)];
      output = windowLines.join("\n");
    } else {
      output = formatHashlineWindow(windowLines, normalizedStartLine);
    }
  } else {
    output = windowLines.join("\n");
  }
  const includesOffsetBoundaryNewline =
    start.type === "offset" &&
    selectedLineCount >= request.maxLines &&
    selectedNextLineOffset !== undefined;
  if (includesOffsetBoundaryNewline) output += "\n";

  let outputCharacters = Array.from(output);
  if (
    (outputCharacters.length > request.maxCharacters ||
      Buffer.byteLength(output, "utf8") > maxBytes) &&
    effectiveFormat !== "raw"
  ) {
    effectiveFormat = "raw";
    degradedFromHashline ||= format === "hashline";
    output = windowLines.join("\n") + (includesOffsetBoundaryNewline ? "\n" : "");
    outputCharacters = Array.from(output);
  }
  const truncatedByChars = outputCharacters.length > request.maxCharacters;
  const boundedCharacters: string[] = [];
  let outputBytes = 0;
  for (const character of outputCharacters.slice(0, request.maxCharacters)) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (outputBytes + characterBytes > maxBytes) break;
    boundedCharacters.push(character);
    outputBytes += characterBytes;
  }
  const truncatedByBytes =
    boundedCharacters.length < Math.min(outputCharacters.length, request.maxCharacters);
  output = boundedCharacters.join("");
  const truncated = truncatedByChars || truncatedByBytes;
  const completeLines = truncated ? output.split("\n").length - 1 : selectedLineCount;
  const endLine = truncated ? normalizedStartLine + completeLines - 1 : windowEndLine;
  const hasMoreLines = truncated || endLine < totalLines;
  let nextStart: ReadFileStart | undefined;
  if (hasMoreLines) {
    if (start.type === "offset") {
      nextStart = {
        type: "offset",
        offset: truncated
          ? (normalizedStartOffset ?? sourceOffset) + Array.from(output).length
          : (selectedNextLineOffset ?? normalizedStartOffset ?? sourceOffset),
      };
    } else if (truncated) {
      nextStart = {
        type: "line",
        line: normalizedStartLine + completeLines,
        column:
          completeLines === 0
            ? normalizedStartColumn + Array.from(output).length
            : Array.from(output.slice(output.lastIndexOf("\n") + 1)).length,
      };
    } else {
      nextStart = {
        type: "line",
        line: selectedLineCount > 0 ? normalizedStartLine + selectedLineCount : normalizedStartLine,
        ...(selectedLineCount === 0 && normalizedStartColumn > 0
          ? { column: normalizedStartColumn }
          : {}),
      };
    }
  }

  const base: ReadFileSuccessBase = {
    success: true,
    resolvedPath,
    fileHash,
    startLine: normalizedStartLine,
    endLine,
    totalLines,
    hasMoreLines,
    truncatedByChars,
    ...(nextStart ? { nextStart } : {}),
    ...(warnings ? { warnings } : {}),
    ...(degradedFromHashline ? { degradedFromHashline } : {}),
  };

  if (effectiveFormat === "numbered") {
    return { ...base, format: "numbered", numberedContent: output };
  }

  if (effectiveFormat === "hashline") {
    return { ...base, format: "hashline", hashlineContent: output };
  }

  return { ...base, format: "raw", content: output };
}
