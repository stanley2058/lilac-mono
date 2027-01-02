import fs from "node:fs";
import path from "node:path";
import { anchored } from "./anchors";
import {
  failureOf,
  hashOf,
  isDenied,
  readBytes,
  readText,
  resolveExisting,
  RunnerError,
  type Target,
} from "./paths";

export type Unsupported = (what: string) => never;

export type ReadRequest = Target & {
  readonly start: { readonly type: string; readonly line?: number; readonly column?: number };
  readonly maxLines: number;
  readonly maxCharacters: number;
  readonly maxBytes?: number;
  readonly format: "raw" | "numbered" | "hashline";
};

const CONTENT_FIELDS = {
  raw: "content",
  numbered: "numberedContent",
  hashline: "hashlineContent",
} as const;

/** As many characters as fit into both limits. */
function cut(text: string, characters: number, bytes: number): string {
  let shown = "";
  let used = 0;
  let count = 0;
  for (const character of text) {
    used += Buffer.byteLength(character);
    if (count === characters || used > bytes) break;
    count += 1;
    shown += character;
  }
  return shown;
}

/** The lines of a window, as src/files/read.rs shows them. */
export function readFile(request: ReadRequest, unsupported: Unsupported): object {
  const { start, maxLines, maxCharacters, maxBytes = Number.POSITIVE_INFINITY, format } = request;
  if (start.type !== "line") return unsupported("a read that starts at an offset");
  let real: string;
  let text: string;
  try {
    real = resolveExisting(request, "readFile");
    text = readText(real);
  } catch (error) {
    return { result: failureOf(request.path, error) };
  }
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  const startLine = Math.min(start.line ?? 1, lines.length + 1);
  const selected = lines.slice(startLine - 1, startLine - 1 + maxLines);
  const column = Math.min(start.column ?? 0, [...(selected[0] ?? "")].length);
  if (column > 0) selected[0] = [...selected[0]!].slice(column).join("");
  const digits = String(Math.max(startLine, startLine + selected.length - 1)).length;
  const raw = selected.join("\n");
  const formatted = selected
    .map((line, index) => {
      const number = startLine + index;
      return format === "hashline"
        ? anchored(number, line)
        : `${String(number).padStart(digits)}| ${line}`;
    })
    .join("\n");
  const fits = (candidate: string): boolean =>
    [...candidate].length <= maxCharacters && Buffer.byteLength(candidate) <= maxBytes;
  // An anchor needs the whole line.
  const isWhole = format !== "hashline" || column === 0;
  const shownFormat = isWhole && fits(formatted) ? format : "raw";
  const whole = shownFormat === "raw" ? raw : formatted;
  const shown = cut(whole, maxCharacters, maxBytes);
  const truncated = shown.length < whole.length;
  const complete = truncated ? shown.split("\n").length - 1 : selected.length;
  const endLine = startLine + complete - 1;
  const hasMoreLines = truncated || endLine < lines.length;
  const lastColumn = [...shown.split("\n").at(-1)!].length;
  const nextStart = truncated
    ? {
        type: "line",
        line: startLine + complete,
        column: complete === 0 ? column + lastColumn : lastColumn,
      }
    : { type: "line", line: startLine + selected.length };
  return {
    result: {
      success: true,
      resolvedPath: request.path,
      fileHash: hashOf(text),
      startLine,
      endLine,
      totalLines: lines.length,
      hasMoreLines,
      truncatedByChars: [...whole].length > maxCharacters,
      ...(hasMoreLines ? { nextStart } : {}),
      ...(format === "hashline" && shownFormat === "raw" ? { degradedFromHashline: true } : {}),
      format: shownFormat,
      [CONTENT_FIELDS[shownFormat]]: shown,
    },
    realPath: real,
  };
}

export type ReadBytesRequest = Target & {
  readonly maxBytes?: number;
  readonly prefixBytes?: number;
};

/** `read_file_bytes` in src/files/read.rs. The bytes follow the value of the reply. */
export function readFileBytes(request: ReadBytesRequest): {
  readonly value: object;
  readonly bytes?: Uint8Array;
} {
  const { path, maxBytes = Number.POSITIVE_INFINITY, prefixBytes } = request;
  try {
    const real = resolveExisting(request, "readFile");
    const whole = readBytes(real);
    if (whole.byteLength > maxBytes) {
      const message = `File is too large to inline (${whole.byteLength} bytes; maximum ${maxBytes} bytes): ${path}`;
      const error = { code: "MEDIA_TOO_LARGE", message };
      return { value: { result: { success: false, resolvedPath: path, error } } };
    }
    const bytes = whole.subarray(0, prefixBytes);
    const result = {
      success: true,
      resolvedPath: path,
      fileHash: hashOf(bytes),
      bytesLength: bytes.byteLength,
      ...(prefixBytes === undefined ? {} : { totalBytes: whole.byteLength }),
    };
    return { value: { result, realPath: real }, bytes };
  } catch (error) {
    return { value: { result: failureOf(path, error) } };
  }
}

export type GrepRequest = Target & {
  readonly reportedPath: string;
  readonly pattern: string;
  readonly regex?: boolean;
  readonly maxResults: number;
  readonly fileExtensions?: readonly string[];
  readonly mode: string;
};

const MAX_MATCH_CHARACTERS = 512;

function filesIn(root: string, request: GrepRequest): readonly string[] {
  const found: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.name === ".git") continue;
      if (!request.dangerouslyAllow && isDenied(request.denyPaths, file)) continue;
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile()) found.push(file);
    }
  };
  visit(root);
  return found.sort();
}

/** Files have no ignore rules here, and a pattern is a JavaScript one. */
export function grep(request: GrepRequest, unsupported: Unsupported): object {
  const { mode, pattern, maxResults, fileExtensions = [] } = request;
  if (mode !== "default") return unsupported(`grep in ${mode} mode`);
  const failed = (error: string): object => ({
    result: { mode, truncated: false, results: [], error },
    fileHashes: {},
  });
  let root: string;
  try {
    root = resolveExisting(request, "grep");
  } catch (error) {
    if (error instanceof RunnerError) return failed(error.message);
    throw error;
  }
  const isFile = fs.statSync(root).isFile();
  const searched = isFile ? [root] : filesIn(root, request);
  const matcher = new RegExp(request.regex ? pattern : RegExp.escape(pattern), "u");
  let truncated = false;
  const matches = searched
    .filter(
      (file) =>
        fileExtensions.length === 0 ||
        fileExtensions.some((extension) => file.endsWith(`.${extension.replace(/^\./u, "")}`)),
    )
    .flatMap((file) =>
      readText(file)
        .split(/(?<=\n)/u)
        .map((text, index) => ({ text, line: index + 1 }))
        .filter(({ text }) => text !== "" && matcher.test(text.replace(/\n$/u, "")))
        .map(({ text, line }) => ({
          file: isFile ? request.reportedPath : `./${path.relative(root, file)}`,
          line,
          text,
        })),
    );
  const shown = matches.slice(0, Math.max(1, maxResults)).map((match) => {
    if (match.text.length <= MAX_MATCH_CHARACTERS) return match;
    truncated = true;
    return { ...match, text: `${match.text.slice(0, MAX_MATCH_CHARACTERS)}...[truncated]` };
  });
  return {
    result: { mode, truncated: truncated || matches.length > shown.length, results: shown },
    fileHashes: {},
  };
}
