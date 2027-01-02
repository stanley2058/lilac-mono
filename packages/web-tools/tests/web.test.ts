import { afterEach, describe, expect, it, jest, spyOn } from "bun:test";
import { createLogger } from "@stanley2058/lilac-utils";
import type { ServerToolResult } from "@stanley2058/lilac-plugin-runtime";
import { Result } from "better-result";

import { fetchPublicUrl, resolvePublicAddress } from "@stanley2058/lilac-utils/public-resource";
import { Web, type WebDependencies } from "../src/web";
import {
  createDefaultWebSearchProviders,
  FirecrawlWebSearchProvider,
  type WebSearchProvider,
} from "../src/web-search";
import { FirecrawlPermitPool } from "../src/web-search/firecrawl-permit-pool";
import {
  createBrowserPageAcquisition,
  type BrowserPageAcquisition,
} from "../src/web/browser-page-acquisition";
import {
  createDirectHttpPageAcquisition,
  type DirectHttpPageAcquisition,
} from "../src/web/direct-http-page-acquisition";
import {
  createPageParser,
  PageContent,
  simpleHtmlToText,
  type PageContentResult,
} from "../src/web/page-content";
import {
  DefaultProviderPageExtractor,
  createProviderPageExtractor,
  type ProviderPageExtractor,
  type WebProviderEnvironment,
} from "../src/web/provider-page-extraction";

const servers: Array<{ stop(force?: boolean): void }> = [];

afterEach(() => {
  jest.useRealTimers();
  while (servers.length > 0) servers.pop()?.stop(true);
});

async function toolValue<T = unknown>(pending: Promise<ServerToolResult<T>>): Promise<T> {
  return (await pending).unwrap();
}

function startServer(handler: (request: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler });
  servers.push(server);
  return server;
}

function content(
  text: string,
  params: { title?: string; raw?: string; markdown?: string; url?: string } = {},
) {
  return {
    url: params.url ?? "https://example.com",
    title: params.title ?? "Example",
    markdown: params.markdown ?? text,
    text,
    raw: params.raw ?? params.markdown ?? text,
  };
}

const emptyEnvironment: WebProviderEnvironment = {
  firecrawl: {},
  exa: {},
  tavily: {},
};

const baseWebDependencies: WebDependencies = {
  createLogger,
  loadWebToolConfig: async () => ({
    extractProviders: [],
    fetchMode: "auto",
    firecrawlPolicy: undefined,
  }),
  getProviderEnvironment: () => emptyEnvironment,
  createSearchProviders: createDefaultWebSearchProviders,
  createPageContent: () => new PageContent(),
  createDirectPageAcquisition: createDirectHttpPageAcquisition,
  createBrowserPageAcquisition,
  createProviderPageExtractor,
  firecrawlFetchPermits: new FirecrawlPermitPool("fetch"),
  firecrawlSearchPermits: new FirecrawlPermitPool("search"),
  resolvePublicAddress,
};

function createTool(
  params: {
    mode?: "auto" | "fetch" | "browser" | "extract" | "provider-only";
    providers?: readonly WebSearchProvider[];
    direct?: DirectHttpPageAcquisition["acquire"];
    browser?: BrowserPageAcquisition["acquire"];
    extract?: ProviderPageExtractor["extract"];
    pageContent?: PageContent;
    fetchPermits?: FirecrawlPermitPool;
    searchPermits?: FirecrawlPermitPool;
    firecrawlPolicy?: { maxConcurrency: number; queueTtlMs: number };
    loadWebToolConfig?: WebDependencies["loadWebToolConfig"];
    getProviderEnvironment?: WebDependencies["getProviderEnvironment"];
    resolvePublicAddress?: WebDependencies["resolvePublicAddress"];
  } = {},
): Web {
  const providers = params.providers ?? [];
  const dependencies: WebDependencies = {
    ...baseWebDependencies,
    loadWebToolConfig:
      params.loadWebToolConfig ??
      (async () => ({
        extractProviders: providers.map((provider) => provider.id),
        fetchMode: params.mode ?? "auto",
        firecrawlPolicy: params.firecrawlPolicy,
      })),
    getProviderEnvironment: params.getProviderEnvironment ?? (() => emptyEnvironment),
    createSearchProviders: () => providers,
    createPageContent: () => params.pageContent ?? new PageContent(),
    createDirectPageAcquisition: () => ({
      acquire:
        params.direct ??
        (async () => ({ isError: true, error: "direct acquisition was not configured" })),
    }),
    createBrowserPageAcquisition: () => ({
      acquire:
        params.browser ??
        (async () => ({ isError: true, error: "browser acquisition was not configured" })),
      destroy: async () => {},
    }),
    createProviderPageExtractor: () => ({
      extract:
        params.extract ??
        (async () => ({ isError: true, error: "provider extraction was not configured" })),
    }),
    firecrawlFetchPermits: params.fetchPermits ?? new FirecrawlPermitPool("fetch"),
    firecrawlSearchPermits: params.searchPermits ?? new FirecrawlPermitPool("search"),
    resolvePublicAddress: params.resolvePublicAddress ?? resolvePublicAddress,
  };
  return new Web(dependencies);
}

function configuredProvider(
  id: WebSearchProvider["id"],
  search: WebSearchProvider["search"] = async () => [],
): WebSearchProvider {
  return { id, isConfigured: () => true, search };
}

function mockFetch(run: (...args: Parameters<typeof fetch>) => Promise<Response>): typeof fetch {
  return Object.assign(run, { preconnect: fetch.preconnect });
}

