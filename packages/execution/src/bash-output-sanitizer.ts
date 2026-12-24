import { StringDecoder } from "node:string_decoder";
import fs from "node:fs/promises";

import { BufferedFileSink } from "@stanley2058/lilac-coding-tools/buffered-file-sink";
import { isPanic } from "@stanley2058/lilac-utils";
import { Panic, Result, TaggedError, type Result as ResultType } from "better-result";

import {
  captureRuntimeError,
  projectCapturedRuntimeError,
} from "@stanley2058/lilac-utils/runtime-error-format";
import { AuthorizationHeaderRedactor } from "@stanley2058/lilac-tool-results/authorization-redactor";
import {
  normalizeLiteralSecrets,
  REDACTION_PLACEHOLDER,
} from "@stanley2058/lilac-tool-results/literal-redactor";
import {
  NON_PROP_NAME_PART,
  redactSecrets,
  SECRET_QUERY_VALUE_BODY,
  SECRET_VALUE_BODY,
  SECRET_VALUE_OPENING,
} from "@stanley2058/lilac-tool-results/secret-redaction";
import {
  adaptToolResultToHost,
  preserveToolPanic,
} from "@stanley2058/lilac-utils/tool-result-adapters";

type AnsiState = "plain" | "escape" | "csi" | "osc" | "osc-escape";
/** A line without a break is released at its last space from this length on. */
const LONG_LINE_CHARS = 64 * 1024;
/** Text without a space is redacted whole up to this length. */
const MAX_HELD_CHARS = 1024 * 1024;
/**
 * Hard memory ceiling for raw output retained before sanitized output exceeds
 * its preview cap. Complete overflow retention is abandoned at this boundary.
 */
export const MAX_PRE_OVERFLOW_RAW_BYTES = 64 * 1024 * 1024;

export function getPreOverflowRawByteLimit(maxChars: number): number {
  if (maxChars === Number.POSITIVE_INFINITY) return MAX_PRE_OVERFLOW_RAW_BYTES;
  const normalizedMaxChars = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 0;
  return Math.min(MAX_PRE_OVERFLOW_RAW_BYTES, (normalizedMaxChars + MAX_HELD_CHARS) * 4);
}
const SENSITIVE_ASSIGNMENT_KEY_PARTS = [
  "TOKEN",
  "SECRET",
  "PASSWORD",
  "PASS",
  "KEY",
  "CREDENTIALS",
] as const;

const NEWLINE = 0x0a;
const ESCAPE = 0x1b;
const BELL = 0x07;
const C1_CSI = 0x9b;
const C1_OSC = 0x9d;
const C1_ST = 0x9c;

function isStrippedControlCode(code: number): boolean {
  if (code > 0x9f) return false;
  if (code >= 0x7f) return true;
  return code < 0x20 && code !== 0x09 && code !== 0x0a;
}

function findStrippedControl(input: string, from: number): number {
  for (let index = from; index < input.length; index += 1) {
    if (isStrippedControlCode(input.charCodeAt(index))) return index;
  }
  return -1;
}

type AnsiScan = { readonly input: string; output: string; copiedFrom: number };

export class StreamingAnsiStripper {
  private state: AnsiState = "plain";

  // Text is scanned in runs and copied by slice, because bash output is mostly plain text and
  // a per-character loop made this stage a throughput bottleneck.
  write(input: string): string {
    const scan: AnsiScan = { input, output: "", copiedFrom: 0 };
    let index = 0;
    while (index < input.length) {
      index =
        this.state === "plain" ? this.copyPlainRun(scan, index) : this.skipSequence(scan, index);
    }
    if (scan.copiedFrom === 0) return input;
    return scan.output + input.slice(scan.copiedFrom);
  }

  private copyPlainRun(scan: AnsiScan, from: number): number {
    const { input } = scan;
    const control = findStrippedControl(input, from);
    if (control < 0) return input.length;

    scan.output += input.slice(scan.copiedFrom, control);
    scan.copiedFrom = control + 1;
    const code = input.charCodeAt(control);
    if (code === ESCAPE) this.state = "escape";
    if (code === C1_CSI) this.state = "csi";
    if (code === C1_OSC) this.state = "osc";
    return control + 1;
  }

  private skipSequence(scan: AnsiScan, index: number): number {
    const { input } = scan;
    const code = input.charCodeAt(index);
    // A program that dies can leave a title open, which must not hide the lines that follow.
    const isOpenTitle = this.state === "osc" || this.state === "osc-escape";
    if (isOpenTitle && code === NEWLINE) {
      this.state = "plain";
      scan.copiedFrom = index;
      return index;
    }
    // The character after ESC is consumed whole, so an astral character does not leave half of
    // its surrogate pair behind.
    const next = this.state === "escape" ? index + codePointUnits(input, index) : index + 1;
    this.state = nextSequenceState(this.state, code);
    scan.copiedFrom = next;
    return next;
  }
}

