import { createPageWorker } from "@stanley2058/lilac-utils/page-worker";
import type { PageToParse } from "./page-parser";

export type PageFormat = "markdown" | "text" | "html";
export type PagePreprocessor = "none" | "readability";

export type PageAcquisitionInput = {
  url: string;
  format?: PageFormat;
  preprocessor?: PagePreprocessor;
  startOffset?: number;
  maxCharacters?: number;
  timeout?: number;
};

export type ParsedPageContent = {
  url: string;
  title: string;
  markdown: string;
  text: string;
  raw: string;
};

export type PageContentSuccess = {
  isError: false;
  content: ParsedPageContent;
  sourceTruncated?: boolean;
  rawHtml?: string;
};

export type PageContentError = {
  isError: true;
  error: string;
  aborted?: true;
  status?: number;
  contentType?: string | null;
  contentLength?: number | null;
};

export type PageContentResult = PageContentSuccess | PageContentError;

// Large pages of real sites take 1 to 3 seconds, also on a busy machine.
const PARSE_TIMEOUT_MS = 10_000;
export const MAX_FULL_DOM_PARSE_BYTES = 750 * 1024;
const MIN_EXTRACT_USEFUL_CHARACTERS = 200;
const STRONG_EXTRACT_CHARACTERS = 600;
const WEAK_CONTENT_PATTERNS = [
  /enable javascript/i,
  /javascript (is )?required/i,
  /please wait/i,
  /loading/i,
  /sign in/i,
  /log in/i,
  /cookie/i,
  /privacy policy/i,
  /terms of service/i,
] as const;
const SPA_SHELL_MARKERS = [
  "__next",
  "__nuxt",
  "data-reactroot",
  'id="root"',
  'id="app"',
  "webpack",
  "hydration",
] as const;

function createAbortError(message = "request aborted"): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

export function getAbortReasonError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  if (typeof reason === "string" && reason.length > 0) return createAbortError(reason);
  return createAbortError();
}

export function checkPageSignal(signal?: AbortSignal): void {
  if (signal?.aborted) throw getAbortReasonError(signal);
}

export function normalizePageWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function buildTextContent(input: {
  url: string;
  title?: string | null;
  text: string;
  markdown?: string;
  raw?: string;
}): ParsedPageContent {
  const text = input.text.trim();
  const markdown = input.markdown ?? text;
  return {
    url: input.url,
    title: input.title?.trim() || input.url,
    markdown,
    text,
    raw: input.raw ?? markdown,
  };
}

type HtmlElementRange = {
  readonly start: number;
  readonly contentStart: number;
  readonly contentEnd: number;
  readonly end: number;
};

/** One regular expression for the whole element would search the rest of the page at each opener. */
function findHtmlElement(
  html: string,
  from: number,
  opener: RegExp,
  closer: RegExp,
): HtmlElementRange | undefined {
  opener.lastIndex = from;
  const opened = opener.exec(html);
  if (!opened) return undefined;
  const contentStart = html.indexOf(">", opener.lastIndex) + 1;
  if (contentStart === 0) return undefined;
  closer.lastIndex = contentStart;
  const closed = closer.exec(html);
  if (!closed) return undefined;
  return {
    start: opened.index,
    contentStart,
    contentEnd: closed.index,
    end: closer.lastIndex,
  };
}

function extractTitleFromHtml(html: string, url: string): string {
  const element = findHtmlElement(html, 0, /<title/gi, /<\/title>/gi);
  const title =
    element && normalizePageWhitespace(html.slice(element.contentStart, element.contentEnd));
  return title || url;
}

function removeHtmlElements(html: string, opener: RegExp, closer: RegExp): string {
  let kept = "";
  let from = 0;
  let element = findHtmlElement(html, from, opener, closer);
  while (element) {
    kept += `${html.slice(from, element.start)} `;
    from = element.end;
    element = findHtmlElement(html, from, opener, closer);
  }
  return kept + html.slice(from);
}

function removeHtmlTags(html: string): string {
  // Past the last `>`, each `<` would search the rest of the page for an end that it does not have.
  const end = html.lastIndexOf(">") + 1;
  return html.slice(0, end).replace(/<[^>]+>/g, " ") + html.slice(end);
}