describe("web tool direct fetch", () => {
  it("returns a retryable web failure when the connection is refused", async () => {
    const direct = createDirectHttpPageAcquisition({
      pageContent: new PageContent(),
      fetch: mockFetch(async () => {
        throw new TypeError("Connection refused");
      }),
    });
    const tool = createTool({ mode: "fetch", direct: direct.acquire.bind(direct) });
    expect(await tool.call("fetch", { url: "https://example.test/" })).toMatchObject({
      status: "error",
      error: {
        kind: "unavailable",
        code: "web_unavailable",
        retryable: true,
        message: expect.stringContaining("Could not connect to the web server"),
      },
    });
  });

  it("propagates abort signals through fetch mode", async () => {
    const started = Promise.withResolvers<void>();
    const direct = createDirectHttpPageAcquisition({
      pageContent: new PageContent(),
      fetch: mockFetch((_url, init) => {
        const { promise, reject } = Promise.withResolvers<Response>();
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        started.resolve();
        return promise;
      }),
    });
    const tool = createTool({ mode: "fetch", direct: direct.acquire.bind(direct) });
    const controller = new AbortController();
    const pending = tool.call(
      "fetch",
      { url: "https://example.com/slow", mode: "fetch" },
      { signal: controller.signal },
    );
    await started.promise;
    controller.abort();

    await expect(pending).rejects.toThrow(/abort/i);
  });

  it("rejects unsupported binary content types", async () => {
    const server = startServer(
      () => new Response("%PDF-1.7", { headers: { "content-type": "application/pdf" } }),
    );
    const direct = createDirectHttpPageAcquisition({
      pageContent: new PageContent(),
    });

    await expect(
      direct.acquire({ url: `http://127.0.0.1:${server.port}/binary` }),
    ).resolves.toMatchObject({ isError: true, contentType: "application/pdf" });
  });

  it("rejects oversized responses before buffering them", async () => {
    const oversized = "x".repeat(5 * 1024 * 1024 + 10);
    const server = startServer(
      () => new Response(oversized, { headers: { "content-type": "text/plain" } }),
    );
    const direct = createDirectHttpPageAcquisition({
      pageContent: new PageContent(),
    });
    const browser = jest.fn(async (): Promise<PageContentResult> => ({
      isError: true,
      error: "browser ran",
    }));
    const tool = createTool({ direct: direct.acquire.bind(direct), browser });

    await expect(
      tool.call("fetch", { url: `http://127.0.0.1:${server.port}/oversized`, mode: "auto" }),
    ).rejects.toThrow("response too large");
    expect(browser).not.toHaveBeenCalled();
  });

  it("cancels Content-Length oversized response bodies before signaling the size limit", async () => {
    const cancel = jest.fn(() => undefined);
    const body = new ReadableStream<Uint8Array>({ cancel });
    const direct = createDirectHttpPageAcquisition({
      pageContent: new PageContent(),
      fetch: mockFetch(
        async () =>
          new Response(body, {
            headers: {
              "content-length": String(5 * 1024 * 1024 + 1),
              "content-type": "text/plain",
            },
          }),
      ),
    });

    await expect(direct.acquire({ url: "https://example.com/oversized" })).rejects.toThrow(
      "response too large",
    );
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("falls back to simple extraction for large html pages", async () => {
    const html = [
      "<!doctype html><html><head><title>Large Page</title></head><body>",
      `<script>${"x".repeat(800_000)}</script>`,
      "<main><h1>Important content</h1><p>Readable fallback text.</p></main></body></html>",
    ].join("");
    const server = startServer(
      () => new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }),
    );
    const direct = createDirectHttpPageAcquisition({
      pageContent: new PageContent(),
    });

    await expect(
      direct.acquire({ url: `http://127.0.0.1:${server.port}/large`, format: "text" }),
    ).resolves.toMatchObject({
      isError: false,
      content: { title: "Large Page", text: expect.stringContaining("Important content") },
    });
  });
});

describe("page parsing", () => {
  const url = "https://example.com/page";
  const article = "<p>Some <b>words</b> to read</p>";
  const slowPage = `<title>Slow</title>${`<div>${article}</div>`.repeat(12_000)}`;

  it("gives the text of a page that parses too slowly, and stays responsive", async () => {
    const pages = new PageContent(createPageParser(60_000));
    // The next page also waits for a new worker to start, so only the slow page gets a short deadline.
    const setTimer = globalThis.setTimeout;
    let deadlines = 0;
    using _timers = spyOn(globalThis, "setTimeout").mockImplementation(
      Object.assign(
        (handler: () => void, delayMs?: number) =>
          setTimer(handler, delayMs === 60_000 && deadlines++ === 0 ? 1_500 : delayMs),
        setTimer,
      ),
    );
    let ticks = 0;
    const ticker = setInterval(() => ticks++, 10);
    const [slow, next] = await Promise.all([
      pages.parse(slowPage, url, { preprocessor: "readability" }),
      pages.parse(article, url, { preprocessor: "none" }),
    ]).finally(() => clearInterval(ticker));

    expect(ticks).toBeGreaterThan(20);
    expect(slow.title).toBe("Slow");
    expect(slow.markdown).toStartWith("Slow Some words to read Some words to read");
    expect(slow.markdown).toBe(slow.text);
    expect(next.markdown).toBe("Some **words** to read");
    expect(deadlines).toBe(2);
  }, 30_000);

  it("gives the text of a page that the parser rejects", async () => {
    const parsed = await new PageContent().parse(article, "no URL", { preprocessor: "none" });
    expect(parsed.markdown).toBe("Some words to read");
  });

  it("ends the parse of an aborted request", async () => {
    const pages = new PageContent(createPageParser(60_000));
    const controller = new AbortController();
    const dispatched = Promise.withResolvers<void>();
    const postMessage = Worker.prototype.postMessage;
    using _post = spyOn(Worker.prototype, "postMessage").mockImplementation(function (
      this: Worker,
      ...args: unknown[]
    ) {
      Reflect.apply(postMessage, this, args);
      dispatched.resolve();
    });
    using terminate = spyOn(Worker.prototype, "terminate");
    const parsing = pages.parse(slowPage, url, {
      preprocessor: "readability",
      signal: controller.signal,
    });
    await dispatched.promise;
    controller.abort(new Error("the caller left"));
    await expect(parsing).rejects.toThrow("the caller left");
    expect(terminate).toHaveBeenCalledTimes(1);
  });

  it("removes tags, scripts, and styles from text", () => {
    for (const [html, text] of [
      ["<p>one</p><SCRIPT src='a'>two()</script>three<br>four", "one three four"],
      ["one<style>a{}</STYLE>two<noscript>three</noscript> four", "one two four"],
      ["a <script>b</script > c</script> d", "a d"],
      ["a <scripts>b</script> c", "a b c"],
      ["a < b, <> and c > d", "a and c > d"],
      ["one <script>two", "one two"],
      ["one <p two", "one <p two"],
    ] as const)
      expect(simpleHtmlToText(html)).toBe(text);
  });

  it.each(["<", "<script>", "<script ", "<style>", "<noscript "])(
    "extracts text from a page of repeated %s in linear time",
    (unit) => {
      const startedAt = performance.now();
      simpleHtmlToText(unit.repeat(1_000_000 / unit.length));
      expect(performance.now() - startedAt).toBeLessThan(1_000);
    },
  );
});