function codePointUnits(input: string, index: number): number {
  return (input.codePointAt(index) ?? 0) > 0xffff ? 2 : 1;
}

function nextSequenceState(state: AnsiState, code: number): AnsiState {
  switch (state) {
    case "escape":
      if (code === 0x5b) return "csi";
      return code === 0x5d ? "osc" : "plain";
    case "csi":
      return code >= 0x40 && code <= 0x7e ? "plain" : "csi";
    case "osc":
      if (code === BELL || code === C1_ST) return "plain";
      return code === ESCAPE ? "osc-escape" : "osc";
    case "osc-escape":
      if (code === 0x5c || code === BELL) return "plain";
      return code === ESCAPE ? "osc-escape" : "osc";
    case "plain":
      return "plain";
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export class StreamingLiteralRedactor {
  private carry = "";
  private readonly secrets: readonly string[];
  private readonly maxSecretLength: number;
  private readonly matcher: RegExp | null;

  constructor(secrets: readonly string[]) {
    this.secrets = normalizeLiteralSecrets(secrets);
    this.maxSecretLength = Math.max(0, ...this.secrets.map((value) => value.length));
    // Alternatives keep the order of `secrets`, so the longest secret still wins at a position.
    this.matcher =
      this.secrets.length > 0 ? new RegExp(this.secrets.map(escapeRegExp).join("|"), "g") : null;
  }

  write(input: string): string {
    return this.process(this.carry + input, false);
  }

  end(): string {
    return this.process(this.carry, true);
  }

  private process(input: string, final: boolean): string {
    const { matcher } = this;
    if (!matcher) return input;

    // Only the last `maxSecretLength - 1` characters can be the start of a secret that the next
    // chunk completes. Everything before them is matched in bulk.
    const tailStart = final ? input.length : Math.max(0, input.length - this.maxSecretLength + 1);
    let output = "";
    let cursor = 0;
    while (cursor < tailStart) {
      matcher.lastIndex = cursor;
      const match = matcher.exec(input);
      if (!match || match.index >= tailStart) {
        output += input.slice(cursor, tailStart);
        cursor = tailStart;
        break;
      }
      output += input.slice(cursor, match.index) + REDACTION_PLACEHOLDER;
      cursor = match.index + match[0].length;
    }

    while (cursor < input.length) {
      // Hold back only text that the next chunk could complete into a secret, so a quiet
      // long-running process still shows its latest output. This runs before matching
      // because a longer secret takes precedence over a shorter one at the same position.
      if (this.couldStartSecret(input, cursor)) break;

      const secret = this.secrets.find((value) => input.startsWith(value, cursor));
      if (secret) {
        output += REDACTION_PLACEHOLDER;
        cursor += secret.length;
        continue;
      }

      const units = codePointUnits(input, cursor);
      output += input.slice(cursor, cursor + units);
      cursor += units;
    }

    this.carry = input.slice(cursor);
    return output;
  }

  private couldStartSecret(input: string, cursor: number): boolean {
    if (input.length - cursor >= this.maxSecretLength) return false;
    const remaining = input.slice(cursor);
    return this.secrets.some(
      (secret) => secret.length > remaining.length && secret.startsWith(remaining),
    );
  }
}

type AssignmentState = "plain" | "key" | "prop" | "prop-brace" | "opening" | "redacting";
/** In the query of a URL, `#` ends a value. Everywhere else it can belong to a password. */
type UrlState = "none" | "address" | "query" | "fragment";
type AssignmentScan = { readonly input: string; output: string; copiedFrom: number };

const EQUALS = 0x3d;
const NON_PROP_NAME = new RegExp(NON_PROP_NAME_PART);
const WORD_END = /[\s"']/;
// A key part that straddles two chunks has at most this many characters in the first one.
const KEY_TAIL_CHARS = Math.max(...SENSITIVE_ASSIGNMENT_KEY_PARTS.map((part) => part.length)) - 1;

// Matches /[A-Z0-9_]/iu. Unicode case folding makes that class also accept the long s and the
// Kelvin sign.
function isKeyCode(code: number): boolean {
  if (code >= 0x61 && code <= 0x7a) return true;
  if (code >= 0x41 && code <= 0x5a) return true;
  if (code >= 0x30 && code <= 0x39) return true;
  return code === 0x5f || code === 0x17f || code === 0x212a;
}

const VALUE_OPENING = new RegExp(SECRET_VALUE_OPENING, "iy");
const VALUE_BODY = new RegExp(SECRET_VALUE_BODY, "y");
const QUERY_VALUE_BODY = new RegExp(SECRET_QUERY_VALUE_BODY, "y");

function matchEnd(sticky: RegExp, input: string, from: number): number {
  sticky.lastIndex = from;
  return from + (sticky.exec(input)?.[0].length ?? 0);
}

export class StreamingSensitiveAssignmentRedactor {
  private state: AssignmentState = "plain";
  private keyTail = "";
  private sensitiveKey = false;
  private mayBeProp = true;
  private valueBody = VALUE_BODY;
  /** The last two characters of the text before. */
  private previous = "";
  private url: UrlState = "none";

  // No text is held back between chunks.
  write(input: string): string {
    const scan: AssignmentScan = { input, output: "", copiedFrom: 0 };
    let index = 0;
    while (index < input.length) index = this.advance(scan, index);
    this.previous = this.textBefore(input, input.length);
    return scan.output + input.slice(scan.copiedFrom);
  }

  private advance(scan: AssignmentScan, index: number): number {
    switch (this.state) {
      case "plain":
        return this.findKeyStart(scan.input, index);
      case "key":
        return this.readKey(scan, index);
      case "prop":
        return this.readPropStart(scan, index);
      case "prop-brace":
        return this.readPropValue(scan, index);
      case "opening":
        return this.dropOpening(scan, index);
      case "redacting":
        return this.dropValue(scan, index);
    }
  }

  private findKeyStart(input: string, from: number): number {
    let index = from;
    while (index < input.length && !isKeyCode(input.charCodeAt(index))) {
      this.url = this.urlStateAfter(input, index);
      index += 1;
    }
    if (index === input.length) return index;

    const isParameter = this.url === "query" && /[?&]$/.test(this.textBefore(input, index));
    this.valueBody = isParameter ? QUERY_VALUE_BODY : VALUE_BODY;
    this.state = "key";
    this.keyTail = "";
    this.sensitiveKey = false;
    this.mayBeProp = /[a-z]/.test(input.charAt(index));
    return index;
  }

  private textBefore(input: string, index: number): string {
    const text = input.slice(Math.max(0, index - 2), index);
    return text.length === 2 ? text : (this.previous + text).slice(-2);
  }

  private urlStateAfter(input: string, index: number): UrlState {
    const character = input.charAt(index);
    if (this.url === "none")
      return character === "/" && this.textBefore(input, index) === ":/" ? "address" : "none";
    if (WORD_END.test(character)) return "none";
    if (character === "#") return "fragment";
    return character === "?" && this.url === "address" ? "query" : this.url;
  }

  private readKey(scan: AssignmentScan, from: number): number {
    const { input } = scan;
    let end = from;
    while (end < input.length && isKeyCode(input.charCodeAt(end))) end += 1;
    if (end === input.length) {
      this.noteKeyRun(input.slice(from, end));
      return end;
    }

    // Most identifiers are not assignments, so only a key that reaches "=" is classified.
    if (input.charCodeAt(end) !== EQUALS) {
      this.state = "plain";
      return end;
    }

    this.noteKeyRun(input.slice(from, end));
    if (!this.sensitiveKey) {
      this.state = "plain";
      return end + 1;
    }

    if (this.mayBeProp) {
      this.state = "prop";
      return end + 1;
    }
    return this.startValue(scan, end + 1);
  }

  /** Reads what follows `key=`. */
  private readPropStart(scan: AssignmentScan, index: number): number {
    if (scan.input.charAt(index) !== "{") return this.startValue(scan, index);
    this.state = "prop-brace";
    return index + 1;
  }

  /** Reads what follows `key={`, where only a string can be a secret. */
  private readPropValue(scan: AssignmentScan, index: number): number {
    if (/["'\\]/.test(scan.input.charAt(index))) return this.startValue(scan, index);
    this.state = "plain";
    return index;
  }

  private startValue(scan: AssignmentScan, from: number): number {
    scan.output += scan.input.slice(scan.copiedFrom, from) + REDACTION_PLACEHOLDER;
    scan.copiedFrom = from;
    this.state = "opening";
    return from;
  }

  private dropOpening(scan: AssignmentScan, from: number): number {
    const end = matchEnd(VALUE_OPENING, scan.input, from);
    if (WORD_END.test(scan.input.slice(from, end))) this.url = "none";
    scan.copiedFrom = end;
    if (end < scan.input.length) this.state = "redacting";
    return end;
  }

  private dropValue(scan: AssignmentScan, from: number): number {
    const end = matchEnd(this.valueBody, scan.input, from);
    if (this.url !== "none" && scan.input.slice(from, end).includes("#")) this.url = "fragment";
    scan.copiedFrom = end;
    if (end < scan.input.length) this.state = "plain";
    return end;
  }

  private noteKeyRun(run: string): void {
    if (run.length === 0) return;
    const seen = this.keyTail + run.toUpperCase();
    this.sensitiveKey ||= SENSITIVE_ASSIGNMENT_KEY_PARTS.some((part) => seen.includes(part));
    this.mayBeProp &&= !NON_PROP_NAME.test(seen);
    this.keyTail = seen.slice(-KEY_TAIL_CHARS);
  }
}

const LAST_SPACE = /\s\S*$/;
const LAST_DELIMITER = /[\s,;"'&|][^\s,;"'&|]*$/;
const VALUE_END = /[\s"'&#]/;
const CUT_TRIES = 8;
const GOLDEN_RATIO = 0.618;

/**
 * A URL password that can still go on. A URL has to encode `/`, `?`, `#`, and `"` in a password, so what has one of
 * them after the colon is ordinary text.
 */
const OPEN_PASSWORD = /https?:\/\/[^\s/:@]+:[^\s/?#"@]*$/i;
const PASSWORD_END = /[\s/?#"@]/;

class StreamingPatternRedactor {
  private held = "";
  /** The length of the held text from which on a part of it can be released. */
  private releaseAt = LONG_LINE_CHARS;
  private isMidLine = false;
  /** Ends a value that was too long to hold. */
  private droppedUntil: RegExp | null = null;
  private readonly assignmentRedactor = new StreamingSensitiveAssignmentRedactor();
  private readonly headerRedactor = new AuthorizationHeaderRedactor();

  write(input: string): string {
    const text = this.dropLongValue(this.assignmentRedactor.write(input));
    const lineStart = text.lastIndexOf("\n") + 1;
    if (lineStart === 0) return this.hold(text);

    const lines = this.redact(this.held + text.slice(0, lineStart));
    this.held = "";
    this.releaseAt = LONG_LINE_CHARS;
    this.isMidLine = false;
    return lines + this.hold(text.slice(lineStart));
  }

  end(): string {
    const output = this.redact(this.held);
    this.held = "";
    return output;
  }

  private redact(text: string): string {
    return redactSecrets(text, [], (part) => this.headerRedactor.redact(part, this.isMidLine));
  }

  private hold(text: string): string {
    this.held += text;
    let output = "";
    while (this.held.length >= this.releaseAt) output += this.releaseLongLine();
    return output;
  }

  private releaseLongLine(): string {
    const text = this.held.slice(0, MAX_HELD_CHARS);
    // Of all secrets, only the value of a header can have spaces.
    const mayHaveHeader = this.headerRedactor.hasOpenHeader || /authorization/i.test(text);
    const lastSpace = mayHaveHeader ? -1 : text.search(LAST_SPACE);
    if (lastSpace > 0) return this.release(lastSpace);
    if (text.length < MAX_HELD_CHARS) {
      this.releaseAt = Math.min(this.held.length + LONG_LINE_CHARS, MAX_HELD_CHARS);
      return "";
    }

    const openPassword = text.search(OPEN_PASSWORD);
    const cut = this.findSafeCut(text, openPassword < 0 ? text.length : openPassword);
    if (cut > 0) return this.release(cut);

    const output = this.release(text.length);
    const end = openPassword < 0 ? VALUE_END : PASSWORD_END;
    this.dropUntil(mayHaveHeader ? /\n/ : end);
    return output.endsWith(REDACTION_PLACEHOLDER) ? output : REDACTION_PLACEHOLDER;
  }

  /**
   * Finds where a text can be divided so that both parts show what the whole shows. Prefers a place that half of
   * the text follows, because a secret that starts before it then has its end in the text.
   */
  private findSafeCut(text: string, last: number): number {
    const redacted = this.redactParts([text]);
    for (const end of [text.length / 2, text.length - LONG_LINE_CHARS]) {
      for (let tries = 0; tries < CUT_TRIES; tries += 1) {
        // Uneven distances, because in a repeated text even ones can all lead into the same secret.
        const limit = Math.floor(Math.min(end, last) * (1 - ((tries * GOLDEN_RATIO) % 1)));
        const delimiter = text.slice(0, limit).search(LAST_DELIMITER);
        const isInsidePair = /[\uDC00-\uDFFF]/.test(text.charAt(limit));
        const cut = delimiter > 0 ? delimiter : limit - Number(isInsidePair);
        if (this.redactParts([text.slice(0, cut), text.slice(cut)]) === redacted) return cut;
      }
    }
    return -1;
  }

  /** Redacts parts of a line without a change to the state. */
  private redactParts(parts: readonly string[]): string {
    const headerRedactor = this.headerRedactor.clone();
    return parts
      .map((text, index) => {
        const isMidLine = this.isMidLine || index > 0;
        return redactSecrets(text, [], (part) => headerRedactor.redact(part, isMidLine));
      })
      .join("");
  }

  private release(length: number): string {
    const output = this.redact(this.held.slice(0, length));
    this.held = this.held.slice(length);
    this.releaseAt = LONG_LINE_CHARS;
    this.isMidLine = true;
    return output;
  }

  private dropUntil(end: RegExp): void {
    this.droppedUntil = end;
    this.headerRedactor.noteDroppedText();
    this.held = this.dropLongValue(this.held);
  }

  private dropLongValue(input: string): string {
    if (!this.droppedUntil) return input;

    const end = input.search(this.droppedUntil);
    if (end < 0) return "";
    this.droppedUntil = null;
    return input.slice(end);
  }
}

type BashOutputSanitizer = {
  write(chunk: Uint8Array): string;
  end(): string;
};

export function createBashOutputSanitizer(literalSecrets: readonly string[]): BashOutputSanitizer {
  const decoder = new StringDecoder("utf8");
  const ansiStripper = new StreamingAnsiStripper();
  const redactor = new StreamingLiteralRedactor(literalSecrets);
  const patternRedactor = new StreamingPatternRedactor();

  return {
    write(chunk) {
      return patternRedactor.write(
        redactor.write(ansiStripper.write(decoder.write(Buffer.from(chunk)))),
      );
    },
    end() {
      const literalTail = redactor.write(ansiStripper.write(decoder.end())) + redactor.end();
      return patternRedactor.write(literalTail) + patternRedactor.end();
    },
  };
}

export function sanitizeBashOutputText(
  value: string,
  literalSecrets: readonly string[] = [],
): string {
  const sanitizer = createBashOutputSanitizer(literalSecrets);
  return sanitizer.write(Buffer.from(value, "utf8")) + sanitizer.end();
}

export type SanitizedStreamTextResult = {
  text: string;
  totalChars: number;
  totalBytes: number;
  capped: boolean;
  overflowFilePath?: string;
  /** `stopSignal` ended the read before the stream did. */
  wasStopped?: boolean;
};

/** Lets something else take over the output while the command still runs. */
export type StreamHandoff = {
  /** Receives all sanitized text from the start. */
  readonly onText: (text: string) => Promise<void>;
  /** Once this aborts, only `onText` gets the output, and the output kept here is dropped. */
  readonly signal: AbortSignal;
};

export type StreamOutputBudget = {
  maxBytes: number;
  consumedBytes: number;
  exceeded: boolean;
  onExceeded(): void;
};

export class BashOutputStreamError extends TaggedError("BashOutputStreamError")<{
  readonly operation: string;
  readonly cause: unknown;
  readonly message: string;
}> {}

export class BashOutputStreamAndCleanupError extends TaggedError(
  "BashOutputStreamAndCleanupError",
)<{
  readonly primary: BashOutputStreamError;
  readonly cleanup: BashOutputCleanupError;
  readonly message: string;
}> {}

export class BashOutputCleanupError extends TaggedError("BashOutputCleanupError")<{
  readonly failures: readonly BashOutputStreamError[];
  readonly message: string;
}> {}

export type BashOutputReadError =
  | BashOutputStreamError
  | BashOutputCleanupError
  | BashOutputStreamAndCleanupError;
type BashOutputSource = BodyInit | number | undefined;

interface BashOverflowSink {
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

export interface BashOutputOverflowOperations {
  open(target: string): Promise<BashOverflowSink>;
  remove(target: string): Promise<void>;
}

const DEFAULT_OVERFLOW_OPERATIONS: BashOutputOverflowOperations = {
  open: (target) => BufferedFileSink.open(target, { flags: "wx", mode: 0o600 }),
  remove: (target) => fs.rm(target, { force: true }),
};

function settleBashOutputCleanup(
  operation: string,
  run: () => Promise<void>,
): Promise<ResultType<void, BashOutputStreamError | Panic>> {
  return Result.tryPromise({
    try: run,
    catch: (caught) =>
      Panic.is(caught)
        ? caught
        : new BashOutputStreamError({
            operation,
            cause: caught,
            message: `Bash output failed while ${operation}`,
          }),
  });
}

function captureBashOutputOperation<T>(params: {
  readonly operation: string;
  readonly run: () => Awaited<T>;
}): ResultType<T, BashOutputStreamError | Panic> {
  const captured = Result.try({ try: params.run, catch: captureRuntimeError }).mapError((error) =>
    projectCapturedRuntimeError(error, `Opaque Bash output ${params.operation} failure`),
  );
  return captured.match<() => ResultType<T, BashOutputStreamError | Panic>>({
    ok: (value) => () => Result.ok(value),
    err: (error) => () =>
      Result.err(
        isPanic(error)
          ? error
          : new BashOutputStreamError({
              operation: params.operation,
              cause: error,
              message: `Bash output failed while ${params.operation}`,
            }),
      ),
  })();
}

async function captureBashOutputPromise<T>(params: {
  readonly operation: string;
  readonly run: () => Promise<T>;
}): Promise<ResultType<T, BashOutputStreamError | Panic>> {
  const captured = (
    await Result.tryPromise({ try: params.run, catch: captureRuntimeError })
  ).mapError((error) =>
    projectCapturedRuntimeError(error, `Opaque Bash output ${params.operation} failure`),
  );
  return captured.match<() => ResultType<T, BashOutputStreamError | Panic>>({
    ok: (value) => () => Result.ok(value),
    err: (error) => () =>
      Result.err(
        isPanic(error)
          ? error
          : new BashOutputStreamError({
              operation: params.operation,
              cause: error,
              message: `Bash output failed while ${params.operation}`,
            }),
      ),
  })();
}

function combineBashOutputAndCleanup(
  primary: BashOutputStreamError,
  cleanup: BashOutputCleanupError,
): BashOutputStreamAndCleanupError {
  return new BashOutputStreamAndCleanupError({
    primary,
    cleanup,
    message: `${primary.message}; cleanup also failed: ${cleanup.message}`,
  });
}

export async function readSanitizedStreamTextCappedResult(
  stream: BashOutputSource,
  maxChars: number,
  options?: {
    overflowFilePath?: string;
    literalSecrets?: readonly string[];
    onActivity?: () => void;
    outputBudget?: StreamOutputBudget;
    overflowOperations?: BashOutputOverflowOperations;
    /** Ends the read early and returns the output captured so far. */
    stopSignal?: AbortSignal;
    handoff?: StreamHandoff;
  },
): Promise<ResultType<SanitizedStreamTextResult, BashOutputReadError>> {
  if (!stream || typeof stream === "number") {
    return Result.ok({ text: "", totalChars: 0, totalBytes: 0, capped: false });
  }

  const sanitizer = createBashOutputSanitizer(options?.literalSecrets ?? []);
  let text = "";
  let totalChars = 0;
  let totalBytes = 0;
  let capped = false;
  let overflowWriteFailed = false;
  let overflowFilePath: string | undefined;
  let overflowSink: BashOverflowSink | undefined;
  let overflowFileCreated = false;
  let wasStopped = false;
  const bufferedRawChunks: Buffer[] = [];
  let bufferedRawBytes = 0;
  const rawBufferLimit = getPreOverflowRawByteLimit(maxChars);
  const overflowOperations = options?.overflowOperations ?? DEFAULT_OVERFLOW_OPERATIONS;
  const cleanupFailures: BashOutputStreamError[] = [];
  let overflowOperationError: BashOutputStreamError | undefined;
  let deferredPanic: Panic | undefined;

  const recordCleanupAttempt = async (operation: string, run: () => Promise<void>) => {
    const attempt = await settleBashOutputCleanup(operation, run);
    const continueAttempt = attempt.match<() => Panic | undefined>({
      ok: () => () => undefined,
      err: (error) => () => {
        if (isPanic(error)) return error;
        cleanupFailures.push(error);
        return undefined;
      },
    });
    return continueAttempt();
  };

  const failOverflow = async (params?: {
    primary?: BashOutputStreamError;
    cleanup?: BashOutputStreamError;
    panic?: Panic;
  }) => {
    if (params?.primary && !overflowOperationError) overflowOperationError = params.primary;
    if (params?.cleanup) cleanupFailures.push(params.cleanup);
    overflowWriteFailed = true;
    overflowFilePath = undefined;
    const sink = overflowSink;
    overflowSink = undefined;
    if (params?.panic && !deferredPanic) deferredPanic = params.panic;
    if (sink) {
      const abortPanic = await recordCleanupAttempt("aborting overflow output", () => sink.abort());
      if (!deferredPanic) deferredPanic = abortPanic;
    }
    if (overflowFileCreated && options?.overflowFilePath) {
      const removePanic = await recordCleanupAttempt("removing incomplete overflow output", () =>
        overflowOperations.remove(options.overflowFilePath!),
      );
      if (!deferredPanic) deferredPanic = removePanic;
    }
    overflowFileCreated = false;
    bufferedRawChunks.length = 0;
    bufferedRawBytes = 0;
  };

  const writeOverflowChunk = async (chunk: Uint8Array) => {
    if (chunk.byteLength === 0 || overflowWriteFailed || !options?.overflowFilePath) return;
    if (!overflowSink) {
      const opened = await captureBashOutputPromise({
        operation: "opening overflow output",
        run: () => overflowOperations.open(options.overflowFilePath!),
      });
      if (opened.isErr()) {
        const openError = opened.error;
        await failOverflow(isPanic(openError) ? { panic: openError } : { primary: openError });
        return;
      }
      overflowSink = opened.value;
      overflowFileCreated = true;
    }
    const written = await settleBashOutputCleanup("writing overflow output", () =>
      overflowSink!.write(chunk),
    );
    const continueWritten = written.match<() => Promise<void>>({
      ok: () => () => {
        overflowFilePath = options.overflowFilePath;
        return Promise.resolve();
      },
      err: (error) => () =>
        isPanic(error) ? failOverflow({ panic: error }) : failOverflow({ primary: error }),
    });
    await continueWritten();
  };

  const flushBufferedRaw = async () => {
    for (const chunk of bufferedRawChunks) await writeOverflowChunk(chunk);
    bufferedRawChunks.length = 0;
    bufferedRawBytes = 0;
  };

  const retainRawChunk = async (chunk: Uint8Array) => {
    if (overflowWriteFailed || !options?.overflowFilePath) return;
    if (overflowSink) {
      await writeOverflowChunk(chunk);
      return;
    }

    if (bufferedRawBytes + chunk.byteLength > rawBufferLimit) {
      await failOverflow();
      return;
    }

    bufferedRawChunks.push(Buffer.from(chunk));
    bufferedRawBytes += chunk.byteLength;
  };

  const consumeSanitizedText = async (chunk: string) => {
    if (chunk.length === 0) return;
    totalChars += chunk.length;
    totalBytes += Buffer.byteLength(chunk, "utf8");

    if (capped) return;

    const previousText = text;
    if (previousText.length + chunk.length <= maxChars) {
      text += chunk;
      return;
    }

    capped = true;
    const remaining = Math.max(0, maxChars - previousText.length);
    let sliceEnd = remaining;
    if (
      sliceEnd > 0 &&
      /[\uD800-\uDBFF]/u.test(chunk[sliceEnd - 1] ?? "") &&
      /[\uDC00-\uDFFF]/u.test(chunk[sliceEnd] ?? "")
    ) {
      sliceEnd -= 1;
    }
    text = previousText + chunk.slice(0, sliceEnd);
  };

  if (stream instanceof ReadableStream) {
    const acquired = captureBashOutputOperation({
      operation: "acquiring the stream reader",
      run: () => stream.getReader(),
    });
    if (acquired.isErr()) {
      if (isPanic(acquired.error)) preserveToolPanic(acquired.error);
      return Result.err(acquired.error);
    }
    const reader = acquired.value;
    const stopReading = () => {
      wasStopped = true;
      void captureBashOutputPromise({
        operation: "cancelling the stream reader",
        run: () => reader.cancel(),
      });
    };
    if (options?.stopSignal?.aborted) stopReading();
    options?.stopSignal?.addEventListener("abort", stopReading, { once: true });
    let primaryError: BashOutputStreamError | undefined;
    const consumeOutputBudget = (byteLength: number): BashOutputStreamError | Panic | undefined => {
      const budget = options?.outputBudget;
      if (!budget) return undefined;
      budget.consumedBytes += byteLength;
      if (budget.consumedBytes <= budget.maxBytes) return undefined;
      if (!budget.exceeded) {
        budget.exceeded = true;
        const exceeded = captureBashOutputOperation({
          operation: "reporting the exceeded output budget",
          run: budget.onExceeded,
        });
        if (exceeded.isErr()) return exceeded.error;
      }
      return new BashOutputStreamError({
        operation: "enforcing the cumulative output budget",
        cause: new RangeError("Bash cumulative output budget exceeded"),
        message: `Bash output exceeded the ${budget.maxBytes}-byte cumulative budget`,
      });
    };
    /** Returns "stop" when overflow handling deferred a panic. */
    const processChunk = async (
      value: Uint8Array,
    ): Promise<BashOutputStreamError | Panic | "stop" | undefined> => {
      const activity: ResultType<void, BashOutputStreamError | Panic> = options?.onActivity
        ? captureBashOutputOperation({
            operation: "reporting output activity",
            run: options.onActivity,
          })
        : Result.ok();
      if (activity.isErr()) return activity.error;
      const budgetFailure = consumeOutputBudget(value.byteLength);
      if (budgetFailure) return budgetFailure;
      const sanitized = captureBashOutputOperation({
        operation: "sanitizing output",
        run: () => sanitizer.write(value),
      });
      if (sanitized.isErr()) return sanitized.error;
      // The spill of one stream must not let later output of the other stream overtake this text.
      const shared = options?.handoff?.onText(sanitized.value);
      await retainRawChunk(value);
      await shared;
      if (deferredPanic) return "stop";
      await consumeSanitizedText(sanitized.value);
      if (capped && !overflowSink) await flushBufferedRaw();
      return undefined;
    };
    const handoffSignal = options?.handoff?.signal;
    let isWaitingForOutput = false;
    let dropped: Promise<void> | undefined;
    const dropKeptOutput = () => {
      capped = true;
      dropped ??= failOverflow();
    };
    // A quiet command must not keep its spilled output on disk until it prints again.
    const onHandoff = () => {
      if (isWaitingForOutput) dropKeptOutput();
    };
    handoffSignal?.addEventListener("abort", onHandoff, { once: true });
    while (true) {
      if (handoffSignal?.aborted) dropKeptOutput();
      isWaitingForOutput = true;
      const read = await captureBashOutputPromise({
        operation: "reading the output stream",
        run: () => reader.read(),
      });
      isWaitingForOutput = false;
      await dropped;
      if (read.isErr()) {
        if (isPanic(read.error)) deferredPanic = read.error;
        else primaryError = read.error;
        break;
      }
      const { done, value } = read.value;
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const failure = await processChunk(value);
      if (failure === undefined) continue;
      if (failure === "stop") break;
      if (isPanic(failure)) deferredPanic = failure;
      else primaryError = failure;
      break;
    }
    options?.stopSignal?.removeEventListener("abort", stopReading);
    handoffSignal?.removeEventListener("abort", onHandoff);
    if (!primaryError && !deferredPanic) {
      const ended = captureBashOutputOperation({
        operation: "finishing output sanitization",
        run: () => sanitizer.end(),
      });
      if (ended.isErr()) {
        if (isPanic(ended.error)) deferredPanic = ended.error;
        else primaryError = ended.error;
      } else {
        // The held text can be the start of a secret whose rest was still to come.
        if (!wasStopped) await options?.handoff?.onText(ended.value);
        await consumeSanitizedText(ended.value);
      }
      if (!primaryError && !deferredPanic && capped && !overflowSink) await flushBufferedRaw();
      if (!primaryError && !deferredPanic && overflowSink) {
        const closed = await settleBashOutputCleanup("closing overflow output", () =>
          overflowSink!.close(),
        );
        const continueClosed = closed.match<() => Promise<void>>({
          ok: () => () => Promise.resolve(),
          err: (error) => () =>
            isPanic(error) ? failOverflow({ panic: error }) : failOverflow({ cleanup: error }),
        });
        await continueClosed();
      }
      if (primaryError || deferredPanic) await failOverflow();
    } else {
      await failOverflow();
    }

    const released = captureBashOutputOperation({
      operation: "releasing the stream reader",
      run: () => reader.releaseLock(),
    });
    released.match({
      ok: () => undefined,
      err: (error) => {
        if (isPanic(error)) {
          if (!deferredPanic) deferredPanic = error;
        } else {
          cleanupFailures.push(error);
        }
      },
    });

    if (deferredPanic) preserveToolPanic(deferredPanic);

    const cleanupError =
      cleanupFailures.length > 0
        ? new BashOutputCleanupError({
            failures: cleanupFailures,
            message: "Bash output temporary spill cleanup failed",
          })
        : undefined;
    const operationError = primaryError ?? overflowOperationError;
    if (operationError && cleanupError) {
      return Result.err(combineBashOutputAndCleanup(operationError, cleanupError));
    }
    if (primaryError) return Result.err(primaryError);
    if (cleanupError) return Result.err(cleanupError);
  } else {
    const response = new Response(stream);
    if (!response.body) {
      return Result.ok({ text: "", totalChars: 0, totalBytes: 0, capped: false });
    }
    return await readSanitizedStreamTextCappedResult(response.body, maxChars, options);
  }

  return Result.ok({
    text,
    totalChars,
    totalBytes,
    capped,
    overflowFilePath,
    ...(wasStopped ? { wasStopped } : {}),
  });
}

export async function readSanitizedStreamTextCapped(
  stream: BashOutputSource,
  maxChars: number,
  options?: {
    overflowFilePath?: string;
    literalSecrets?: readonly string[];
    onActivity?: () => void;
    outputBudget?: StreamOutputBudget;
    overflowOperations?: BashOutputOverflowOperations;
    /** Ends the read early and returns the output captured so far. */
    stopSignal?: AbortSignal;
    handoff?: StreamHandoff;
  },
): Promise<SanitizedStreamTextResult> {
  return adaptToolResultToHost(
    await readSanitizedStreamTextCappedResult(stream, maxChars, options),
  );
}
