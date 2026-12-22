/** The text before a header's name, such as `file:12:` or `> `. The lines around it repeat it. */
type HeaderPrefix = {
  readonly text: string;
  readonly tokens: readonly RegExpExecArray[];
  readonly lineIndex: number;
};

/** A header whose value reaches the end of its line, so the next lines can continue it. */
type OpenHeader = {
  readonly prefix: HeaderPrefix;
  readonly isQuoted: boolean;
  readonly lacksCredential: boolean;
  /** The last characters of the latest line of the value. */
  readonly lineEnd: string;
  /** `+` or `-` when only the other side of a diff can still continue this header. */
  readonly endedSide: string;
};

type HeaderStep = { readonly isWrapped: boolean; readonly header: OpenHeader | null };

/**
 * Line numbers and clock times change from line to line, so all `number` tokens count as equal.
 * An offset of `curl --trace-ascii`, such as `0119:`, is not part of the line number before it.
 */
const PREFIX_TOKEN =
  /(?<number>\s*(?:\d+[:T-]){0,6}\d\d:\d\d:\d\d(?:[.,]\d+)?Z?|\s*\d+(?:[:-](?!0\d{3}:)\d+)*[:)-]|^\s*\d+(?=\s))|\s+|\w[\w.]*|[^\w\s]/g;

/** Enough to recognize a full row of `curl --trace-ascii` or `base64`. */
const LINE_END_LENGTH = 80;

/**
 * Redacts authorization header values, including the lines that continue a value.
 *
 * Tools print text before each line, so a line's own indentation is unknown. Each line is compared
 * with the text before the header instead, and what follows the shared part shows its indentation.
 */
export function redactAuthorizationHeaders(text: string): string {
  if (!/authorization/i.test(text)) return text;

  const linesAndBreaks = text.split(/(\r\n|[\r\n\u2028\u2029])/);
  let headers: readonly OpenHeader[] = [];
  let signColumns = 1;
  for (let index = 0; index < linesAndBreaks.length; index += 2) {
    const line = linesAndBreaks[index] ?? "";
    signColumns = diffSignColumns(line, signColumns);
    const shown = comparableLine(line, signColumns);
    // grep prints `--` between groups of lines that are not next to each other in the file.
    if (line === "--") headers = [];
    const steps = headers.map((header) => continueHeader(header, shown, index / 2));
    const wrappedIn = headers.find((_, at) => steps[at]?.isWrapped);
    const wrappedValue = wrappedIn ? (/^[^'"]*/.exec(line)?.[0] ?? "") : "";
    linesAndBreaks[index] =
      wrappedValue.replace(/\S.*/, "<redacted>") +
      line.slice(wrappedValue.length).replace(/(authorization\s*:\s*)[^'"]+/gi, "$1<redacted>");

    const open = steps.flatMap((step) => step.header ?? []);
    const isAllWrapped = wrappedIn !== undefined && wrappedValue === line;
    const opened = isAllWrapped ? null : openHeader(shown, index / 2, wrappedIn?.prefix);
    // A diff can have one open header on each side.
    headers = opened ? [...open, opened].slice(-2) : open;
  }
  return linesAndBreaks.join("");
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
  lineIndex: number,
  wrappedPrefix: HeaderPrefix | undefined,
): OpenHeader | null {
  const unquotedAt = Math.max(line.lastIndexOf("'"), line.lastIndexOf('"')) + 1;
  const name = /(?:proxy-|x-)?authorization\s*:/i.exec(line.slice(unquotedAt));
  if (!name) return null;
  const nameAt = unquotedAt + name.index;
  return {
    prefix: wrappedPrefix ?? headerPrefix(line.slice(0, nameAt), lineIndex),
    isQuoted: unquotedAt > 0 && name.index === 0,
    lacksCredential: lacksCredential(line.slice(nameAt + name[0].length)),
    lineEnd: line.slice(-LINE_END_LENGTH),
    endedSide: "",
  };
}

function headerPrefix(before: string, lineIndex: number): HeaderPrefix {
  // `@@ -1 +1 @@` can be followed by an unchanged line of the file, which has a space for its sign.
  const text = before.replace(/(@@+) [-+,\d ]+ \1 ?/, " ");
  return { text, tokens: [...text.matchAll(PREFIX_TOKEN)], lineIndex };
}

/** True for nothing, a scheme such as `Bearer`, or a YAML block marker. */
function lacksCredential(value: string): boolean {
  return /^(?:[\w-]{0,20}|[|>][+-]?)\s*\\?$/.test(value.trim());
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

function continueHeader(header: OpenHeader, line: string, lineIndex: number): HeaderStep {
  const { expected, actual, atBoundary, afterIndent, numberGap } = findDivergence(
    header.prefix,
    line,
  );
  const continuesRow = continuesFullRow(header.lineEnd, line, actual);
  const skipsLines = numberGap > lineIndex - header.prefix.lineIndex;
  if (skipsLines && !continuesRow) return { isWrapped: false, header: null };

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
  if (/['"]/.test(text)) return { isWrapped, header: ended };

  const stillLacks = mayBeWrapped || (header.lacksCredential && lacksCredential(text));
  const lineEnd = line.slice(-LINE_END_LENGTH);
  return { isWrapped, header: { ...header, lacksCredential: stillLacks, lineEnd } };
}

function isIndentedDeeper(text: string, headerText: string): boolean {
  const indent = /^\s*/.exec(text)?.[0] ?? "";
  // The dash of a list item indents the header's name too.
  return headerText.slice(0, indent.length).replace(/[+!-]/g, " ") !== indent;
}

/** A line of unknown indentation has a gap where the indentation can be, and is not a field. */
function mayHoldCredential(text: string): boolean {
  return /\s\s|\t/.test(text) && !/\w:(?:\s|$)/.test(text);
}

/** Finds where a line stops repeating the text before the header. */
function findDivergence(prefix: HeaderPrefix, line: string) {
  const lineTokens = line.matchAll(PREFIX_TOKEN);
  let expectedAt = 0;
  let actualAt = 0;
  let atBoundary = true;
  let afterIndent = false;
  let numberGap = 0;
  for (const expected of prefix.tokens) {
    const actual = lineTokens.next().value;
    if (!actual || !isSameToken(expected, actual)) break;
    expectedAt += expected[0].length;
    actualAt += actual[0].length;
    numberGap = Math.max(numberGap, lineNumber(actual) - lineNumber(expected));
    const isNumber = actual.groups?.number !== undefined;
    afterIndent = atBoundary && !isNumber && /^\s/.test(actual[0]);
    atBoundary = isNumber || /\W$/.test(actual[0]);
  }
  return {
    expected: prefix.text.slice(expectedAt),
    actual: line.slice(actualAt),
    atBoundary,
    afterIndent,
    numberGap,
  };
}

function lineNumber(token: RegExpExecArray): number {
  if (!token.groups?.number || /\d:\d\d:\d/.test(token[0])) return 0;
  return Number.parseInt(token[0], 10);
}

function isSameToken(left: RegExpExecArray, right: RegExpExecArray): boolean {
  if (left.groups?.number && right.groups?.number) return true;
  // grep separates a matching line with `:` and a line around it with `-`.
  return left[0] === right[0] || (/^[:-]$/.test(left[0]) && /^[:-]$/.test(right[0]));
}
