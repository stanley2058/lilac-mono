import { captureError } from "@stanley2058/lilac-utils/error-capture";
import { Result } from "better-result";
import { Buffer } from "node:buffer";

import type { UserContent } from "ai";
import { fileTypeFromBuffer } from "file-type";

import {
  INLINE_ATTACHMENT_MAX_FILE_BYTES,
  isImageMimeType,
  isPdfMimeType,
  isTextExtractableMimeType,
  normalizeMimeType,
} from "@stanley2058/lilac-transcript/resource/inline-attachment";
import { inferMimeTypeFromFilename } from "@stanley2058/lilac-fs/attachment-utils";

import type { DiscordAttachmentMeta } from "./discord-attachment";

const DEFAULT_INBOUND_MAX_TOTAL_BYTES = 50 * 1024 * 1024;

const DOWNLOAD_LIMIT_MS = 60_000;
const DISCORD_CDN_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);

type LoadedAttachment = { bytes: Uint8Array; mimeType: string };

type DiscordAttachmentState = {
  downloadedTotalBytes: number;
  inlineFileData: boolean;
  // Keyed by URL.
  cache: Map<string, { bytes: Uint8Array; mimeType?: string }>;
};

export function createDiscordAttachmentState(input?: {
  inlineFileData?: boolean;
}): DiscordAttachmentState {
  return {
    downloadedTotalBytes: 0,
    inlineFileData: input?.inlineFileData === true,
    cache: new Map(),
  };
}

