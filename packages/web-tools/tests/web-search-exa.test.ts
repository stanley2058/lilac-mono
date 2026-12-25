import { afterEach, describe, expect, it } from "bun:test";

import {
  ExaWebSearchProvider,
  FirecrawlWebSearchProvider,
  TavilyWebSearchProvider,
  resolveWebSearchProvider,
  type WebSearchProvider,
  webSearchInputSchema,
} from "../src/web-search";
import { captureServer, stopCaptureServers } from "./helpers/capture-server";

afterEach(stopCaptureServers);

describe("web-search (exa)", () => {
  it("resolveWebSearchProvider keeps configured fallback order", () => {
    const exa = new ExaWebSearchProvider({ apiKey: "exa" });
    const tavily = new TavilyWebSearchProvider({ apiKey: "tavily" });

    const resolved = resolveWebSearchProvider({
      requested: ["tavily", "exa"],
      providers: [exa, tavily],
    });

    expect(resolved.providers.map((provider) => provider.id)).toEqual(["tavily", "exa"]);
    expect(resolved.error).toBeNull();
    expect(resolved.warning).toBeNull();
  });

  it("resolveWebSearchProvider drops unconfigured providers and keeps configured fallbacks", () => {
    const exa = new ExaWebSearchProvider({});
    const tavily = new TavilyWebSearchProvider({ apiKey: "tavily" });

    const resolved = resolveWebSearchProvider({
      requested: ["exa", "tavily"],
      providers: [exa, tavily],
    });

    expect(resolved.providers.map((provider) => provider.id)).toEqual(["tavily"]);
    expect(resolved.error).toBeNull();
    expect(resolved.warning).toBe(
      "web.search providers 'exa' are not configured; using configured fallback order: tavily.",
    );
  });

  it("resolveWebSearchProvider returns a clear missing-config error when no provider is configured", () => {
    const exa = new ExaWebSearchProvider({});
    const tavily = new TavilyWebSearchProvider({});

    const resolved = resolveWebSearchProvider({
      requested: "exa",
      providers: [exa, tavily],
    });

    expect(resolved.providers).toEqual([]);
    expect(resolved.error).toBe(
      "web.search is unavailable: EXA_API_KEY is not configured (set env var EXA_API_KEY).",
    );
    expect(resolved.warning).toBeNull();
  });

  it("resolveWebSearchProvider returns a Firecrawl missing-config error", () => {
    const firecrawl = new FirecrawlWebSearchProvider({});

    const resolved = resolveWebSearchProvider({
      requested: "firecrawl",
      providers: [firecrawl],
    });

    expect(resolved.providers).toEqual([]);
    expect(resolved.error).toBe(
      "web.search is unavailable: FIRECRAWL_API_KEY is not configured (set env var FIRECRAWL_API_KEY).",
    );
    expect(resolved.warning).toBeNull();
  });

  it("resolveWebSearchProvider rejects unknown provider ids", () => {
    const exa = new ExaWebSearchProvider({ apiKey: "exa" });
    const tavily = new TavilyWebSearchProvider({ apiKey: "tavily" });

    const resolved = resolveWebSearchProvider({
      requested: "duckduckgo",
      providers: [exa, tavily],
    });

    expect(resolved.providers).toEqual([]);
    expect(resolved.error).toBe(
      "web.search is unavailable: unknown provider 'duckduckgo'. Registered: exa, tavily.",
    );
    expect(resolved.warning).toBeNull();
  });

  it("resolveWebSearchProvider supports registered custom providers", () => {
    const custom: WebSearchProvider = {
      id: "MyProvider",
      isConfigured: () => true,
      search: async () => [],
    };

    const resolved = resolveWebSearchProvider({
      requested: "myprovider",
      providers: [custom],
    });

    expect(resolved.providers.map((provider) => provider.id)).toEqual(["MyProvider"]);
    expect(resolved.error).toBeNull();
    expect(resolved.warning).toBeNull();
  });

  it("clamps maxResults in schema for all providers", () => {
    expect(webSearchInputSchema.parse({ query: "x", maxResults: 0 }).maxResults).toBe(1);
    expect(webSearchInputSchema.parse({ query: "x", maxResults: -5 }).maxResults).toBe(1);
    expect(webSearchInputSchema.parse({ query: "x", maxResults: 999.9 }).maxResults).toBe(100);
    expect(webSearchInputSchema.parse({ query: "x", maxResults: 3.9 }).maxResults).toBe(3);
  });

  it("sends the expected Exa request payload (clamp + topic + searchDepth + date filters)", async () => {
    const { baseUrl, requests } = captureServer({
      results: [
        {
          url: "https://example.com",
          title: "Example",
          highlights: [" highlight "],
          score: 0.25,
        },
      ],
    });
    const provider = new ExaWebSearchProvider({
      apiKey: "exa-test-key",
      baseUrl: `${baseUrl}/`,
    });

    const results = await provider.search(
      webSearchInputSchema.parse({
        query: "hello",
        topic: "finance",
        searchDepth: "deep",
        maxResults: 999.9,
        startDate: "2020-01-01",
        endDate: "2020-01-31",
      }),
    );

    expect(results).toEqual([
      {
        url: "https://example.com",
        title: "Example",
        content: "highlight",
        score: 0.25,
      },
    ]);
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    // baseUrl normalization should avoid "//search".
    expect(req.pathname).toBe("/search");
    expect(req.method).toBe("POST");
    expect(req.headers.get("x-api-key")).toBe("exa-test-key");
    expect(req.body).toMatchObject({
      query: "hello",
      type: "deep",
      // clampInt(Math.trunc(999.9), 1, 100)
      numResults: 100,
      category: "financial report",
      startPublishedDate: "2020-01-01",
      endPublishedDate: "2020-01-31",
      contents: {
        highlights: { query: "hello", maxCharacters: 4000 },
        // exa-js forwards a much larger full-text cap than the highlight budget.
        text: { maxCharacters: 200000 },
      },
    });
    expect(req.body).not.toHaveProperty("contents.summary");
  });

  it("maps search depths to Exa auto, fast, and instant modes", async () => {
    const { baseUrl, requests } = captureServer({ results: [] });
    const provider = new ExaWebSearchProvider({ apiKey: "exa-test-key", baseUrl });

    for (const searchDepth of ["auto", "fast", "instant"]) {
      await provider.search(webSearchInputSchema.parse({ query: "hello", searchDepth }));
    }

    expect(requests.map(({ body }) => body)).toMatchObject([
      { type: "auto" },
      { type: "fast" },
      { type: "instant" },
    ]);
  });

  it("maps Exa search tiers to Tavily search depths and clamps max results to 20", async () => {
    const { baseUrl, requests } = captureServer({
      query: "hello",
      results: [
        {
          url: "https://example.com",
          title: "Example",
          content: "snippet",
          score: 0.5,
        },
      ],
      images: [],
      responseTime: 0.01,
      requestId: "req_123",
    });
    const provider = new TavilyWebSearchProvider({
      apiKey: "tavily-test-key",
      apiBaseUrl: baseUrl,
    });

    const results = await provider.search(
      webSearchInputSchema.parse({ query: "hello", searchDepth: "instant", maxResults: 999.9 }),
    );

    expect(results).toEqual([
      {
        url: "https://example.com",
        title: "Example",
        content: "snippet",
        score: 0.5,
      },
    ]);
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.pathname).toBe("/search");
    expect(req.method).toBe("POST");
    expect(req.body).toMatchObject({ search_depth: "ultra-fast", max_results: 20 });
  });

  it("maps Exa results into stable WebSearchResult content snippets", async () => {
    const { baseUrl } = captureServer({
      results: [
        {
          url: "https://a.com",
          title: "A",
          highlights: [" first ", "", "second"],
          score: 1,
        },
        {
          url: "https://b.com",
          title: "",
          summary: "  b summary  ",
          score: "bad",
        },
        {
          url: "https://c.com",
          title: "C",
          text: `  ${"x".repeat(2500)}  `,
        },
        {
          url: "https://d.com",
          title: "D",
        },
      ],
    });
    const provider = new ExaWebSearchProvider({ apiKey: "exa-test-key", baseUrl });

    expect(await provider.search(webSearchInputSchema.parse({ query: "hello" }))).toEqual([
      { url: "https://a.com", title: "A", content: "first [...] second", score: 1 },
      { url: "https://b.com", title: "https://b.com", content: "b summary", score: null },
      { url: "https://c.com", title: "C", content: "x".repeat(2000), score: null },
      { url: "https://d.com", title: "D", content: "", score: null },
    ]);
  });
});
