import {
  linkPreviewUrl,
  type PublicResourceFailure,
  readPublicResource,
} from "@stanley2058/lilac-utils/public-resource";
export { isPublicLinkAddress, linkPreviewUrl } from "@stanley2058/lilac-utils/public-resource";
import { Result, TaggedError, type Result as ResultType } from "better-result";
import { oembedPage, oembedSource } from "./link-oembed";
import type { LinkPreview } from "./link-preview-parser";
import { createLinkPreviewParser } from "./link-preview-worker-client";

class LinkPreviewFailure extends TaggedError("LinkPreviewFailure")<{ message: string }> {}
const unavailable = () => new LinkPreviewFailure({ message: "Link preview unavailable" });

// Leaves time to read and parse the page itself within the preview deadline.
const OEMBED_TIMEOUT_MS = 2500;
const parseInWorker = createLinkPreviewParser();

async function readOembedPage(url: URL, signal: AbortSignal, read: typeof readPublicResource) {
  const source = oembedSource(url);
  if (!source) return undefined;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(OEMBED_TIMEOUT_MS)]);
  const reply = await read(source.endpoint, deadline, "json");
  return reply.match({
    ok: ({ bytes }) => oembedPage(source, bytes.toString("utf8")),
    err: () => undefined,
  });
}

export async function readPublicPage(
  url: URL,
  signal: AbortSignal,
  read = readPublicResource,
): Promise<ResultType<{ html: string; location?: string }, PublicResourceFailure>> {
  const embedded = await readOembedPage(url, signal, read);
  if (embedded) return Result.ok({ html: embedded });
  return (await read(url, signal, "page")).map((reply) => ({
    html: reply.bytes.toString("utf8"),
    ...(reply.location ? { location: reply.location } : {}),
  }));
}

export async function resolveLinkPreview(
  href: string,
  signal?: AbortSignal,
  readPage = readPublicPage,
  parsePage = parseInWorker,
): Promise<LinkPreview> {
  let url = linkPreviewUrl(href);
  if (!url) return {};
  const timeout = AbortSignal.timeout(5000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  for (let redirects = 0; redirects <= 3; redirects++) {
    const page = await readPage(url, deadline);
    const reply = page.match({ ok: (value) => value, err: () => undefined });
    if (!reply) return {};
    if (reply.location) {
      url = linkPreviewUrl(reply.location, url.href);
      if (!url) return {};
      continue;
    }
    const pageUrl = url.href;
    const parsed = await Result.tryPromise({
      try: () => parsePage(reply.html, pageUrl, deadline),
      catch: unavailable,
    });
    return parsed.match({ ok: (value) => value, err: () => ({}) });
  }
  return {};
}
