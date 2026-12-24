import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import type { Root, RootContent } from "mdast";

export type UnsafeZoneReason = "marker" | "link" | "image" | "html" | "fence-line";

export interface UnsafeZone {
  start: number;
  end: number;
  reason: UnsafeZoneReason;
}

export interface CodeFenceRange {
  start: number;
  openerEnd: number;
  closeStart: number | null;
  end: number | null;
  marker: "`" | "~";
  markerLength: number;
  lang: string;
}

export interface BlockquoteRange {
  lineStart: number;
  contentStart: number;
  lineEnd: number;
  prefix: string;
}

export type MarkdownDelimiter = "**" | "*" | "__" | "_" | "~~";

export interface MarkdownState {
  fence: null | {
    markerLength: number;
    lang: string;
  };
  blockquote: null | {
    prefix: string;
  };
  inlineCode: null | {
    marker: string;
  };
  formatting: readonly MarkdownDelimiter[];
}

export interface MarkdownIndex {
  unsafeZones: readonly UnsafeZone[];
  codeFences: readonly CodeFenceRange[];
  blockquotes: readonly BlockquoteRange[];
  formattingRanges: readonly MarkdownFormattingRange[];
  inlineCodeRanges: readonly MarkdownInlineCodeRange[];
  getStateAt(offset: number): MarkdownState;
  isSafeOffset(offset: number): boolean;
}

export interface MarkdownFormattingRange {
  start: number;
  openerEnd: number;
  closeStart: number;
  end: number;
  marker: MarkdownDelimiter;
}

export interface MarkdownInlineCodeRange {
  start: number;
  openerEnd: number;
  closeStart: number;
  end: number;
  marker: string;
}

function lineEndIndex(text: string, start: number): number {
  const newline = text.indexOf("\n", start);
  return newline === -1 ? text.length : newline + 1;
}

