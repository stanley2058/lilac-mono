// Each waiting page holds up to 1 MiB of HTML.
const MAX_PENDING_PAGES = 32;

/**
 * Parsing cost grows faster than page size, so a hostile page can hold a thread for minutes.
 * Pages are parsed one at a time in a worker that is killed when a page takes too long.
 * A page that is not parsed, for whatever reason, gives `undefined`.
 */
export function createPageWorker<Page, Parsed>(script: URL, timeoutMs: number) {
  let worker: Worker | undefined;
  let turn: Promise<void> = Promise.resolve();
  let pending = 0;

  async function parseInTurn(page: Page, signal?: AbortSignal): Promise<Parsed | undefined> {
    if (signal?.aborted) return undefined;
    worker ??= new Worker(script, { type: "module", ref: false });
    const current = worker;
    return await new Promise<Parsed | undefined>((resolve) => {
      const settle = (parsed: Parsed | undefined) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", discard);
        resolve(parsed);
      };
      const discard = () => {
        current.terminate();
        worker = undefined;
        settle(undefined);
      };
      const timer = setTimeout(discard, timeoutMs);
      signal?.addEventListener("abort", discard, { once: true });
      current.onerror = discard;
      current.onmessage = (event: MessageEvent<Parsed | undefined>) => settle(event.data);
      current.postMessage(page);
    });
  }

  async function parseAfter(
    previous: Promise<void>,
    page: Page,
    signal?: AbortSignal,
  ): Promise<Parsed | undefined> {
    await previous;
    return await parseInTurn(page, signal);
  }

  return async (page: Page, signal?: AbortSignal): Promise<Parsed | undefined> => {
    if (signal?.aborted || pending >= MAX_PENDING_PAGES) return undefined;
    pending += 1;
    const done = Promise.withResolvers<void>();
    const parsed = parseAfter(turn, page, signal).finally(() => {
      pending -= 1;
      done.resolve();
    });
    turn = done.promise;
    const aborted = Promise.withResolvers<undefined>();
    const onAbort = () => aborted.resolve(undefined);
    signal?.addEventListener("abort", onAbort, { once: true });
    return await Promise.race([parsed, aborted.promise]).finally(() =>
      signal?.removeEventListener("abort", onAbort),
    );
  };
}