describe("web tool mode orchestration", () => {
  it("maps expected acquisition failures to semantic errors", async () => {
    const tool = createTool({
      mode: "fetch",
      direct: async () => ({ isError: true, error: "upstream stopped", status: 408 }),
    });

    await expect(
      tool.call("fetch", { url: "https://example.com", mode: "fetch" }),
    ).resolves.toMatchObject({
      status: "error",
      error: { kind: "timeout", code: "web_timeout", retryable: true },
    });
  });

  it("auto returns direct markdown without extra fallbacks", async () => {
    const browser = jest.fn(async (): Promise<PageContentResult> => {
      throw new Error("browser fallback should not run");
    });
    const extract = jest.fn(async (): Promise<PageContentResult> => {
      throw new Error("extract fallback should not run");
    });
    const tool = createTool({
      direct: async () => ({ isError: false, content: content("# Hello") }),
      browser,
      extract,
    });

    await expect(
      toolValue(tool.call("fetch", { url: "https://example.com", mode: "auto" })),
    ).resolves.toMatchObject({
      isError: false,
      title: "Example",
      content: "# Hello",
    });
    expect(browser).not.toHaveBeenCalled();
    expect(extract).not.toHaveBeenCalled();
  });

  it("auto escalates from weak fetched html to strong browser rendering", async () => {
    const rendered =
      "Rendered article with useful details and enough substance to keep. It has several sentences and useful context for an agent.\n\nA second paragraph adds even more concrete information so the auto flow treats the rendered page as strong content.";
    const extract = jest.fn(async (): Promise<PageContentResult> => {
      throw new Error("extract fallback should not run");
    });
    const tool = createTool({
      direct: async () => ({
        isError: false,
        content: content("Loading...", { raw: '<div id="__next">Loading...</div>' }),
        rawHtml:
          '<html><body><div id="__next">Loading...</div><script>webpack</script></body></html>',
      }),
      browser: async () => ({
        isError: false,
        content: content(rendered, {
          title: "Rendered Example",
          raw: `<article><p>${rendered}</p></article>`,
        }),
        rawHtml: `<html><body><article><p>${rendered}</p></article></body></html>`,
      }),
      extract,
    });

    await expect(
      toolValue(tool.call("fetch", { url: "https://example.com", mode: "auto", format: "text" })),
    ).resolves.toMatchObject({
      isError: false,
      title: "Rendered Example",
      content: expect.stringContaining("Rendered article"),
    });
    expect(extract).not.toHaveBeenCalled();
  });

  it("auto escalates to a provider after weak browser rendering", async () => {
    const providers = [configuredProvider("exa")];
    const tool = createTool({
      providers,
      direct: async () => ({
        isError: false,
        content: content("Loading..."),
        rawHtml: '<html><body><div id="__next">Loading...</div></body></html>',
      }),
      browser: async () => ({
        isError: false,
        content: content("Sign in", { title: "Rendered Example" }),
        rawHtml: "<html><body><main>Sign in</main></body></html>",
      }),
      extract: async () => ({
        isError: false,
        content: content("Useful extracted content from the provider.", {
          title: "Extracted Example",
        }),
      }),
    });

    await expect(
      toolValue(tool.call("fetch", { url: "https://example.com", mode: "auto" })),
    ).resolves.toMatchObject({
      isError: false,
      title: "Extracted Example",
      content: "Useful extracted content from the provider.",
    });
  });

  it("auto prefers parsed browser content when provider extraction is unavailable", async () => {
    const rawHtml =
      '<html><body><main><img src="data:image/svg+xml;base64,abc"><p>Play the kana quiz and review your progress.</p></main></body></html>';
    const tool = createTool({
      direct: async () => ({
        isError: false,
        content: content("Loading..."),
        rawHtml: '<html><body><div id="__next">Loading...</div></body></html>',
      }),
      browser: async () => ({
        isError: false,
        content: content("Play the kana quiz and review your progress.", {
          title: "Rendered Example",
          markdown:
            "![icon](data:image/svg+xml;base64,abc)\n\nPlay the kana quiz and review your progress.",
        }),
        rawHtml,
      }),
    });

    await expect(
      toolValue(tool.call("fetch", { url: "https://example.com", mode: "auto" })),
    ).resolves.toMatchObject({
      isError: false,
      title: "Rendered Example",
      content: expect.stringContaining("Play the kana quiz"),
    });
  });

  const strongPage = "Useful sentence with many words. ".repeat(40);
  it.each([
    { page: "a strong page", rendered: strongPage, expected: strongPage },
    {
      page: "a page that a provider has",
      provided: "From the provider",
      expected: "From the provider",
    },
    { page: "a weak page", parses: 1, expected: "Everything on the page" },
    { page: "a weak page over the size limit", bytes: 750 * 1024, expected: "Sign in" },
  ])(
    "auto parses $page again only as the last resort",
    async ({ rendered = "Sign in", provided, bytes = 0, parses = 0, expected }) => {
      const parsePage = jest.fn(async () => content("Everything on the page"));
      const tool = createTool({
        providers: [configuredProvider("exa")],
        pageContent: new PageContent(parsePage),
        browser: async () => ({
          isError: false,
          content: content(rendered),
          rawHtml: `<body>${" ".repeat(bytes)}</body>`,
        }),
        extract: async () =>
          provided
            ? { isError: false, content: content(provided) }
            : { isError: true, error: "provider unavailable" },
      });

      await expect(
        toolValue(tool.call("fetch", { url: "https://example.com", mode: "auto" })),
      ).resolves.toMatchObject({ content: expected });
      expect(parsePage).toHaveBeenCalledTimes(parses);
    },
  );

  it("uses the configured mode when mode is omitted", async () => {
    const direct = jest.fn(async (): Promise<PageContentResult> => ({
      isError: false,
      content: content("direct"),
    }));
    const extract = jest.fn(async (): Promise<PageContentResult> => ({
      isError: false,
      content: content("Configured extract content", { title: "Configured Extract" }),
    }));
    const tool = createTool({
      mode: "extract",
      providers: [configuredProvider("exa")],
      direct,
      extract,
    });

    await expect(
      toolValue(tool.call("fetch", { url: "https://example.com" })),
    ).resolves.toMatchObject({
      isError: false,
      title: "Configured Extract",
      content: "Configured extract content",
    });
    expect(direct).not.toHaveBeenCalled();
  });

  it("provider-only returns provider errors without browser fallback", async () => {
    const browser = jest.fn(async (): Promise<PageContentResult> => ({
      isError: true,
      error: "browser fallback ran",
    }));
    const tool = createTool({
      providers: [configuredProvider("exa")],
      browser,
      extract: async () => ({ isError: true, error: "provider unavailable" }),
    });

    await expect(
      tool.call("fetch", { url: "https://example.com", mode: "provider-only" }),
    ).resolves.toMatchObject({
      status: "error",
      error: { kind: "unavailable", message: "provider unavailable" },
    });
    expect(browser).not.toHaveBeenCalled();
  });

  it("extract mode falls back to browser after provider failure", async () => {
    const tool = createTool({
      providers: [configuredProvider("exa")],
      extract: async () => ({ isError: true, error: "provider unavailable" }),
      browser: async () => ({
        isError: false,
        content: content("Browser fallback", { title: "Browser" }),
      }),
    });

    await expect(
      toolValue(tool.call("fetch", { url: "https://example.com", mode: "extract" })),
    ).resolves.toMatchObject({ isError: false, title: "Browser", content: "Browser fallback" });
  });
});