function parseFenceOpener(
  line: string,
): { marker: "`" | "~"; markerLength: number; lang: string } | null {
  const withoutNewline = line.replace(/\n$/u, "");
  const match = /^(?: {0,3})((`{3,})|(~{3,}))(.*)$/u.exec(withoutNewline);
  if (!match) return null;

  const markerRun = match[1] ?? "```";
  const marker = markerRun[0] === "~" ? "~" : "`";
  const info = match[4] ?? "";
  if (marker === "`" && info.includes("`")) return null;

  return {
    marker,
    markerLength: markerRun.length,
    lang: info.trim(),
  };
}

function parseFenceCloser(line: string, marker: "`" | "~", markerLength: number): boolean {
  const withoutNewline = line.replace(/\n$/u, "");
  const match = /^(?: {0,3})((`{3,})|(~{3,}))\s*$/u.exec(withoutNewline);
  if ((match?.[1]?.[0] ?? "") !== marker) return false;
  return (match?.[1]?.length ?? 0) >= markerLength;
}

function isMarkdownFenceLanguage(lang: string): boolean {
  const normalized = lang.toLowerCase();
  return normalized === "md" || normalized === "markdown";
}

function addZone(zones: UnsafeZone[], start: number, end: number, reason: UnsafeZoneReason): void {
  if (end <= start) return;
  zones.push({ start, end, reason });
}

function inlineCodeMarkerLength(raw: string, start: number): number {
  let end = start;
  while (raw[end] === "`") end++;
  return Math.max(1, end - start);
}

function addFormattingRange(
  ranges: MarkdownFormattingRange[],
  start: number,
  end: number,
  marker: MarkdownDelimiter,
): void {
  const openerEnd = start + marker.length;
  const closeStart = end - marker.length;
  if (closeStart < openerEnd) return;
  ranges.push({ start, openerEnd, closeStart, end, marker });
}

function addInlineCodeRange(
  ranges: MarkdownInlineCodeRange[],
  start: number,
  end: number,
  marker: string,
): void {
  const openerEnd = start + marker.length;
  const closeStart = end - marker.length;
  if (closeStart < openerEnd) return;
  ranges.push({ start, openerEnd, closeStart, end, marker });
}

function collectAstUnsafeZones(
  raw: string,
  zones: UnsafeZone[],
  formattingRanges: MarkdownFormattingRange[],
  inlineCodeRanges: MarkdownInlineCodeRange[],
  node: Root | RootContent,
): void {
  const type = node.type;
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;

  if (typeof start === "number" && typeof end === "number" && end > start) {
    switch (type) {
      case "strong": {
        const marker = raw.startsWith("__", start) ? "__" : "**";
        addZone(zones, start, Math.min(end, start + marker.length), "marker");
        addZone(zones, Math.max(start, end - marker.length), end, "marker");
        addFormattingRange(formattingRanges, start, end, marker);
        break;
      }
      case "emphasis": {
        const marker = raw.startsWith("_", start) ? "_" : "*";
        addZone(zones, start, Math.min(end, start + marker.length), "marker");
        addZone(zones, Math.max(start, end - marker.length), end, "marker");
        addFormattingRange(formattingRanges, start, end, marker);
        break;
      }
      case "delete":
        addZone(zones, start, Math.min(end, start + 2), "marker");
        addZone(zones, Math.max(start, end - 2), end, "marker");
        addFormattingRange(formattingRanges, start, end, "~~");
        break;
      case "inlineCode": {
        const len = inlineCodeMarkerLength(raw, start);
        const marker = "`".repeat(len);
        addZone(zones, start, Math.min(end, start + len), "marker");
        addZone(zones, Math.max(start, end - len), end, "marker");
        addInlineCodeRange(inlineCodeRanges, start, end, marker);
        break;
      }
      case "link":
        addZone(zones, start, end, "link");
        break;
      case "image":
        addZone(zones, start, end, "image");
        break;
      case "html":
        addZone(zones, start, end, "html");
        break;
    }
  }

  if ("children" in node) {
    for (const child of node.children) {
      collectAstUnsafeZones(raw, zones, formattingRanges, inlineCodeRanges, child);
    }
  }
}

function findFenceClose(
  raw: string,
  start: number,
  opener: NonNullable<ReturnType<typeof parseFenceOpener>>,
): { readonly start: number; readonly end: number } | null {
  const markdownFence = isMarkdownFenceLanguage(opener.lang);
  let nestedFence: { marker: "`" | "~"; markerLength: number } | null = null;
  for (let scan = start; scan < raw.length; scan = lineEndIndex(raw, scan)) {
    const end = lineEndIndex(raw, scan);
    const line = raw.slice(scan, end);
    if (markdownFence && nestedFence !== null) {
      if (
        opener.markerLength > nestedFence.markerLength &&
        parseFenceCloser(line, opener.marker, opener.markerLength)
      ) {
        return { start: scan, end };
      }
      if (parseFenceCloser(line, nestedFence.marker, nestedFence.markerLength)) nestedFence = null;
      continue;
    }
    const nestedOpener = markdownFence ? parseFenceOpener(line) : null;
    if (
      nestedOpener &&
      nestedOpener.markerLength < opener.markerLength &&
      line.trim() !== opener.marker.repeat(opener.markerLength)
    ) {
      nestedFence = { marker: nestedOpener.marker, markerLength: nestedOpener.markerLength };
      continue;
    }
    if (parseFenceCloser(line, opener.marker, opener.markerLength)) return { start: scan, end };
  }
  return null;
}

function scanCodeFences(raw: string, zones: UnsafeZone[]): CodeFenceRange[] {
  const fences: CodeFenceRange[] = [];
  let pos = 0;

  while (pos < raw.length) {
    const openerEnd = lineEndIndex(raw, pos);
    const openerLine = raw.slice(pos, openerEnd);
    const opener = parseFenceOpener(openerLine);

    if (!opener) {
      pos = openerEnd;
      continue;
    }

    const close = findFenceClose(raw, openerEnd, opener);
    const closeStart = close?.start ?? null;
    const closeEnd = close?.end ?? null;

    addZone(zones, pos, openerEnd, "fence-line");
    if (closeStart !== null && closeEnd !== null) {
      addZone(zones, closeStart, closeEnd, "fence-line");
    }

    fences.push({
      start: pos,
      openerEnd,
      closeStart,
      end: closeEnd,
      marker: opener.marker,
      markerLength: opener.markerLength,
      lang: opener.lang,
    });

    pos = closeEnd ?? raw.length;
  }

  return fences;
}

function getActiveFence(
  offset: number,
  codeFences: readonly CodeFenceRange[],
): CodeFenceRange | null {
  for (const fence of codeFences) {
    if (offset >= fence.openerEnd && (fence.closeStart === null || offset < fence.closeStart)) {
      return fence;
    }
  }
  return null;
}

function getActiveBlockquote(
  offset: number,
  blockquotes: readonly BlockquoteRange[],
): BlockquoteRange | null {
  return (
    blockquotes.find(
      (blockquote) => offset >= blockquote.contentStart && offset < blockquote.lineEnd,
    ) ?? null
  );
}

function scanBlockquotes(
  raw: string,
  codeFences: readonly CodeFenceRange[],
  zones: UnsafeZone[],
): BlockquoteRange[] {
  const blockquotes: BlockquoteRange[] = [];
  let pos = 0;

  while (pos < raw.length) {
    const end = lineEndIndex(raw, pos);
    const activeFence = getActiveFence(pos, codeFences);

    if (activeFence === null) {
      const line = raw.slice(pos, end);
      const match = /^( {0,3}(?:>>>|>)[ \t])/u.exec(line);
      if (match?.[1]) {
        const isMultiline = match[1].trimStart().startsWith(">>>");
        const contentStart = pos + match[1].length;
        let lineEnd = end;
        if (isMultiline) {
          lineEnd = raw.length;
        } else if (line.endsWith("\n")) {
          lineEnd = end - 1;
        }
        addZone(zones, pos, contentStart, "marker");
        blockquotes.push({
          lineStart: pos,
          contentStart,
          lineEnd,
          prefix: match[1],
        });
        if (isMultiline) break;
      }
    }

    pos = end;
  }

  return blockquotes;
}

interface FormattingMarker {
  start: number;
  end: number;
  rangeIndex: number;
}

function listFormattingMarkers(
  formattingRanges: readonly MarkdownFormattingRange[],
): FormattingMarker[] {
  return formattingRanges
    .flatMap((range, rangeIndex) => [
      { start: range.start, end: range.openerEnd, rangeIndex },
      { start: range.closeStart, end: range.end, rangeIndex },
    ])
    .sort((a, b) => a.start - b.start);
}

function delimiterAt(raw: string, pos: number): MarkdownDelimiter | null {
  if (raw.startsWith("**", pos)) return "**";
  if (raw.startsWith("__", pos)) return "__";
  if (raw.startsWith("~~", pos)) return "~~";
  const ch = raw[pos];
  if (ch === "*") return "*";
  if (ch === "_") return "_";
  return null;
}

function isEscaped(raw: string, pos: number): boolean {
  let count = 0;
  for (let i = pos - 1; i >= 0 && raw[i] === "\\"; i--) {
    count++;
  }
  return count % 2 === 1;
}

function canOpenDelimiter(raw: string, pos: number, delimiter: MarkdownDelimiter): boolean {
  if (isEscaped(raw, pos)) return false;

  const before = raw[pos - 1] ?? "";
  const after = raw[pos + delimiter.length] ?? "";
  if (!after || /\s/u.test(after)) return false;
  if (/\w/u.test(before)) return false;

  if ((delimiter === "_" || delimiter === "__") && /\w/u.test(before) && /\w/u.test(after)) {
    return false;
  }

  return true;
}

function toggleDelimiter(stack: MarkdownDelimiter[], delimiter: MarkdownDelimiter): void {
  const index = stack.lastIndexOf(delimiter);
  if (index === -1) {
    stack.push(delimiter);
    return;
  }
  stack.splice(index, 1);
}

interface InlineState {
  /** The state holds for offsets after this one, up to the `after` of the next state. */
  after: number;
  formatting: readonly MarkdownDelimiter[];
  inlineMarker: string | null;
}

/** Lists each change of the open markers in one pass. All ranges must be sorted by their start. */
function scanInlineStates(
  raw: string,
  codeFences: readonly CodeFenceRange[],
  formattingRanges: readonly MarkdownFormattingRange[],
  inlineCodeRanges: readonly MarkdownInlineCodeRange[],
): InlineState[] {
  const states: InlineState[] = [{ after: -1, formatting: [], inlineMarker: null }];
  const markers = listFormattingMarkers(formattingRanges);
  const openFormatting: MarkdownDelimiter[] = [];
  let openInlineMarker: string | null = null;
  let nearbyMarkers: FormattingMarker[] = [];
  let nextMarker = 0;
  let nextInlineRange = 0;
  let nextFence = 0;
  let pos = 0;

  while (pos < raw.length) {
    for (; nextMarker < markers.length; nextMarker++) {
      const next = markers[nextMarker];
      if (!next || next.start > pos) break;
      nearbyMarkers.push(next);
    }
    nearbyMarkers = nearbyMarkers.filter((marker) => marker.end > pos);
    // Markers can overlap: each side of `~*a*~` has one tilde, but its marker is two characters wide.
    const marker = nearbyMarkers.sort((a, b) => a.rangeIndex - b.rangeIndex)[0];
    if (marker) {
      pos = marker.end;
      continue;
    }

    while ((inlineCodeRanges[nextInlineRange]?.start ?? raw.length) < pos) nextInlineRange += 1;
    const inlineRange = inlineCodeRanges[nextInlineRange];
    if (inlineRange?.start === pos) {
      pos = inlineRange.end;
      continue;
    }

    while ((codeFences[nextFence]?.end ?? raw.length) <= pos) nextFence += 1;
    const fence = codeFences[nextFence];
    if (fence?.start === pos) {
      pos = fence.openerEnd;
      continue;
    }
    if (fence?.closeStart === pos) {
      pos = fence.end ?? raw.length;
      continue;
    }
    if (fence && pos >= fence.openerEnd && pos < (fence.closeStart ?? raw.length)) {
      pos = fence.closeStart ?? raw.length;
      continue;
    }

    const ch = raw[pos];
    if (ch === "`" && !isEscaped(raw, pos)) {
      const after = pos;
      while (raw[pos] === "`") pos++;
      const marker = raw.slice(after, pos);
      openInlineMarker = openInlineMarker === marker ? null : marker;
      states.push({ after, formatting: [...openFormatting], inlineMarker: openInlineMarker });
      continue;
    }

    if (openInlineMarker !== null) {
      pos += 1;
      continue;
    }

    const delimiter = delimiterAt(raw, pos);
    if (delimiter && canOpenDelimiter(raw, pos, delimiter)) {
      toggleDelimiter(openFormatting, delimiter);
      states.push({ after: pos, formatting: [...openFormatting], inlineMarker: null });
      pos += delimiter.length;
      continue;
    }

    pos += 1;
  }

  return states;
}

function findInlineState(offset: number, states: readonly InlineState[]): InlineState | undefined {
  let low = 0;
  let high = states.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if ((states[middle]?.after ?? offset) < offset) low = middle;
    else high = middle - 1;
  }
  return states[low];
}

function getMarkdownState(
  raw: string,
  offset: number,
  inlineStates: readonly InlineState[],
  codeFences: readonly CodeFenceRange[],
  blockquotes: readonly BlockquoteRange[],
  formattingRanges: readonly MarkdownFormattingRange[],
  inlineCodeRanges: readonly MarkdownInlineCodeRange[],
): MarkdownState {
  const end = Math.max(0, Math.min(offset, raw.length));
  const inlineState = findInlineState(end, inlineStates);
  const openFormatting = inlineState?.formatting ?? [];
  const openInlineMarker = inlineState?.inlineMarker ?? null;

  const fence = getActiveFence(end, codeFences);
  const blockquote = getActiveBlockquote(end, blockquotes);
  const formatting = formattingRanges
    .filter((range) => end >= range.openerEnd && end <= range.closeStart)
    .sort((a, b) => a.start - b.start || b.end - a.end)
    .map((range) => range.marker);
  const inlineCode = inlineCodeRanges.find(
    (range) => end >= range.openerEnd && end <= range.closeStart,
  );
  const closedFormatting = new Set(formatting);
  const extraFormatting = openFormatting.filter((marker) => !closedFormatting.has(marker));

  let inlineCodeState: MarkdownState["inlineCode"] = null;
  if (inlineCode) {
    inlineCodeState = { marker: inlineCode.marker };
  } else if (openInlineMarker) {
    inlineCodeState = { marker: openInlineMarker };
  }

  return {
    fence: fence ? { markerLength: fence.markerLength, lang: fence.lang } : null,
    blockquote: blockquote ? { prefix: blockquote.prefix } : null,
    inlineCode: inlineCodeState,
    formatting: formatting.concat(extraFormatting),
  };
}

function isSafeOffset(offset: number, zones: readonly UnsafeZone[]): boolean {
  for (const zone of zones) {
    if (offset > zone.start && offset < zone.end) return false;
  }
  return true;
}

export function buildMarkdownIndex(raw: string): MarkdownIndex {
  const unsafeZones: UnsafeZone[] = [];
  const formattingRanges: MarkdownFormattingRange[] = [];
  const inlineCodeRanges: MarkdownInlineCodeRange[] = [];
  const tree = fromMarkdown(raw, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });

  collectAstUnsafeZones(raw, unsafeZones, formattingRanges, inlineCodeRanges, tree);
  const codeFences = scanCodeFences(raw, unsafeZones);
  const blockquotes = scanBlockquotes(raw, codeFences, unsafeZones);

  unsafeZones.sort((a, b) => a.start - b.start || a.end - b.end);
  codeFences.sort((a, b) => a.start - b.start || a.openerEnd - b.openerEnd);
  blockquotes.sort((a, b) => a.lineStart - b.lineStart || a.lineEnd - b.lineEnd);
  formattingRanges.sort((a, b) => a.start - b.start || b.end - a.end);
  inlineCodeRanges.sort((a, b) => a.start - b.start || b.end - a.end);

  const inlineStates = scanInlineStates(raw, codeFences, formattingRanges, inlineCodeRanges);

  return {
    unsafeZones,
    codeFences,
    blockquotes,
    formattingRanges,
    inlineCodeRanges,
    getStateAt: (offset) =>
      getMarkdownState(
        raw,
        offset,
        inlineStates,
        codeFences,
        blockquotes,
        formattingRanges,
        inlineCodeRanges,
      ),
    isSafeOffset: (offset) => isSafeOffset(offset, unsafeZones),
  };
}
