import { REDACTION_PLACEHOLDER } from "./bash-literal-redactor";

type PrefixToken = {
  readonly text: string;
  readonly isNumber: boolean;
  /** Zero unless the token starts with a line number. */
  readonly lineNumber: number;
};

/** The text before a header's name, such as `file:12:` or `> `. The lines around it repeat it. */
type HeaderPrefix = {
  readonly text: string;
  readonly tokens: readonly PrefixToken[];
};

/** A number before a line's text, and where the number ends. */
type LineNumber = { readonly value: number; readonly end: number };

/** The first part of a line, and how many bytes come between it and the part that is read now. */
type LineStart = { readonly text: string; readonly omittedBytes: number };

type NumberedLine = {
  readonly line: string;
  readonly omittedBytes: number;
  readonly lineIndex: number;
  readonly numbers: readonly LineNumber[];
};

/** A header whose value reaches the end of its line, so the next lines can continue it. */
type OpenHeader = {
  readonly prefix: HeaderPrefix;
  readonly isQuoted: boolean;
  readonly lacksCredential: boolean;
  readonly lineEnd: string;
  readonly lastNumbered: NumberedLine;
  /** `+` or `-` when only the other side of a diff can still continue this header. */
  readonly endedSide: string;
};

type HeaderStep = {
  readonly isWrapped: boolean;
  readonly header: OpenHeader | null;
  /** How many quotes come before the one that opens a wrapped value. */
  readonly quotesBefore?: number;
};

/** The value of a header, without the quotes around it. */
type HeaderValue = {
  readonly nameAt: number;
  readonly at: number;
  readonly end: number;
  /** Whether the value reaches the end of the line. */
  readonly isOpen: boolean;
  readonly isInsideQuotes: boolean;
};

/**
 * Line numbers and clock times change from line to line, so all `number` tokens count as equal.
 * An offset of `curl --trace-ascii`, such as `0119:`, is not part of the line number before it.
 */
const PREFIX_TOKEN =
  /(?<number>\s*(?:\d+[:T-]){0,6}\d\d:\d\d:\d\d(?:[.,]\d+)?Z?|\s*\d+(?:[:-](?!0\d{3}:)\d+)*[:)-]|^\s*\d+(?=\s))|\s+|\w[\w.]*|[^\w\s]/g;