describe("web provider extraction", () => {
  it("preserves the terminal status category in an aggregated fallback failure", async () => {
    const tool = createTool({
      providers: [configuredProvider("tavily"), configuredProvider("exa")],
      extract: async (providerId) => {
        if (providerId === "tavily") {
          throw { message: "primary provider failed", response: { status: 503 } };
        }
        throw Object.assign(new Error("access blocked"), { status: 403 });
      },
    });

    await expect(
      tool.call("fetch", { url: "https://example.com", mode: "provider-only" }),
    ).resolves.toMatchObject({
      status: "error",
      error: {
        kind: "denied",
        code: "web_denied",
        message:
          "web.extract failed across fallback providers: tavily: primary provider failed | exa: access blocked",
      },
    });
  });

  it("falls through unsupported html providers to Firecrawl", async () => {
    const calls: string[] = [];
    const tool = createTool({
      providers: [configuredProvider("tavily"), configuredProvider("firecrawl")],
      extract: async (providerId) => {
        calls.push(providerId);
        return providerId === "tavily"
          ? { isError: true, error: "Tavily extract does not support format=html." }
          : {
              isError: false,
              content: content("Firecrawl HTML", {
                title: "Firecrawl HTML",
                raw: "<main>Firecrawl HTML</main>",
              }),
            };
      },
    });

    await expect(
      toolValue(
        tool.call("fetch", {
          url: "https://example.com",
          mode: "provider-only",
          format: "html",
        }),
      ),
    ).resolves.toMatchObject({
      isError: false,
      title: "Firecrawl HTML",
      content: "<main>Firecrawl HTML</main>",
    });
    expect(calls).toEqual(["tavily", "firecrawl"]);
  });

  it("maps Firecrawl scrape payloads for html extraction", async () => {
    const server = startServer(async (request) => {
      expect(request.method).toBe("POST");
      expect(request.headers.get("authorization")).toBe("Bearer firecrawl-test-key");
      const body = (await request.json()) as Record<string, unknown>;
      expect(body).toMatchObject({
        url: "https://example.com/article",
        formats: ["html"],
        timeout: 120_000,
      });
      return Response.json({
        success: true,
        data: {
          html: "<html><body><main>Rendered Firecrawl article</main></body></html>",
          metadata: {
            title: "Firecrawl Article",
            sourceURL: "https://example.com/final-article",
          },
        },
      });
    });
    const extractor = createProviderPageExtractor({
      getEnvironment: () => ({
        ...emptyEnvironment,
        firecrawl: {
          apiKey: "firecrawl-test-key",
          apiBaseUrl: `http://127.0.0.1:${server.port}`,
        },
      }),
      firecrawlPermits: new FirecrawlPermitPool("fetch"),
    });

    await expect(
      extractor.extract("firecrawl", {
        url: "https://example.com/article",
        format: "html",
      }),
    ).resolves.toMatchObject({
      isError: false,
      content: {
        url: "https://example.com/final-article",
        title: "Firecrawl Article",
        raw: "<html><body><main>Rendered Firecrawl article</main></body></html>",
      },
    });
  });

  it("maps Firecrawl markdown to plain text", async () => {
    const server = startServer(() =>
      Response.json({
        success: true,
        data: {
          markdown: "# Firecrawl Article\n\n[Useful link](https://example.com)\n\n- Bullet point",
          metadata: {
            title: "Firecrawl Text Article",
            sourceURL: "https://example.com/text-article",
          },
        },
      }),
    );
    const extractor = createProviderPageExtractor({
      getEnvironment: () => ({
        ...emptyEnvironment,
        firecrawl: {
          apiKey: "firecrawl-test-key",
          apiBaseUrl: `http://127.0.0.1:${server.port}`,
        },
      }),
      firecrawlPermits: new FirecrawlPermitPool("fetch"),
    });

    await expect(
      extractor.extract("firecrawl", {
        url: "https://example.com/article",
        format: "text",
      }),
    ).resolves.toMatchObject({
      isError: false,
      content: {
        url: "https://example.com/text-article",
        title: "Firecrawl Text Article",
        text: "Firecrawl Article Useful link Bullet point",
      },
    });
  });

  it("preserves provider source truncation in exact output slicing", async () => {
    const extracted = "x".repeat(50_000);
    const tool = createTool({
      providers: [configuredProvider("exa")],
      extract: async () => ({
        isError: false,
        sourceTruncated: true,
        content: content(extracted),
      }),
    });

    await expect(
      toolValue(
        tool.call("fetch", {
          url: "https://example.com",
          mode: "provider-only",
          maxCharacters: 60_000,
        }),
      ),
    ).resolves.toMatchObject({
      isError: false,
      length: 50_000,
      sourceTruncated: true,
    });
  });

  it("applies the Exa character budget and reports source truncation", async () => {
    const requestedBudgets: number[] = [];
    const extracted = "x".repeat(50_000);
    const extractor = new DefaultProviderPageExtractor({
      getEnvironment: () => ({ ...emptyEnvironment, exa: { apiKey: "exa-test-key" } }),
      firecrawlPermits: new FirecrawlPermitPool("fetch"),
      fetch,
      createTavilyClient: () => {
        throw new Error("Tavily client should not be created");
      },
      createExaClient: () =>
        ({
          getContents: async (_urls: string[], options: { text: { maxCharacters: number } }) => {
            requestedBudgets.push(options.text.maxCharacters);
            return {
              results: [{ url: "https://example.com", title: "Example", text: extracted }],
            };
          },
        }) as never,
    });

    await expect(
      extractor.extract("exa", {
        url: "https://example.com",
        startOffset: 20_000,
        maxCharacters: 60_000,
      }),
    ).resolves.toMatchObject({
      isError: false,
      sourceTruncated: true,
      content: { text: extracted },
    });
    expect(requestedBudgets).toEqual([50_000]);
  });

  it("applies timeout to Exa extraction", async () => {
    const extractor = new DefaultProviderPageExtractor({
      getEnvironment: () => ({ ...emptyEnvironment, exa: { apiKey: "exa-test-key" } }),
      firecrawlPermits: new FirecrawlPermitPool("fetch"),
      fetch,
      createTavilyClient: () => {
        throw new Error("Tavily client should not be created");
      },
      createExaClient: () =>
        ({
          getContents: async () => {
            // test-wait-justification: keeps the fake Exa request pending beyond the extraction timeout
            await Bun.sleep(50);
            return { results: [] };
          },
        }) as never,
    });

    await expect(
      extractor.extract("exa", { url: "https://example.com", timeout: 10 }),
    ).rejects.toThrow(/abort|timeout|timed out/i);
  });

  it("falls back on retriable extraction errors but not terminal errors", async () => {
    const calls: string[] = [];
    const providers = [configuredProvider("tavily"), configuredProvider("exa")];
    const retriable = createTool({
      providers,
      extract: async (providerId) => {
        calls.push(providerId);
        if (providerId === "tavily")
          throw new Error("credits exhausted for current billing period");
        return { isError: false, content: content("Recovered from fallback provider.") };
      },
    });
    await expect(
      toolValue(retriable.call("fetch", { url: "https://example.com", mode: "provider-only" })),
    ).resolves.toMatchObject({ isError: false, content: "Recovered from fallback provider." });
    expect(calls).toEqual(["tavily", "exa"]);

    calls.length = 0;
    const terminal = createTool({
      providers,
      extract: async (providerId) => {
        calls.push(providerId);
        throw new Error("401 unauthorized");
      },
    });
    await expect(
      terminal.call("fetch", { url: "https://example.com", mode: "provider-only" }),
    ).resolves.toMatchObject({
      status: "error",
      error: { kind: "denied", message: "401 unauthorized" },
    });
    expect(calls).toEqual(["tavily"]);
  });
});

