import { createPageWorker } from "@stanley2058/lilac-utils/page-worker";
import type { LinkPreview } from "./link-preview-parser";

const PARSE_TIMEOUT_MS = 3000;

export function createLinkPreviewParser(timeoutMs = PARSE_TIMEOUT_MS) {
  const parse = createPageWorker<{ html: string; href: string }, LinkPreview>(
    new URL("./link-preview-worker.ts", import.meta.url),
    timeoutMs,
  );
  return async (html: string, href: string, signal: AbortSignal): Promise<LinkPreview> =>
    (await parse({ html, href }, signal)) ?? {};
}
