import type { LinkPreview } from "./link-preview-parser";

const PARSE_TIMEOUT_MS = 3000;
// Each waiting page holds up to 1 MiB of HTML.
const MAX_PENDING_PAGES = 32;

/**
 * Parsing cost grows faster than page size, so a hostile page can hold a thread for minutes.
 * Pages are parsed one at a time in a worker that is killed when a page takes too long.
 */
export function createLinkPreviewParser(timeoutMs = PARSE_TIMEOUT_MS) {
  let worker: Worker | undefined;
  let turn: Promise<void> = Promise.resolve();
  let pending = 0;

  async function parseInTurn(
    html: string,
    href: string,
    signal: AbortSignal,
  ): Promise<LinkPreview> {
    if (signal.aborted) return {};
    worker ??= new Worker(new URL("./link-preview-worker.ts", import.meta.url), {
      type: "module",
      ref: false,
    });
    const current = worker;
    return await new Promise<LinkPreview>((resolve) => {
      const settle = (preview: LinkPreview) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", discard);
        resolve(preview);
      };
      const discard = () => {
        current.terminate();
        worker = undefined;
        settle({});
      };
      const timer = setTimeout(discard, timeoutMs);
      signal.addEventListener("abort", discard, { once: true });
      current.onerror = discard;
      current.onmessage = (event: MessageEvent<LinkPreview>) => settle(event.data);
      current.postMessage({ html, href });
    });
  }

  async function parseAfter(
    previous: Promise<void>,
    html: string,
    href: string,
    signal: AbortSignal,
  ): Promise<LinkPreview> {
    await previous;
    return await parseInTurn(html, href, signal);
  }

  return async (html: string, href: string, signal: AbortSignal): Promise<LinkPreview> => {
    if (signal.aborted || pending >= MAX_PENDING_PAGES) return {};
    pending += 1;
    const done = Promise.withResolvers<void>();
    const parsed = parseAfter(turn, html, href, signal).finally(() => {
      pending -= 1;
      done.resolve();
    });
    turn = done.promise;
    const aborted = Promise.withResolvers<LinkPreview>();
    const onAbort = () => aborted.resolve({});
    signal.addEventListener("abort", onAbort, { once: true });
    return await Promise.race([parsed, aborted.promise]).finally(() =>
      signal.removeEventListener("abort", onAbort),
    );
  };
}