describe("Firecrawl HTTP failure fallback", () => {
  const serverFailures: Array<[string, () => Response]> = [
    ["a non-JSON body", () => new Response("<html>upstream down</html>", { status: 502 })],
    ["an unexpected JSON body", () => Response.json("upstream down", { status: 502 })],
    ["a Firecrawl error body", () => Response.json({ success: false }, { status: 501 })],
  ];

  it.each(serverFailures)("retries search, then falls back, on %s", async (_name, respond) => {
    let firecrawlRequests = 0;
    const server = startServer(() => {
      firecrawlRequests += 1;
      return respond();
    });
    const results = [
      { url: "https://example.com", title: "Fallback", content: "Fallback result", score: null },
    ];
    const tool = createTool({
      providers: [
        new FirecrawlWebSearchProvider({
          apiKey: "firecrawl-test-key",
          apiBaseUrl: server.url.origin,
        }),
        configuredProvider("exa", async () => results),
      ],
    });

    await expect(toolValue(tool.call("search", { query: "fallback" }))).resolves.toEqual(results);
    expect(firecrawlRequests).toBe(2);
  });

  function createFirecrawlExtractTool(respond: () => Response) {
    const server = startServer(respond);
    const extractor = createProviderPageExtractor({
      getEnvironment: () => ({
        ...emptyEnvironment,
        firecrawl: { apiKey: "firecrawl-test-key", apiBaseUrl: server.url.origin },
      }),
      firecrawlPermits: new FirecrawlPermitPool("fetch"),
    });
    const calls: string[] = [];
    const tool = createTool({
      providers: [configuredProvider("firecrawl"), configuredProvider("exa")],
      extract: async (providerId, input, opts) => {
        calls.push(providerId);
        if (providerId === "firecrawl") return extractor.extract(providerId, input, opts);
        return { isError: false, content: content("Fallback page") };
      },
    });
    return { tool, calls };
  }

  it.each(serverFailures)("falls back from extraction on %s", async (_name, respond) => {
    const { tool, calls } = createFirecrawlExtractTool(respond);

    await expect(
      toolValue(tool.call("fetch", { url: "https://example.com", mode: "provider-only" })),
    ).resolves.toMatchObject({ isError: false, content: "Fallback page" });
    expect(calls).toEqual(["firecrawl", "exa"]);
  });

  it("does not fall back from extraction when Firecrawl denies the request", async () => {
    const { tool, calls } = createFirecrawlExtractTool(() =>
      Response.json({ success: false }, { status: 403 }),
    );

    await expect(
      tool.call("fetch", { url: "https://example.com", mode: "provider-only" }),
    ).resolves.toMatchObject({ status: "error", error: { kind: "denied", code: "web_denied" } });
    expect(calls).toEqual(["firecrawl"]);
  });

  it("stops extraction and browser fallback when the caller cancels during a 502", async () => {
    const caller = new AbortController();
    const calls: string[] = [];
    const tool = createTool({
      providers: [configuredProvider("firecrawl"), configuredProvider("exa")],
      extract: async (providerId) => {
        calls.push(providerId);
        caller.abort();
        return { isError: true, error: "Firecrawl scrape failed (502).", status: 502 };
      },
      browser: async () => {
        calls.push("browser");
        return { isError: false, content: content("Browser page") };
      },
    });

    await expect(
      tool.call(
        "fetch",
        { url: "https://example.com", mode: "extract" },
        { signal: caller.signal },
      ),
    ).resolves.toMatchObject({
      status: "error",
      error: { kind: "cancelled", code: "web_cancelled" },
    });
    expect(calls).toEqual(["firecrawl"]);
  });
});

