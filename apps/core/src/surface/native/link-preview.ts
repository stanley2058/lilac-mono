import { linkPreviewUrl, readPublicResource } from "./public-resource";
export { isPublicLinkAddress, linkPreviewUrl } from "./public-resource";
import { Result, TaggedError } from "better-result";
import type { LinkPreview } from "./link-preview-parser";
import { createLinkPreviewParser } from "./link-preview-worker-client";

class LinkPreviewFailure extends TaggedError("LinkPreviewFailure")<{ message: string }> {}
const unavailable = () => new LinkPreviewFailure({ message: "Link preview unavailable" });

const parseInWorker = createLinkPreviewParser();

export async function readPublicPage(url: URL, signal: AbortSignal) {
  return (await readPublicResource(url, signal, "page")).map((reply) => ({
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
