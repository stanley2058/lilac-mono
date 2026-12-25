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

function pushOversizedAttachmentFallback(params: {
  readonly parts: Exclude<UserContent, string>;
  readonly url: URL;
  readonly filename: string | undefined;
  readonly size: number | undefined;
  readonly note: string;
}): void {
  const fallback =
    bestEffortInferMimeType({ filename: params.filename, url: params.url }) ??
    "application/octet-stream";
  if (isImageMimeType(fallback) || isPdfMimeType(fallback)) {
    params.parts.push({
      type: "file",
      data: params.url,
      filename: params.filename,
      mediaType: isImageMimeType(fallback) ? fallback : "application/pdf",
    });
    return;
  }
  const header = formatAttachmentHeader({
    url: params.url,
    filename: params.filename,
    mimeType: fallback,
    size: params.size,
  });
  params.parts.push({ type: "text", text: `${header}\n${params.note}` });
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

async function resolveAttachmentFileData(input: {
  state: DiscordAttachmentState;
  url: URL;
  mediaType: string;
  filename?: string;
}): Promise<URL | Uint8Array> {
  if (!input.state.inlineFileData) return input.url;
  const cacheKey = input.url.toString();
  const cached = input.state.cache.get(cacheKey);
  const downloaded = cached ? null : await downloadDiscordAttachment(input.url);
  const bytes = cached?.bytes ?? downloaded!.bytes;
  if (bytes.byteLength > INLINE_ATTACHMENT_MAX_FILE_BYTES) {
    throw new Error(`Attachment '${input.filename ?? cacheKey}' exceeds the inline limit`);
  }
  if (!cached) {
    const nextTotal = input.state.downloadedTotalBytes + bytes.byteLength;
    if (nextTotal > DEFAULT_INBOUND_MAX_TOTAL_BYTES) {
      throw new Error("Discord attachments exceed the total inline limit");
    }
    input.state.downloadedTotalBytes = nextTotal;
    input.state.cache.set(cacheKey, { bytes, mimeType: input.mediaType });
  }
  return bytes;
}

async function appendMediaAttachment(input: {
  parts: Exclude<UserContent, string>;
  state: DiscordAttachmentState;
  url: URL;
  attachment: DiscordAttachmentMeta;
  mediaType: string;
}): Promise<void> {
  const { parts, state, url, attachment, mediaType } = input;
  const { filename, size } = attachment;
  const pushNote = (note: string) => {
    const header = formatAttachmentHeader({ url, filename, mimeType: mediaType, size });
    parts.push({ type: "text", text: `${header}\n${note}` });
  };
  if (state.inlineFileData && size !== undefined && size > INLINE_ATTACHMENT_MAX_FILE_BYTES) {
    pushNote("(attachment too large to inline; fetch via URL)");
    return;
  }
  const data = await Result.tryPromise({
    try: () => resolveAttachmentFileData({ state, url, mediaType, filename }),
    catch: captureError,
  });
  if (data.isErr()) {
    pushNote("(attachment could not be inlined; fetch via URL)");
    return;
  }
  parts.push({ type: "file", data: data.value, filename, mediaType });
}

export async function appendDiscordAttachmentsToUserContent(
  parts: Exclude<UserContent, string>,
  attachments: readonly DiscordAttachmentMeta[],
  state: DiscordAttachmentState,
): Promise<void> {
  for (const att of attachments) {
    let url!: URL;
    {
      const attempt = Result.try({
        try: () => {
          url = new URL(att.url);

          return { status: "fallthrough" } as const;
        },
        catch: captureError,
      });
      if (attempt.isErr()) {
        continue;
      }
    }

    const mimeType = normalizeMimeType(att.mimeType);

    // If Discord provides mime type, follow policy without sniffing.
    if (mimeType) {
      if (isImageMimeType(mimeType)) {
        await appendMediaAttachment({ parts, state, url, attachment: att, mediaType: mimeType });
        continue;
      }

      if (isPdfMimeType(mimeType)) {
        await appendMediaAttachment({ parts, state, url, attachment: att, mediaType: mimeType });
        continue;
      }

      if (!isTextExtractableMimeType(mimeType)) {
        const header = formatAttachmentHeader({
          url,
          filename: att.filename,
          mimeType,
          size: att.size,
        });
        parts.push({
          type: "text",
          text: `${header}\n(binary attachment; fetch via URL if needed)`,
        });
        continue;
      }

      if (att.size !== undefined && att.size > INLINE_ATTACHMENT_MAX_FILE_BYTES) {
        const header = formatAttachmentHeader({
          url,
          filename: att.filename,
          mimeType,
          size: att.size,
        });
        parts.push({
          type: "text",
          text: `${header}\n(text attachment too large to inline; fetch via URL)`,
        });
        continue;
      }

      {
        const attempt = await Result.tryPromise({
          try: async () => {
            const cached = state.cache.get(url.toString());
            const downloaded = cached ? null : await downloadDiscordAttachment(url);

            const bytes = cached?.bytes ?? downloaded!.bytes;

            if (bytes.byteLength > INLINE_ATTACHMENT_MAX_FILE_BYTES) {
              const header = formatAttachmentHeader({
                url,
                filename: att.filename,
                mimeType,
                size: att.size,
              });
              parts.push({
                type: "text",
                text: `${header}\n(text attachment too large to inline; fetch via URL)`,
              });
              return { status: "continue" } as const;
            }

            if (!cached) {
              const nextTotal = state.downloadedTotalBytes + bytes.byteLength;
              if (nextTotal > DEFAULT_INBOUND_MAX_TOTAL_BYTES) {
                const header = formatAttachmentHeader({
                  url,
                  filename: att.filename,
                  mimeType,
                  size: att.size,
                });
                parts.push({
                  type: "text",
                  text: `${header}\n(text attachment skipped; total download bytes too large; fetch via URL)`,
                });
                return { status: "continue" } as const;
              }

              state.downloadedTotalBytes = nextTotal;
              state.cache.set(url.toString(), { bytes, mimeType });
            }

            const decoded = decodeUtf8BestEffort(bytes);
            const header = formatAttachmentHeader({
              url,
              filename: att.filename,
              mimeType,
              size: att.size,
            });

            if (!decoded.text) {
              parts.push({
                type: "text",
                text: `${header}\n(text extraction failed: ${decoded.reason ?? "unknown"}; fetch via URL)`,
              });
              return { status: "continue" } as const;
            }

            const suffix = decoded.truncatedBytes ? "\n\n(truncated)" : "";
            parts.push({
              type: "text",
              text: `${header}\n${decoded.text}${suffix}`,
            });
            return { status: "continue" } as const;
          },
          catch: captureError,
        });
        if (attempt.isErr()) {
          const header = formatAttachmentHeader({
            url,
            filename: att.filename,
            mimeType,
            size: att.size,
          });
          parts.push({
            type: "text",
            text: `${header}\n(text attachment download failed; fetch via URL)`,
          });
          continue;
        }
        continue;
      }
    }

    const inferred = bestEffortInferMimeType({ filename: att.filename, url });

    if (inferred && isImageMimeType(inferred)) {
      await appendMediaAttachment({ parts, state, url, attachment: att, mediaType: inferred });
      continue;
    }

    if (inferred && isPdfMimeType(inferred)) {
      await appendMediaAttachment({
        parts,
        state,
        url,
        attachment: att,
        mediaType: "application/pdf",
      });
      continue;
    }

    if (inferred && isTextExtractableMimeType(inferred)) {
      if (att.size !== undefined && att.size > INLINE_ATTACHMENT_MAX_FILE_BYTES) {
        const header = formatAttachmentHeader({
          url,
          filename: att.filename,
          mimeType: inferred,
          size: att.size,
        });
        parts.push({
          type: "text",
          text: `${header}\n(text attachment too large to inline; fetch via URL)`,
        });
        continue;
      }

      {
        const attempt = await Result.tryPromise({
          try: async () => {
            const cached = state.cache.get(url.toString());
            const downloaded = cached ? null : await downloadDiscordAttachment(url);

            const bytes = cached?.bytes ?? downloaded!.bytes;

            if (bytes.byteLength > INLINE_ATTACHMENT_MAX_FILE_BYTES) {
              const header = formatAttachmentHeader({
                url,
                filename: att.filename,
                mimeType: inferred,
                size: att.size,
              });
              parts.push({
                type: "text",
                text: `${header}\n(text attachment too large to inline; fetch via URL)`,
              });
              return { status: "continue" } as const;
            }

            if (!cached) {
              const nextTotal = state.downloadedTotalBytes + bytes.byteLength;
              if (nextTotal > DEFAULT_INBOUND_MAX_TOTAL_BYTES) {
                const header = formatAttachmentHeader({
                  url,
                  filename: att.filename,
                  mimeType: inferred,
                  size: att.size,
                });
                parts.push({
                  type: "text",
                  text: `${header}\n(text attachment skipped; total download bytes too large; fetch via URL)`,
                });
                return { status: "continue" } as const;
              }

              state.downloadedTotalBytes = nextTotal;
              state.cache.set(url.toString(), { bytes, mimeType: inferred });
            }

            const decoded = decodeUtf8BestEffort(bytes);
            const header = formatAttachmentHeader({
              url,
              filename: att.filename,
              mimeType: inferred,
              size: att.size,
            });

            if (!decoded.text) {
              parts.push({
                type: "text",
                text: `${header}\n(text extraction failed: ${decoded.reason ?? "unknown"}; fetch via URL)`,
              });
              return { status: "continue" } as const;
            }

            const suffix = decoded.truncatedBytes ? "\n\n(truncated)" : "";
            parts.push({
              type: "text",
              text: `${header}\n${decoded.text}${suffix}`,
            });
            return { status: "continue" } as const;
          },
          catch: captureError,
        });
        if (attempt.isErr()) {
          const header = formatAttachmentHeader({
            url,
            filename: att.filename,
            mimeType: inferred,
            size: att.size,
          });
          parts.push({
            type: "text",
            text: `${header}\n(text attachment download failed; fetch via URL)`,
          });
          continue;
        }
        continue;
      }
    }

    if (inferred && inferred !== "application/octet-stream") {
      const header = formatAttachmentHeader({
        url,
        filename: att.filename,
        mimeType: inferred,
        size: att.size,
      });
      parts.push({
        type: "text",
        text: `${header}\n(binary attachment; fetch via URL if needed)`,
      });
      continue;
    }

    const cached = state.cache.get(url.toString());

    let bytes: Uint8Array | undefined;
    let resolvedMimeType: string | undefined;

    if (cached) {
      bytes = cached.bytes;
      resolvedMimeType = cached.mimeType;
    } else {
      if (att.size !== undefined && att.size > INLINE_ATTACHMENT_MAX_FILE_BYTES) {
        pushOversizedAttachmentFallback({
          parts,
          url,
          filename: att.filename,
          size: att.size,
          note: "(attachment too large to download; fetch via URL)",
        });
        continue;
      }

      {
        const attempt = await Result.tryPromise({
          try: async () => {
            const downloaded = await downloadDiscordAttachment(url);
            bytes = downloaded.bytes;

            if (bytes.byteLength > INLINE_ATTACHMENT_MAX_FILE_BYTES) {
              pushOversizedAttachmentFallback({
                parts,
                url,
                filename: att.filename,
                size: att.size,
                note: "(attachment too large to download; fetch via URL)",
              });
              return { status: "continue" } as const;
            }

            const nextTotal = state.downloadedTotalBytes + bytes.byteLength;
            if (nextTotal > DEFAULT_INBOUND_MAX_TOTAL_BYTES) {
              pushOversizedAttachmentFallback({
                parts,
                url,
                filename: att.filename,
                size: att.size,
                note: "(attachment download skipped; total bytes too large; fetch via URL)",
              });
              return { status: "continue" } as const;
            }
            state.downloadedTotalBytes = nextTotal;

            const buf = Buffer.from(bytes);
            const detected = await fileTypeFromBuffer(buf);

            resolvedMimeType =
              detected?.mime ||
              downloaded.contentType ||
              inferred ||
              bestEffortInferMimeType({ filename: att.filename, url }) ||
              "application/octet-stream";

            state.cache.set(url.toString(), {
              bytes,
              mimeType: resolvedMimeType,
            });

            return { status: "fallthrough" } as const;
          },
          catch: captureError,
        });
        if (attempt.isErr()) {
          const header = formatAttachmentHeader({
            url,
            filename: att.filename,
            mimeType: inferred,
            size: att.size,
          });
          parts.push({
            type: "text",
            text: `${header}\n(attachment download failed; fetch via URL)`,
          });
          continue;
        }
        if (attempt.value.status === "continue") continue;
      }
    }

    const mt = resolvedMimeType ?? "application/octet-stream";
    if (!bytes) {
      const header = formatAttachmentHeader({
        url,
        filename: att.filename,
        mimeType: mt,
        size: att.size,
      });
      parts.push({
        type: "text",
        text: `${header}\n(attachment unavailable; fetch via URL)`,
      });
      continue;
    }

    if (isImageMimeType(mt)) {
      parts.push({
        type: "file",
        data: bytes,
        filename: att.filename,
        mediaType: mt,
      });
      continue;
    }

    if (isPdfMimeType(mt)) {
      parts.push({
        type: "file",
        data: bytes,
        filename: att.filename,
        mediaType: "application/pdf",
      });
      continue;
    }

    if (isTextExtractableMimeType(mt)) {
      const decoded = decodeUtf8BestEffort(bytes);
      const header = formatAttachmentHeader({
        url,
        filename: att.filename,
        mimeType: mt,
        size: att.size,
      });

      if (!decoded.text) {
        parts.push({
          type: "text",
          text: `${header}\n(text extraction failed: ${decoded.reason ?? "unknown"}; fetch via URL)`,
        });
        continue;
      }

      const suffix = decoded.truncatedBytes ? "\n\n(truncated)" : "";
      parts.push({
        type: "text",
        text: `${header}\n${decoded.text}${suffix}`,
      });
      continue;
    }

    const header = formatAttachmentHeader({
      url,
      filename: att.filename,
      mimeType: mt,
      size: att.size,
    });
    parts.push({
      type: "text",
      text: `${header}\n(binary attachment; fetch via URL if needed)`,
    });
  }
}