/** In JSON, the name has quotes too, and backslashes before them when the JSON is inside a string. */
const HEADER_NAME = /(?:proxy-|x-)?authorization(\\*["'])?\s*:\s*/gi;
const OPENING_QUOTE = /(?:\[\s*)?(\\*)(["'])/y;
const WRAPPED_OPENING_QUOTE = /^\s*(?:[-[]\s*)?\\*["']/;
/** What ends a value without quotes. A quote belongs to the string that contains the header. */
const UNQUOTED_END = /["']/g;
/** What can follow a name in quotes and is not a credential. */
const JSON_VALUE = /\{|(?:null|true|false)\b/y;
const LONGEST_ESCAPE = 16;

/** Enough to recognize a full row of `curl --trace-ascii` or `base64`. */
const LINE_END_LENGTH = 80;

/** More than what tools print before each line. */
const LINE_START_LENGTH = 1024;
const NO_LINE_START: LineStart = { text: "", omittedBytes: 0 };
const LAST_BREAK = /[\r\n\u2028\u2029][^\r\n\u2028\u2029]*$/;

/**
 * Redacts authorization header values, including the lines that continue a value.
 *
 * Tools print text before each line, so a line's own indentation is unknown. Each line is compared
 * with the text before the header instead, and what follows the shared part shows its indentation.
 */
export function redactAuthorizationHeaders(text: string): string {
  return new AuthorizationHeaderRedactor().redact(text);
}

/** Redacts text that arrives in parts, so that a value can continue in the next part. */
export class AuthorizationHeaderRedactor {
  private headers: readonly OpenHeader[] = [];
  private signColumns = 1;
  private lineIndex = 0;
  /** Of a line that goes on in the next part. */
  private lineStart = NO_LINE_START;

  /** Whether the next line can continue a value. */
  get hasOpenHeader(): boolean {
    return this.headers.length > 0;
  }

  clone(): AuthorizationHeaderRedactor {
    return Object.assign(new AuthorizationHeaderRedactor(), this);
  }

  /** `text` starts at the start of a line, unless `isMidLine`. */
  redact(text: string, isMidLine = false): string {
    const lineStart = isMidLine ? this.lineStart : NO_LINE_START;
    this.lineStart = startOfLastLine(lineStart, text);
    const isOrdinary = this.signColumns === 1 && !text.includes("@@@");
    if (this.headers.length === 0 && isOrdinary && !/authorization/i.test(text)) return text;

    const linesAndBreaks = text.split(/(\r\n|[\r\n\u2028\u2029])/);
    // The text after the last break is no line until it has a character.
    const end = linesAndBreaks.at(-1) === "" ? linesAndBreaks.length - 1 : linesAndBreaks.length;
    for (let index = 0; index < end; index += 2) {
      const line = linesAndBreaks[index] ?? "";
      linesAndBreaks[index] =
        index === 0 && isMidLine ? this.redactRestOfLine(line, lineStart) : this.redactLine(line);
    }
    return linesAndBreaks.join("");
  }

  private redactRestOfLine(line: string, { text, omittedBytes }: LineStart): string {
    // Only a value that reached the end of its line can continue on the next one.
    if (line === "") return line;
    this.headers = [];
    const shown = comparableLine(text + line, this.signColumns);
    const rest = comparableLine(line, 1);
    this.open(rest, { text: shown.slice(0, shown.length - rest.length), omittedBytes });
    return redactHeaderValues(line);
  }

  private redactLine(line: string): string {
    this.lineIndex += 1;
    this.signColumns = diffSignColumns(line, this.signColumns);
    const shown = comparableLine(line, this.signColumns);
    // grep prints `--` between groups of lines that are not next to each other in the file.
    if (line === "--") this.headers = [];
    const steps = this.headers.map((header) => continueHeader(header, shown, this.lineIndex));
    const at = steps.findIndex((step) => step.isWrapped);
    const wrappedIn = this.headers[at];
    this.headers = steps.flatMap((step) => step.header ?? []);
    if (!wrappedIn) {
      this.open(shown);
      return redactHeaderValues(line);
    }

    const quoteAt = nthQuote(line, steps[at]?.quotesBefore);
    if (quoteAt >= 0) {
      const { valueAt, valueEnd, isOpen } = quotedValue(line, quoteAt);
      const isLacking = lacksCredential(line.slice(valueAt));
      if (isOpen) {
        const open = { ...wrappedIn, isQuoted: isLacking, lacksCredential: isLacking };
        this.headers = [...this.headers, open].slice(-2);
      }
      return (
        line.slice(0, valueAt) + REDACTION_PLACEHOLDER + redactHeaderValues(line.slice(valueEnd))
      );
    }

    const wrappedValue = /^[^'"]*/.exec(line)?.[0] ?? "";
    if (wrappedValue !== line) this.open(shown, NO_LINE_START, wrappedIn.prefix);
    return (
      wrappedValue.replace(/\S.*/, REDACTION_PLACEHOLDER) +
      redactHeaderValues(line.slice(wrappedValue.length))
    );
  }

  private open(rest: string, start = NO_LINE_START, wrappedPrefix?: HeaderPrefix): void {
    const value = headerValues(rest).at(-1);
    if (!value?.isOpen) return;

    // A diff can have one open header on each side.
    const line = start.text + rest;
    const prefix = wrappedPrefix ?? headerPrefix(line, start.text.length + value.nameAt);
    const { numbers } = findDivergence(prefix, line);
    const { lineIndex } = this;
    const numbered = { line, omittedBytes: start.omittedBytes, lineIndex, numbers };
    this.headers = [...this.headers, openHeader(rest, value, prefix, numbered)].slice(-2);
  }
}

function startOfLastLine(before: LineStart, text: string): LineStart {
  const breakEnd = text.search(LAST_BREAK) + 1;
  const start = breakEnd > 0 ? NO_LINE_START : before;
  const line = start.text + text.slice(breakEnd);
  const omitted = line.slice(LINE_START_LENGTH);
  const known = withKnownLength(omitted);
  const unknown = known === omitted ? "" : REDACTION_PLACEHOLDER;
  return {
    text: line.slice(0, LINE_START_LENGTH) + unknown,
    omittedBytes: start.omittedBytes + Buffer.byteLength(known),
  };
}

function redactHeaderValues(line: string): string {
  let output = "";
  let copiedFrom = 0;
  for (const { at, end } of headerValues(line)) {
    const value = line.slice(at, end).trim();
    if (value === "" || value === "[") continue;
    output += line.slice(copiedFrom, at) + REDACTION_PLACEHOLDER;
    copiedFrom = end;
  }
  return output + line.slice(copiedFrom);
}

function headerValues(line: string): readonly HeaderValue[] {
  const values: HeaderValue[] = [];
  HEADER_NAME.lastIndex = 0;
  for (let name = HEADER_NAME.exec(line); name; name = HEADER_NAME.exec(line)) {
    const value = headerValue(line, name.index, HEADER_NAME.lastIndex, name[1]);
    if (!value) continue;
    values.push(value);
    HEADER_NAME.lastIndex = Math.max(value.end, HEADER_NAME.lastIndex);
  }
  return values;
}

function headerValue(
  line: string,
  nameAt: number,
  afterName: number,
  nameQuote: string | undefined,
): HeaderValue | null {
  JSON_VALUE.lastIndex = afterName;
  if (nameQuote && JSON_VALUE.test(line)) return null;

  const enclosingQuote = nameQuote ? "" : quoteBefore(line, nameAt);
  OPENING_QUOTE.lastIndex = afterName;
  const opening = OPENING_QUOTE.exec(line);
  if (!opening || `${opening[1]}${opening[2]}` === enclosingQuote) {
    UNQUOTED_END.lastIndex = afterName;
    const end = UNQUOTED_END.exec(line)?.index;
    return {
      nameAt,
      at: afterName,
      end: end ?? line.length,
      isOpen: end === undefined,
      isInsideQuotes: enclosingQuote !== "",
    };
  }

  const { valueAt, valueEnd, isOpen } = quotedValue(line, OPENING_QUOTE.lastIndex - 1);
  const isInsideQuotes = isOpen && lacksCredential(line.slice(valueAt));
  return { nameAt, at: valueAt, end: valueEnd, isOpen, isInsideQuotes };
}

/** The quote right before `at`, with its backslashes. */
function quoteBefore(line: string, at: number): string {
  const quote = line.charAt(at - 1);
  return quote === '"' || quote === "'" ? "\\".repeat(escapeLength(line, at - 1)) + quote : "";
}

function escapeLength(line: string, quoteAt: number): number {
  let start = quoteAt;
  while (start > 0 && line.charAt(start - 1) === "\\") start -= 1;
  return quoteAt - start;
}

/** Quotes with more backslashes than the opening one belong to the value. */
function quotedValue(line: string, quoteAt: number) {
  const escapes = Math.min(escapeLength(line, quoteAt), LONGEST_ESCAPE);
  const closing = new RegExp(`(?<!\\\\)\\\\{0,${escapes}}${line.charAt(quoteAt)}`, "g");
  const valueAt = quoteAt + 1;
  closing.lastIndex = valueAt;
  const end = closing.exec(line)?.index;
  return { valueAt, valueEnd: end ?? line.length, isOpen: end === undefined };
}

function nthQuote(line: string, index: number | undefined): number {
  if (index === undefined) return -1;
  return [...line.matchAll(/["']/g)][index]?.index ?? -1;
}

/** The diff of a merge starts each hunk with `@@@` and gives each parent its own sign column. */
function diffSignColumns(line: string, current: number): number {
  const hunk = /^@@+(?= )/.exec(line);
  if (hunk) return hunk[0].length - 1;
  return /^(?:[ +-]*$|\\)/.test(line.slice(0, current)) ? current : 1;
}

/** The line without `cat -A` marks, and with one sign column if it belongs to the diff of a merge. */
function comparableLine(line: string, signColumns: number): string {
  // `cat -A` prints a tab as `^I` and ends each line with `$`, or `^M$` after a carriage return.
  if (line.endsWith("$")) return line.replace(/(?:\^M)?\$$/, "").replaceAll("^I", "\t");
  if (signColumns === 1 || line.startsWith("\\")) return line;
  return (/[+-]/.exec(line.slice(0, signColumns))?.[0] ?? " ") + line.slice(signColumns);
}

function openHeader(
  line: string,
  value: HeaderValue,
  prefix: HeaderPrefix,
  lastNumbered: NumberedLine,
): OpenHeader {
  return {
    prefix,
    isQuoted: value.isInsideQuotes,
    lacksCredential: lacksCredential(line.slice(value.at)),
    lineEnd: line.slice(-LINE_END_LENGTH),
    lastNumbered,
    endedSide: "",
  };
}

function headerPrefix(line: string, nameAt: number): HeaderPrefix {
  // `@@ -1 +1 @@` can be followed by an unchanged line of the file, which has a space for its sign.
  const text = line.slice(0, nameAt).replace(/(?<!@)(@@+) [-+,\d ]+ \1 ?/, " ");
  return { text, tokens: [...prefixTokens(text)] };
}

/**
 * True for nothing, a scheme such as `Bearer`, a YAML block marker, or the start of a list. In code, `string` and `str`
 * are type annotations, so no credential follows them.
 */
function lacksCredential(value: string): boolean {
  return /^(?!str(?:ing)?$)(?:[\w-]{0,20}|[|>][+-]?|\[)\s*\\?$/i.test(value.trim());
}

/** `curl --trace-ascii` cuts lines after 64 characters and `base64` after 76, without indentation. */
function continuesFullRow(lineEnd: string, line: string, text: string): boolean {
  const offset = /(?<!\w)([\da-f]{4,8}): .{64}$/.exec(lineEnd)?.[1];
  if (offset) {
    const nextOffset = (Number.parseInt(offset, 16) + 64).toString(16).padStart(4, "0");
    return new RegExp(`(?<!\\w)${nextOffset}: `).test(line);
  }
  return /(?<![\w/])[\w+/]{76}$/.test(lineEnd) && /^[\w+/]{1,76}={0,2}$/.test(text);
}

function continueHeader(open: OpenHeader, line: string, lineIndex: number): HeaderStep {
  const { expected, actual, atBoundary, afterIndent, numbers } = findDivergence(open.prefix, line);
  const continuesRow = continuesFullRow(open.lineEnd, line, actual);
  const numbered = { line, omittedBytes: 0, lineIndex, numbers };
  // The missing lines can hold the end of the value, unless it has not started yet.
  const endsAtGap = !continuesRow && (!open.lacksCredential || hasFieldMarker(actual));
  if (endsAtGap && skipsLines(open.lastNumbered, numbered)) {
    return { isWrapped: false, header: null };
  }

  const header = numbers.length > 0 ? { ...open, lastNumbered: numbered } : open;

  // Git prints `\ No newline at end of file` between the two sides of a diff.
  if (actual.startsWith("\\ ")) return { isWrapped: false, header };

  const side = /^[+-]/.exec(actual)?.[0] ?? "";
  const isOtherSide = /^[+-]/.test(expected) && !expected.startsWith(side);
  if (side && (isOtherSide || side === header.endedSide)) return { isWrapped: false, header };

  // A changed line after an unchanged header ends it on one side of the diff only.
  const isUnchanged = /^\s/.test(expected) && !header.endedSide;
  const ended = side && isUnchanged ? { ...header, endedSide: side } : null;

  // A diff sign takes the place of a space.
  const hasSignColumn = /^[\s+!-]/.test(expected);
  const text = hasSignColumn ? actual.replace(/^[+!-]/, " ") : actual;
  const isDeeper =
    (hasSignColumn || !expected || (atBoundary && !/^[<>|*]/.test(expected))) &&
    isIndentedDeeper(text, expected);
  if (!text.trim()) {
    return { isWrapped: false, header: isDeeper || header.lacksCredential ? header : ended };
  }

  const isInsideQuotes =
    header.isQuoted &&
    (header.lacksCredential || header.lineEnd.endsWith("\\") || afterIndent || /^\s/.test(text));
  // After another prefix the indentation is unknown.
  const hasOtherPrefix = !hasSignColumn && expected !== "" && !/^[<>|*@+-]/.test(actual);
  const isUnclear = header.lacksCredential && hasOtherPrefix;
  const mayBeWrapped = isUnclear && mayHoldCredential(text);
  const isWrapped = isDeeper || isInsideQuotes || mayBeWrapped || continuesRow;
  if (!isWrapped) {
    const isBlankAfterPrefix = isUnclear && /\s$/.test(text);
    return { isWrapped, header: isBlankAfterPrefix ? header : ended };
  }
  if (header.lacksCredential && !header.isQuoted && WRAPPED_OPENING_QUOTE.test(text)) {
    const before = line.slice(0, line.length - actual.length);
    return { isWrapped, header: ended, quotesBefore: before.match(/["']/g)?.length ?? 0 };
  }
  if (/['"]/.test(text)) return { isWrapped, header: ended };

  const stillLacks = mayBeWrapped || (header.lacksCredential && lacksCredential(text));
  const lineEnd = line.slice(-LINE_END_LENGTH);
  return { isWrapped, header: { ...header, lacksCredential: stillLacks, lineEnd } };
}

function skipsLines(previous: NumberedLine, next: NumberedLine): boolean {
  let gap = 0;
  let textAt = 0;
  for (const [index, number] of next.numbers.entries()) {
    const before = previous.numbers[index];
    if (!before || number.value - before.value <= gap) continue;
    gap = number.value - before.value;
    textAt = before.end;
  }
  if (gap <= next.lineIndex - previous.lineIndex) return false;

  // `grep -b` prints byte offsets, which grow by the length of the line and its break. With `-T`,
  // the tab before the text is not part of the line.
  const text = previous.line.slice(textAt);
  const known = withKnownLength(text);
  const length = Buffer.byteLength(known) + previous.omittedBytes;
  const shortestGap = text.startsWith("\t") ? length : length + "\n".length;
  return gap < shortestGap || (known === text && gap > length + "\r\n".length);
}

/**
 * The text without masked secrets, whose original length is unknown, and without U+FFFD, which replaces bytes that are
 * not valid UTF-8.
 */
function withKnownLength(text: string): string {
  return text.replaceAll(REDACTION_PLACEHOLDER, "").replaceAll("\uFFFD", "");
}

function isIndentedDeeper(text: string, headerText: string): boolean {
  const indent = /^\s*/.exec(text)?.[0] ?? "";
  // The dash of a list item indents the header's name too.
  return headerText.slice(0, indent.length).replace(/[+!-]/g, " ") !== indent;
}

/** A line of unknown indentation has a gap where the indentation can be, and is not a field. */
function mayHoldCredential(text: string): boolean {
  return /\s\s|\t/.test(text) && !hasFieldMarker(text);
}

function hasFieldMarker(text: string): boolean {
  return /\w:(?:\s|$)/.test(text);
}

/** Finds where a line stops repeating the text before the header. */
function findDivergence(prefix: HeaderPrefix, line: string) {
  const lineTokens = prefixTokens(line);
  const numbers: LineNumber[] = [];
  let expectedAt = 0;
  let actualAt = 0;
  let atBoundary = true;
  let afterIndent = false;
  for (const expected of prefix.tokens) {
    const actual = lineTokens.next().value;
    if (!actual || !isSameToken(expected, actual)) break;
    expectedAt += expected.text.length;
    actualAt += actual.text.length;
    if (actual.isNumber) numbers.push({ value: actual.lineNumber, end: actualAt });
    afterIndent = atBoundary && !actual.isNumber && /^\s/.test(actual.text);
    atBoundary = actual.isNumber || /\W$/.test(actual.text);
  }
  return {
    expected: prefix.text.slice(expectedAt),
    actual: line.slice(actualAt),
    atBoundary,
    afterIndent,
    numbers,
  };
}

function* prefixTokens(text: string): Generator<PrefixToken, undefined> {
  for (const match of text.matchAll(PREFIX_TOKEN)) {
    const isNumber = match.groups?.number !== undefined;
    const isClockTime = /\d:\d\d:\d/.test(match[0]);
    const lineNumber = isNumber && !isClockTime ? Number.parseInt(match[0], 10) : 0;
    yield { text: match[0], isNumber, lineNumber };
  }
}

function isSameToken(left: PrefixToken, right: PrefixToken): boolean {
  if (left.isNumber && right.isNumber) return true;
  // grep separates a matching line with `:` and a line around it with `-`.
  return left.text === right.text || (/^[:-]$/.test(left.text) && /^[:-]$/.test(right.text));
}