function escapeMetadataValue(value: string): string {
  // Keep one-line marker robust; avoid breaking quoting.
  return value.replace(/[\n\r"\\]/g, "_");
}

function formatAttachmentHeader(params: {
  url: URL;
  filename?: string;
  mimeType?: string;
  size?: number;
}): string {
  const fields: string[] = [];
  if (params.filename) fields.push(`filename="${escapeMetadataValue(params.filename)}"`);
  if (params.mimeType) fields.push(`mime="${escapeMetadataValue(params.mimeType)}"`);
  if (typeof params.size === "number") fields.push(`size=${params.size}`);
  fields.push(`url="${escapeMetadataValue(params.url.toString())}"`);
  return `[attachment ${fields.join(" ")}]`;
}

function decodeUtf8BestEffort(bytes: Uint8Array): {
  text?: string;
  reason?: "too_large" | "looks_binary";
  truncatedBytes: boolean;
} {
  const MAX_TEXT_BYTES = 512 * 1024;
  const MAX_TEXT_CHARS = 50_000;

  const view = bytes.byteLength > MAX_TEXT_BYTES ? bytes.slice(0, MAX_TEXT_BYTES) : bytes;
  const truncatedBytes = view.byteLength !== bytes.byteLength;

  const text = new TextDecoder("utf-8", { fatal: false }).decode(view);

  // Basic binary guardrails even when mime says text.
  if (text.includes("\u0000")) {
    return { reason: "looks_binary", truncatedBytes, text: undefined };
  }

  const replacementCount = (text.match(/\uFFFD/gu) ?? []).length;
  if (replacementCount > 0) {
    const ratio = replacementCount / Math.max(1, text.length);
    if (ratio > 0.02) {
      return { reason: "looks_binary", truncatedBytes, text: undefined };
    }
  }

  const clamped = text.length > MAX_TEXT_CHARS ? text.slice(0, MAX_TEXT_CHARS) : text;
  const truncated = truncatedBytes || clamped.length !== text.length;
  return { text: clamped, truncatedBytes: truncated, reason: undefined };
}

function bestEffortInferMimeType(params: { filename?: string; url?: URL }): string | undefined {
  if (params.filename) {
    const inferred = inferMimeTypeFromFilename(params.filename);
    if (inferred !== "application/octet-stream") return inferred;
  }

  if (params.url) {
    const path = params.url.pathname.split("/").pop();
    if (path) {
      const inferred = inferMimeTypeFromFilename(path);
      if (inferred !== "application/octet-stream") return inferred;
    }
  }

  return undefined;
}

async function downloadDiscordAttachment(url: URL): Promise<{
  bytes: Uint8Array;
  contentType?: string;
}> {
  if (!DISCORD_CDN_HOSTS.has(url.hostname)) {
    throw new Error(
      `Blocked attachment host '${url.hostname}'. Allowed: ${[...DISCORD_CDN_HOSTS].join(", ")}`,
    );
  }

  const res = await fetch(url.toString(), {
    redirect: "follow",
    signal: AbortSignal.timeout(DOWNLOAD_LIMIT_MS),
  });
  if (!res.ok) {
    throw new Error(`Failed to download attachment (${res.status}): ${url.toString()}`);
  }

  const ab = await res.arrayBuffer();
  return {
    bytes: new Uint8Array(ab),
    contentType: normalizeMimeType(res.headers.get("content-type") ?? undefined),
  };
}

async function sniffMimeType(downloaded: {
  bytes: Uint8Array;
  contentType?: string;
}): Promise<string> {
  const detected = await fileTypeFromBuffer(Buffer.from(downloaded.bytes));
  return detected?.mime || downloaded.contentType || "application/octet-stream";
}

async function loadAttachment(
  state: DiscordAttachmentState,
  url: URL,
  knownMimeType?: string,
): Promise<LoadedAttachment | "file_too_large" | "total_too_large"> {
  const cacheKey = url.toString();
  const cached = state.cache.get(cacheKey);
  if (cached) {
    return { bytes: cached.bytes, mimeType: cached.mimeType ?? "application/octet-stream" };
  }

  const downloaded = await downloadDiscordAttachment(url);
  const { bytes } = downloaded;
  if (bytes.byteLength > INLINE_ATTACHMENT_MAX_FILE_BYTES) return "file_too_large";
  const nextTotal = state.downloadedTotalBytes + bytes.byteLength;
  if (nextTotal > DEFAULT_INBOUND_MAX_TOTAL_BYTES) return "total_too_large";
  state.downloadedTotalBytes = nextTotal;

  const loaded = { bytes, mimeType: knownMimeType ?? (await sniffMimeType(downloaded)) };
  state.cache.set(cacheKey, loaded);
  return loaded;
}

type AttachmentTarget = {
  parts: Exclude<UserContent, string>;
  state: DiscordAttachmentState;
  url: URL;
  attachment: DiscordAttachmentMeta;
};

function pushAttachmentText(
  target: AttachmentTarget,
  mimeType: string | undefined,
  text: string,
): void {
  const { filename, size } = target.attachment;
  const header = formatAttachmentHeader({ url: target.url, filename, mimeType, size });
  target.parts.push({ type: "text", text: `${header}\n${text}` });
}

function exceedsInlineLimit(attachment: DiscordAttachmentMeta): boolean {
  return attachment.size !== undefined && attachment.size > INLINE_ATTACHMENT_MAX_FILE_BYTES;
}

function appendDecodedText(target: AttachmentTarget, loaded: LoadedAttachment): void {
  const decoded = decodeUtf8BestEffort(loaded.bytes);
  const text = decoded.text
    ? `${decoded.text}${decoded.truncatedBytes ? "\n\n(truncated)" : ""}`
    : `(text extraction failed: ${decoded.reason ?? "unknown"}; fetch via URL)`;
  pushAttachmentText(target, loaded.mimeType, text);
}

async function appendMediaAttachment(target: AttachmentTarget, mediaType: string): Promise<void> {
  const { parts, state, url, attachment } = target;
  const { filename } = attachment;
  if (!state.inlineFileData) {
    parts.push({ type: "file", data: url, filename, mediaType });
    return;
  }
  if (exceedsInlineLimit(attachment)) {
    pushAttachmentText(target, mediaType, "(attachment too large to inline; fetch via URL)");
    return;
  }
  const attempt = await Result.tryPromise({
    try: () => loadAttachment(state, url, mediaType),
    catch: captureError,
  });
  const loaded = attempt.unwrapOr("failed" as const);
  if (typeof loaded === "string") {
    pushAttachmentText(target, mediaType, "(attachment could not be inlined; fetch via URL)");
    return;
  }
  parts.push({ type: "file", data: loaded.bytes, filename, mediaType });
}

async function appendTextAttachment(target: AttachmentTarget, mimeType: string): Promise<void> {
  const pushNote = (note: string) => pushAttachmentText(target, mimeType, note);
  if (exceedsInlineLimit(target.attachment)) {
    pushNote("(text attachment too large to inline; fetch via URL)");
    return;
  }
  const attempt = await Result.tryPromise({
    try: () => loadAttachment(target.state, target.url, mimeType),
    catch: captureError,
  });
  if (attempt.isErr()) {
    pushNote("(text attachment download failed; fetch via URL)");
    return;
  }
  const loaded = attempt.value;
  if (loaded === "file_too_large") {
    pushNote("(text attachment too large to inline; fetch via URL)");
    return;
  }
  if (loaded === "total_too_large") {
    pushNote("(text attachment skipped; total download bytes too large; fetch via URL)");
    return;
  }
  appendDecodedText(target, { bytes: loaded.bytes, mimeType });
}

async function appendUntypedAttachment(target: AttachmentTarget): Promise<void> {
  const { parts, state, url, attachment } = target;
  const pushNote = (note: string) => pushAttachmentText(target, "application/octet-stream", note);
  if (exceedsInlineLimit(attachment)) {
    pushNote("(attachment too large to download; fetch via URL)");
    return;
  }
  const attempt = await Result.tryPromise({
    try: () => loadAttachment(state, url),
    catch: captureError,
  });
  if (attempt.isErr()) {
    pushAttachmentText(target, undefined, "(attachment download failed; fetch via URL)");
    return;
  }
  const loaded = attempt.value;
  if (loaded === "file_too_large") {
    pushNote("(attachment too large to download; fetch via URL)");
    return;
  }
  if (loaded === "total_too_large") {
    pushNote("(attachment download skipped; total bytes too large; fetch via URL)");
    return;
  }
  const { bytes, mimeType } = loaded;
  if (isImageMimeType(mimeType) || isPdfMimeType(mimeType)) {
    parts.push({ type: "file", data: bytes, filename: attachment.filename, mediaType: mimeType });
    return;
  }
  if (isTextExtractableMimeType(mimeType)) {
    appendDecodedText(target, loaded);
    return;
  }
  pushAttachmentText(target, mimeType, "(binary attachment; fetch via URL if needed)");
}

export async function appendDiscordAttachmentsToUserContent(
  parts: Exclude<UserContent, string>,
  attachments: readonly DiscordAttachmentMeta[],
  state: DiscordAttachmentState,
): Promise<void> {
  for (const attachment of attachments) {
    const parsedUrl = Result.try({ try: () => new URL(attachment.url), catch: captureError });
    if (parsedUrl.isErr()) continue;

    const url = parsedUrl.value;
    const target = { parts, state, url, attachment };
    const mimeType =
      normalizeMimeType(attachment.mimeType) ??
      bestEffortInferMimeType({ filename: attachment.filename, url });

    if (!mimeType) {
      await appendUntypedAttachment(target);
      continue;
    }
    if (isImageMimeType(mimeType) || isPdfMimeType(mimeType)) {
      await appendMediaAttachment(target, mimeType);
      continue;
    }
    if (isTextExtractableMimeType(mimeType)) {
      await appendTextAttachment(target, mimeType);
      continue;
    }
    pushAttachmentText(target, mimeType, "(binary attachment; fetch via URL if needed)");
  }
}
