import { afterEach, describe, expect, it } from "bun:test";

import { FirecrawlWebSearchProvider, webSearchInputSchema } from "../src/web-search";
import { captureServer, stopCaptureServers } from "./helpers/capture-server";

afterEach(stopCaptureServers);

describe("web-search (firecrawl)", () => {
  it("sends the expected Firecrawl request payload", async () => {
    const { baseUrl, requests } = captureServer({ success: true, data: { news: [] } });
    const provider = new FirecrawlWebSearchProvider({
      apiKey: "firecrawl-test-key",
      apiBaseUrl: `${baseUrl}/`,
    });

    await provider.search(
      webSearchInputSchema.parse({
        query: "firecrawl",
        topic: "news",
        maxResults: 999,
        timeRange: "w",
      }),
    );

    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request.pathname).toBe("/v2/search");
    expect(request.headers.get("authorization")).toBe("Bearer firecrawl-test-key");
    expect(request.body).toMatchObject({
      query: "firecrawl",
      limit: 20,
      sources: ["news"],
      tbs: "qdr:w",
    });
  });

  it("normalizes Firecrawl search responses with scraped content", async () => {
    const { baseUrl } = captureServer({
      success: true,
      data: [
        {
          sourceURL: "https://example.com/post",
          markdown: "# Example\n\nUseful content.",
          description: "Short description",
          metadata: {
            title: "Example title",
          },
          score: 0.75,
        },
      ],
    });
    const provider = new FirecrawlWebSearchProvider({
      apiKey: "firecrawl-test-key",
      apiBaseUrl: baseUrl,
    });

    await expect(
      provider.search(webSearchInputSchema.parse({ query: "example" })),
    ).resolves.toEqual([
      {
        url: "https://example.com/post",
        title: "Example title",
        content: "# Example\n\nUseful content.",
        score: 0.75,
      },
    ]);
  });

  it("does not expose provider response payloads in HTTP failures", async () => {
    const { baseUrl } = captureServer(
      { success: false, error: "provider-secret-value" },
      { status: 429, statusText: "Too Many Requests" },
    );
    const provider = new FirecrawlWebSearchProvider({
      apiKey: "firecrawl-test-key",
      apiBaseUrl: baseUrl,
    });

    const failed = provider.search(webSearchInputSchema.parse({ query: "example" }));
    await expect(failed).rejects.toThrow("Firecrawl search failed (429): Too Many Requests");
    await expect(failed).rejects.not.toThrow("provider-secret-value");
  });
});