describe("web search and permits", () => {
  it("preserves the terminal status category in an aggregated fallback failure", async () => {
    const tool = createTool({
      providers: [
        configuredProvider("tavily", async () => {
          throw { message: "primary provider failed", response: { status: 503 } };
        }),
        configuredProvider("exa", async () => {
          throw Object.assign(new Error("resource absent"), { status: 404 });
        }),
      ],
    });

    await expect(tool.call("search", { query: "fallback categories" })).resolves.toMatchObject({
      status: "error",
      error: {
        kind: "not_found",
        code: "web_not_found",
        message:
          "web.search failed across fallback providers: tavily: primary provider failed | exa: resource absent",
      },
    });
  });

  it("retries the same search provider before fallback on retriable errors", async () => {
    const calls: string[] = [];
    const fallback = configuredProvider("exa", async () => {
      calls.push("exa");
      return [
        {
          url: "https://example.com",
          title: "Example",
          content: "Recovered from fallback provider.",
          score: null,
        },
      ];
    });
    const retriable = createTool({
      providers: [
        configuredProvider("tavily", async () => {
          calls.push("tavily");
          throw new Error("credits exhausted for current billing period");
        }),
        fallback,
      ],
    });
    await expect(
      toolValue(retriable.call("search", { query: "fallback test" })),
    ).resolves.toHaveLength(1);
    expect(calls).toEqual(["tavily", "tavily", "exa"]);

    calls.length = 0;
    const terminal = createTool({
      providers: [
        configuredProvider("tavily", async () => {
          calls.push("tavily");
          throw new Error("401 unauthorized");
        }),
        fallback,
      ],
    });
    await expect(terminal.call("search", { query: "no retry" })).resolves.toMatchObject({
      status: "error",
      error: { kind: "denied", message: "401 unauthorized" },
    });
    expect(calls).toEqual(["tavily"]);
  });

  it("gives each provider two independent 10-second attempts", async () => {
    jest.useFakeTimers({ now: 0 });
    const providerIds = ["firecrawl", "exa", "tavily"];
    const starts = Array.from({ length: 6 }, () => Promise.withResolvers<AbortSignal>());
    const calls: string[] = [];
    const tool = createTool({
      providers: providerIds.map((id) =>
        configuredProvider(id, async (_input, options) => {
          const start = starts[calls.length]!;
          calls.push(id);
          start.resolve(options!.signal!);
          return new Promise((_, reject) => {
            if (id !== "firecrawl") {
              options?.signal?.addEventListener(
                "abort",
                () => reject(new Error("401 unauthorized")),
                { once: true },
              );
            }
          });
        }),
      ),
    });

    const pending = tool.call("search", { query: "stall each provider" });
    for (const start of starts) {
      const attemptSignal = await start.promise;
      jest.advanceTimersByTime(9_999);
      expect(attemptSignal.aborted).toBe(false);
      jest.advanceTimersByTime(1);
      expect(attemptSignal.aborted).toBe(true);
    }

    expect(calls).toEqual(["firecrawl", "firecrawl", "exa", "exa", "tavily", "tavily"]);
    await expect(pending).resolves.toMatchObject({
      status: "error",
      error: { kind: "timeout", code: "web_timeout" },
    });
  });

  it("stops retry and fallback when the caller cancels an active provider", async () => {
    const caller = new AbortController();
    const started = Promise.withResolvers<AbortSignal>();
    const calls: string[] = [];
    const tool = createTool({
      providers: [
        configuredProvider("firecrawl", async (_input, options) => {
          calls.push("firecrawl");
          started.resolve(options!.signal!);
          return new Promise(() => {});
        }),
        configuredProvider("exa", async () => {
          calls.push("exa");
          return [];
        }),
      ],
    });

    const pending = tool.call("search", { query: "cancel search" }, { signal: caller.signal });
    const attemptSignal = await started.promise;
    caller.abort();

    expect(attemptSignal.aborted).toBe(true);
    await expect(pending).resolves.toMatchObject({
      status: "error",
      error: { kind: "cancelled", code: "web_cancelled" },
    });
    expect(calls).toEqual(["firecrawl"]);
  });

  it("returns cancellation when the caller aborts as the Firecrawl permit is released", async () => {
    const caller = new AbortController();
    const searchPermits = new FirecrawlPermitPool("search");
    const acquire = searchPermits.acquire.bind(searchPermits);
    searchPermits.acquire = async (signal) =>
      (await acquire(signal)).map((permit) => ({
        release() {
          permit.release();
          caller.abort();
        },
      }));
    const search = jest.fn(async () => {
      throw Object.assign(new Error("Service unavailable"), { status: 503 });
    });
    const tool = createTool({
      searchPermits,
      providers: [configuredProvider("firecrawl", search)],
    });

    await expect(
      tool.call("search", { query: "cancel during permit release" }, { signal: caller.signal }),
    ).resolves.toMatchObject({
      status: "error",
      error: { kind: "cancelled", code: "web_cancelled", retryable: false },
    });
    expect(search).toHaveBeenCalledTimes(1);
  });

  it("queues Firecrawl searches and falls back when queue TTL expires", async () => {
    jest.useFakeTimers({ now: 0 });
    const pool = new FirecrawlPermitPool("search");
    pool.configure({ maxConcurrency: 2, queueTtlMs: 3_000 });
    const twoStarted = Promise.withResolvers<void>();
    const releaseActive = Promise.withResolvers<void>();
    const thirdAcquireStarted = Promise.withResolvers<void>();
    let firecrawlCalls = 0;
    let acquisitions = 0;
    const acquire = pool.acquire.bind(pool);
    pool.acquire = (signal) => {
      acquisitions += 1;
      if (acquisitions === 3) thirdAcquireStarted.resolve();
      return acquire(signal);
    };
    const tool = createTool({
      searchPermits: pool,
      firecrawlPolicy: { maxConcurrency: 2, queueTtlMs: 3_000 },
      providers: [
        configuredProvider("firecrawl", async () => {
          firecrawlCalls += 1;
          if (firecrawlCalls === 2) twoStarted.resolve();
          await releaseActive.promise;
          return [];
        }),
        configuredProvider("exa", async () => [
          {
            url: "https://example.com",
            title: "Fallback",
            content: "Search fallback",
            score: null,
          },
        ]),
      ],
    });

    const first = toolValue(tool.call("search", { query: "first" }));
    const second = toolValue(tool.call("search", { query: "second" }));
    await twoStarted.promise;
    const third = toolValue(tool.call("search", { query: "third" }));
    await thirdAcquireStarted.promise;
    jest.advanceTimersByTime(3_000);
    await expect(third).resolves.toEqual([
      { url: "https://example.com", title: "Fallback", content: "Search fallback", score: null },
    ]);
    expect(firecrawlCalls).toBe(2);
    releaseActive.resolve();
    await Promise.all([first, second]);
  });

  it("does not invoke providers for an aborted Firecrawl search waiter", async () => {
    const pool = new FirecrawlPermitPool("search");
    pool.configure({ maxConcurrency: 1, queueTtlMs: 60_000 });
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    let firecrawlCalls = 0;
    let fallbackCalls = 0;
    const tool = createTool({
      searchPermits: pool,
      firecrawlPolicy: { maxConcurrency: 1, queueTtlMs: 60_000 },
      providers: [
        configuredProvider("firecrawl", async () => {
          firecrawlCalls += 1;
          firstStarted.resolve();
          await releaseFirst.promise;
          return [];
        }),
        configuredProvider("exa", async () => {
          fallbackCalls += 1;
          return [];
        }),
      ],
    });

    const first = toolValue(tool.call("search", { query: "first" }));
    await firstStarted.promise;
    const controller = new AbortController();
    const second = tool.call("search", { query: "second" }, { signal: controller.signal });
    controller.abort();
    await expect(second).resolves.toMatchObject({
      status: "error",
      error: { kind: "cancelled", message: expect.stringMatching(/aborted/i) },
    });
    expect(firecrawlCalls).toBe(1);
    expect(fallbackCalls).toBe(0);
    releaseFirst.resolve();
    await first;
  });

  it("falls back after a Firecrawl fetch queue timeout", async () => {
    jest.useFakeTimers({ now: 0 });
    const pool = new FirecrawlPermitPool("fetch");
    pool.configure({ maxConcurrency: 1, queueTtlMs: 3_000 });
    const active = (await pool.acquire()).unwrap();
    const acquireStarted = Promise.withResolvers<void>();
    const acquire = pool.acquire.bind(pool);
    pool.acquire = (signal) => {
      acquireStarted.resolve();
      return acquire(signal);
    };
    const extractor = createProviderPageExtractor({
      getEnvironment: () => ({
        ...emptyEnvironment,
        firecrawl: { apiKey: "firecrawl-test-key" },
      }),
      firecrawlPermits: pool,
    });
    const calls: string[] = [];
    const tool = createTool({
      fetchPermits: pool,
      firecrawlPolicy: { maxConcurrency: 1, queueTtlMs: 3_000 },
      providers: [configuredProvider("firecrawl"), configuredProvider("exa")],
      extract: async (providerId, input, opts) => {
        calls.push(providerId);
        if (providerId === "firecrawl") return extractor.extract(providerId, input, opts);
        return { isError: false, content: content("Fetch fallback", { title: "Fallback" }) };
      },
    });

    const pending = toolValue(
      tool.call("fetch", {
        url: "https://example.com",
        mode: "provider-only",
      }),
    );
    await acquireStarted.promise;
    jest.advanceTimersByTime(3_000);
    await expect(pending).resolves.toMatchObject({
      isError: false,
      title: "Fallback",
      content: "Fetch fallback",
    });
    expect(calls).toEqual(["firecrawl", "exa"]);
    active.release();
  });

  it("does not enter browser fallback for an aborted Firecrawl fetch waiter", async () => {
    const pool = new FirecrawlPermitPool("fetch");
    pool.configure({ maxConcurrency: 1, queueTtlMs: 3_000 });
    const active = (await pool.acquire()).unwrap();
    const acquireStarted = Promise.withResolvers<void>();
    const acquire = pool.acquire.bind(pool);
    pool.acquire = (signal) => {
      acquireStarted.resolve();
      return acquire(signal);
    };
    const extractor = createProviderPageExtractor({
      getEnvironment: () => ({
        ...emptyEnvironment,
        firecrawl: { apiKey: "firecrawl-test-key" },
      }),
      firecrawlPermits: pool,
    });
    const browser = jest.fn(async (): Promise<PageContentResult> => ({
      isError: true,
      error: "browser ran",
    }));
    const tool = createTool({
      fetchPermits: pool,
      firecrawlPolicy: { maxConcurrency: 1, queueTtlMs: 3_000 },
      providers: [configuredProvider("firecrawl")],
      browser,
      extract: (providerId, input, opts) => extractor.extract(providerId, input, opts),
    });
    const controller = new AbortController();
    const pending = tool.call(
      "fetch",
      { url: "https://example.com", mode: "extract" },
      { signal: controller.signal },
    );
    await acquireStarted.promise;
    controller.abort();

    await expect(pending).resolves.toMatchObject({
      status: "error",
      error: { kind: "cancelled", message: expect.stringMatching(/aborted/i) },
    });
    expect(browser).not.toHaveBeenCalled();
    active.release();
  });

  it("preserves active Firecrawl policy when config refresh fails", async () => {
    const fetchPool = new FirecrawlPermitPool("fetch");
    fetchPool.configure({ maxConcurrency: 1, queueTtlMs: 3_000 });
    const active = (await fetchPool.acquire()).unwrap();
    let queuedAdmitted = false;
    const queued = fetchPool.acquire().then((result) =>
      result.match({
        ok: (permit) => {
          queuedAdmitted = true;
          return permit;
        },
        err: (error) => {
          throw new Error(error.message);
        },
      }),
    );
    const tool = createTool({
      fetchPermits: fetchPool,
      loadWebToolConfig: async () => {
        throw new Error("config unavailable");
      },
    });

    await tool.call("fetch", { url: "https://example.com", mode: "fetch" });
    await Promise.resolve();
    expect(queuedAdmitted).toBe(false);
    active.release();
    const admitted = await queued;
    admitted.release();
  });

  it("creates browser and provider state per Web while sharing injected permit pools", () => {
    const browsers: BrowserPageAcquisition[] = [];
    const extractors: ProviderPageExtractor[] = [];
    const observedPools: FirecrawlPermitPool[] = [];
    const sharedFetchPermits = new FirecrawlPermitPool("fetch");
    const dependencies: WebDependencies = {
      ...baseWebDependencies,
      firecrawlFetchPermits: sharedFetchPermits,
      createBrowserPageAcquisition: () => {
        const browser = {
          acquire: async (): Promise<PageContentResult> => ({ isError: true, error: "unused" }),
          destroy: async () => {},
        };
        browsers.push(browser);
        return browser;
      },
      createProviderPageExtractor: ({ firecrawlPermits }) => {
        const extractor = {
          extract: async (): Promise<PageContentResult> => ({ isError: true, error: "unused" }),
        };
        observedPools.push(firecrawlPermits);
        extractors.push(extractor);
        return extractor;
      },
    };

    new Web(dependencies);
    new Web(dependencies);
    expect(browsers).toHaveLength(2);
    expect(browsers[0]).not.toBe(browsers[1]);
    expect(extractors).toHaveLength(2);
    expect(extractors[0]).not.toBe(extractors[1]);
    expect(observedPools).toEqual([sharedFetchPermits, sharedFetchPermits]);
  });
});