export function simpleHtmlToText(html: string): string {
  const withoutScripts = removeHtmlElements(html, /<script\b/gi, /<\/script>/gi);
  const withoutStyles = removeHtmlElements(withoutScripts, /<style\b/gi, /<\/style>/gi);
  const visible = removeHtmlElements(withoutStyles, /<noscript\b/gi, /<\/noscript>/gi);
  return normalizePageWhitespace(removeHtmlTags(visible));
}

export function markdownToText(markdown: string): string {
  return markdown
    .replace(/!\[[^\]]*\]\([^)]+\)/g, "")
    .replace(/\[([^\]]+)]\([^)]+\)/g, "$1")
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```[^\n]*\n?/g, "").replace(/```/g, ""))
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildSimpleHtmlContent(html: string, url: string): ParsedPageContent {
  const text = simpleHtmlToText(html);
  return {
    url,
    title: extractTitleFromHtml(html, url),
    markdown: text,
    text,
    raw: html,
  };
}

function countUniqueWords(text: string): number {
  return new Set(text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).size;
}

function countSubstantiveParagraphs(markdown: string): number {
  return markdown
    .split(/\n{2,}/)
    .map((paragraph) => normalizePageWhitespace(paragraph.replace(/[#>*`\-_[\]()]/g, " ")))
    .filter((paragraph) => paragraph.length >= 80).length;
}

export function assessPageContent(params: { content: ParsedPageContent; rawHtml?: string }): {
  isWeak: boolean;
  reasons: readonly string[];
} {
  const text = normalizePageWhitespace(params.content.text);
  const uniqueWordCount = countUniqueWords(text);
  const paragraphCount = countSubstantiveParagraphs(params.content.markdown);
  const boilerplateHits = WEAK_CONTENT_PATTERNS.filter((pattern) => pattern.test(text)).length;
  const normalizedHtml = params.rawHtml?.toLowerCase() ?? "";
  const hasSpaShell = SPA_SHELL_MARKERS.some((marker) => normalizedHtml.includes(marker));
  const reasons: string[] = [];

  if (text.length === 0) reasons.push("empty text");
  if (text.length < MIN_EXTRACT_USEFUL_CHARACTERS) reasons.push("too short");
  if (uniqueWordCount < 40) reasons.push("low vocabulary");
  if (paragraphCount === 0) reasons.push("no substantive paragraphs");
  if (boilerplateHits > 0) reasons.push("boilerplate text");
  if (hasSpaShell && text.length < STRONG_EXTRACT_CHARACTERS) reasons.push("spa shell");
  if (text.length > 0 && normalizePageWhitespace(params.content.title) === text) {
    reasons.push("title only");
  }

  const suspicious = boilerplateHits > 0 || hasSpaShell || paragraphCount === 0;
  const isWeak =
    text.length === 0 ||
    text.length < 120 ||
    (text.length < MIN_EXTRACT_USEFUL_CHARACTERS && suspicious) ||
    (text.length < STRONG_EXTRACT_CHARACTERS && reasons.length >= 3);

  return { isWeak, reasons };
}

export function slicePageContent(params: {
  content: ParsedPageContent;
  format: PageFormat;
  startOffset: number;
  maxCharacters: number;
  sourceTruncated?: boolean;
}) {
  const value = params.content[params.format === "html" ? "raw" : params.format];
  return {
    isError: false,
    title: params.content.title,
    content: value.slice(params.startOffset, params.startOffset + params.maxCharacters),
    length: value.length,
    rearTruncated: value.length > params.startOffset + params.maxCharacters,
    sourceTruncated: params.sourceTruncated ?? false,
  } as const;
}

export function createPageParser(timeoutMs = PARSE_TIMEOUT_MS) {
  return createPageWorker<PageToParse, ParsedPageContent>(
    new URL("./page-parser-worker.ts", import.meta.url),
    timeoutMs,
  );
}

const parseInWorker = createPageParser();

export class PageContent {
  constructor(private readonly parsePage = parseInWorker) {}

  /** Gives the bare text of a page that the worker cannot parse in time. */
  async parse(
    html: string,
    url: string,
    params: { preprocessor: PagePreprocessor; signal?: AbortSignal },
  ): Promise<ParsedPageContent> {
    checkPageSignal(params.signal);
    const parsed = await this.parsePage(
      { html, url, preprocessor: params.preprocessor },
      params.signal,
    );
    checkPageSignal(params.signal);
    return parsed ?? buildSimpleHtmlContent(html, url);
  }
}
