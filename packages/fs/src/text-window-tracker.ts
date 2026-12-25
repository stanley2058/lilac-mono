import { HASHLINE_MAX_LINE_CHARS } from "./hashline";
import type { TextScan, TextScanRequest } from "./text-scan";

const BUFFERED_LINE_ARRAY_MAX_UTF16 = 64 * 1024;

/** Counts lines and characters of decoded text and keeps the requested window. */
export function createTextWindowTracker(request: TextScanRequest) {
  const { start } = request;
  const requestedStartLine = start.type === "line" ? start.line : 1;
  const requestedStartColumn = start.type === "line" ? start.column : 0;
  const requestedStartOffset = start.type === "offset" ? start.offset : undefined;
  const storedLineLimit = request.maxCharacters + 2;
  const storedCharacterLimit = request.maxCharacters + 1;
  const windowLines: string[] = [];
  let lineNumber = 1;
  let selectedLineCount = 0;
  let storedCharacters = 0;
  let currentLine = "";
  let currentLineCharacters = 0;
  let currentLineUtf16Length = 0;
  let firstSelectedLineCharacters = 0;
  let sourceOffset = 0;
  let offsetStartLine: number | undefined;
  let offsetStartColumn: number | undefined;
  let normalizedStartOffset: number | undefined;
  let selectedNextLineOffset: number | undefined;
  let hashlineOverflow: { line: number; length: number } | undefined;

  const resolveOffsetStart = () => {
    if (
      requestedStartOffset === undefined ||
      offsetStartLine !== undefined ||
      sourceOffset < requestedStartOffset
    ) {
      return;
    }
    offsetStartLine = lineNumber;
    offsetStartColumn = currentLineCharacters;
    normalizedStartOffset = sourceOffset;
  };

  const isCurrentLineSelected = () => {
    if (start.type === "line") {
      return lineNumber >= requestedStartLine && lineNumber < requestedStartLine + request.maxLines;
    }
    return (
      offsetStartLine !== undefined &&
      lineNumber >= offsetStartLine &&
      lineNumber < offsetStartLine + request.maxLines
    );
  };

  const finishLine = (hasNewline: boolean) => {
    resolveOffsetStart();
    if (isCurrentLineSelected()) {
      if (selectedLineCount === 0) firstSelectedLineCharacters = currentLineCharacters;
      if (!hashlineOverflow && currentLineUtf16Length > HASHLINE_MAX_LINE_CHARS) {
        hashlineOverflow = { line: lineNumber, length: currentLineUtf16Length };
      }
      if (windowLines.length < storedLineLimit) windowLines.push(currentLine);
      selectedLineCount++;
      if (hasNewline) selectedNextLineOffset = sourceOffset + 1;
    }
    currentLine = "";
    currentLineCharacters = 0;
    currentLineUtf16Length = 0;
  };

  let pendingCR = false;
  const consumeText = (input: string, final = false) => {
    const combined = (pendingCR ? "\r" : "") + input;
    pendingCR = !final && combined.endsWith("\r");
    const text = (pendingCR ? combined.slice(0, -1) : combined).replace(/\r\n/g, "\n");
    for (const character of text) {
      if (character === "\n") {
        finishLine(true);
        sourceOffset++;
        lineNumber++;
        continue;
      }

      resolveOffsetStart();
      currentLineCharacters++;
      currentLineUtf16Length += character.length;
      if (
        isCurrentLineSelected() &&
        (start.type === "offset" ||
          lineNumber !== requestedStartLine ||
          currentLineCharacters > requestedStartColumn) &&
        storedCharacters < storedCharacterLimit
      ) {
        currentLine += character;
        storedCharacters++;
      }
      sourceOffset++;
    }
  };

  const consumeBufferedLine = (bytes: Buffer, hasNewline = false) => {
    if (!isCurrentLineSelected()) return;

    const decoded = bytes.toString("utf8");
    const text = hasNewline ? decoded.replace(/\r$/, "") : decoded;
    currentLineUtf16Length = text.length;
    const remainingCharacters = Math.max(0, storedCharacterLimit - storedCharacters);
    const contentStart = lineNumber === requestedStartLine ? requestedStartColumn : 0;
    if (text.length <= BUFFERED_LINE_ARRAY_MAX_UTF16) {
      const characters = Array.from(text);
      currentLineCharacters = characters.length;
      const stored = characters.slice(contentStart, contentStart + remainingCharacters);
      currentLine = stored.join("");
      storedCharacters += stored.length;
      return;
    }

    const stored: string[] = [];
    for (const character of text) {
      if (currentLineCharacters >= contentStart && stored.length < remainingCharacters) {
        stored.push(character);
      }
      currentLineCharacters++;
    }
    currentLine = stored.join("");
    storedCharacters += stored.length;
  };

  /** Ends a line whose text was read as bytes, so its characters are not in the source offset. */
  const endLine = () => {
    finishLine(true);
    lineNumber++;
  };

  const finish = (input: string): Omit<TextScan, "fileHash"> => {
    consumeText(input, true);
    if (requestedStartOffset !== undefined && offsetStartLine === undefined) {
      offsetStartLine = lineNumber;
      offsetStartColumn = currentLineCharacters;
      normalizedStartOffset = sourceOffset;
    }
    finishLine(false);
    return {
      windowLines,
      totalLines: lineNumber,
      selectedLineCount,
      firstSelectedLineCharacters,
      offsetStartLine,
      offsetStartColumn,
      normalizedStartOffset,
      selectedNextLineOffset,
      sourceOffset,
      hashlineOverflow,
    };
  };

  return { isCurrentLineSelected, consumeText, consumeBufferedLine, endLine, finish };
}