describe("restricted fetch addresses", () => {
  const restricted = { context: { safetyMode: "restricted" as const } };
  const publicAddress: WebDependencies["resolvePublicAddress"] = async () =>
    Result.ok({ address: "93.184.215.14", family: 4 });
  const page = (text: string): PageContentResult => ({
    isError: false,
    content: { url: "https://example.com", title: "Page", markdown: text, text, raw: text },
  });

  it("denies private hosts in every mode before acquiring anything", async () => {
    const acquired: string[] = [];
    const acquire = async ({ url }: { url: string }): Promise<PageContentResult> => {
      acquired.push(url);
      return page("private");
    };
    const web = createTool({ direct: acquire, browser: acquire });
    for (const mode of ["auto", "fetch", "browser", "extract", "provider-only"])
      for (const url of ["http://127.0.0.1:8080/", "http://[::1]/", "http://169.254.169.254/"]) {
        const result = await web.call("fetch", { url, mode }, restricted);
        expect(result.match({ ok: () => "ok", err: (error) => error.kind })).toBe("denied");
      }
    expect(acquired).toEqual([]);
  });

  it("reports an aborted address check as cancelled", async () => {
    const web = createTool();
    const result = await web.call(
      "fetch",
      { url: "https://example.com" },
      { ...restricted, signal: AbortSignal.abort() },
    );
    expect(result.match({ ok: () => "ok", err: (error) => error.kind })).toBe("cancelled");
  });

  it("keeps private hosts reachable for trusted requests", async () => {
    const web = createTool({ mode: "fetch", direct: async () => page("intranet") });
    const result = await web.call(
      "fetch",
      { url: "http://127.0.0.1:8080/" },
      { context: { safetyMode: "trusted" } },
    );
    expect(result.isOk()).toBe(true);
  });

  it("never starts the browser for a public page", async () => {
    let browsed = 0;
    for (const mode of ["auto", "browser", "extract"] as const) {
      const web = createTool({
        mode,
        resolvePublicAddress: publicAddress,
        direct: async (_input, opts) => {
          expect(opts?.publicOnly).toBe(true);
          return { ...page("Loading"), rawHtml: '<div id="root"></div>' };
        },
        browser: async () => {
          browsed += 1;
          return page("browser");
        },
      });
      await web.call("fetch", { url: "https://example.com" }, restricted);
    }
    expect(browsed).toBe(0);
  });

  it("rejects encoded, unsupported and stalled bodies", async () => {
    const closed = Promise.withResolvers<void>();
    using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        if (new URL(request.url).pathname === "/gzip")
          return new Response(Bun.gzipSync("hello"), {
            headers: { "content-encoding": "gzip", "content-type": "text/plain" },
          });
        const binary = new URL(request.url).pathname === "/binary";
        if (binary)
          request.signal.addEventListener("abort", () => closed.resolve(), { once: true });
        const body = new ReadableStream({ start: (c) => c.enqueue(new Uint8Array(1024)) });
        return new Response(body, {
          headers: { "content-type": binary ? "application/octet-stream" : "text/plain" },
        });
      },
    });
    const direct = createDirectHttpPageAcquisition({
      pageContent: new PageContent(),
      fetchPublic: (href, init) =>
        fetchPublicUrl(href, init, async () => Result.ok({ address: "127.0.0.1", family: 4 })),
    });
    const acquire = (path: string) =>
      direct.acquire(
        { url: `http://one.example:${server.port}${path}`, timeout: path === "/slow" ? 100 : 5000 },
        { publicOnly: true },
      );
    expect((await acquire("/gzip")).isError).toBe(true);
    expect((await acquire("/binary")).isError).toBe(true);
    await closed.promise;
    expect(await acquire("/slow")).toEqual({ isError: true, error: "timeout fetching page" });
  });

  it("checks the address of every redirect and connects to the checked address", async () => {
    const requests: string[] = [];
    using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const url = new URL(request.url);
        requests.push(`${request.headers.get("host")}${url.pathname}`);
        if (url.pathname === "/private") return new Response("secret");
        if (url.pathname === "/page") return new Response("public page");
        const host = url.pathname === "/to-page" ? "two.example" : "private.example";
        const target = url.pathname === "/to-page" ? "/page" : "/private";
        return Response.redirect(`http://${host}:${url.port}${target}`);
      },
    });
    const resolveAddress: typeof resolvePublicAddress = async (url, signal) =>
      url.hostname === "private.example"
        ? resolvePublicAddress(new URL("http://127.0.0.1"), signal)
        : Result.ok({ address: "127.0.0.1", family: 4 });
    const fetchFrom = (path: string) =>
      fetchPublicUrl(
        `http://one.example:${server.port}${path}`,
        { accept: "text/plain", signal: AbortSignal.timeout(5000) },
        resolveAddress,
      );
    const followed = await fetchFrom("/to-page");
    expect(await followed.unwrap().text()).toBe("public page");
    expect((await fetchFrom("/to-private")).isErr()).toBe(true);
    expect(requests).toEqual([
      `one.example:${server.port}/to-page`,
      `two.example:${server.port}/page`,
      `one.example:${server.port}/to-private`,
    ]);
  });
});

describe("fetch URL protocols", () => {
  it("rejects non-HTTP URLs before any acquisition in every mode", async () => {
    const web = new Web(baseWebDependencies);
    for (const mode of ["auto", "fetch", "browser", "extract", "provider-only"]) {
      for (const url of [
        "file:///etc/passwd",
        "data:text/plain,hello",
        "javascript:alert(1)",
        "ftp://example.com",
      ]) {
        const result = await web.call(
          "fetch",
          { url, mode },
          { context: { safetyMode: "restricted" } },
        );
        expect(result.isErr()).toBe(true);
      }
    }
  });
});
