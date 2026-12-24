import { describe, expect, spyOn, test } from "bun:test";
import { Result } from "better-result";
import {
  isPublicLinkAddress,
  linkPreviewUrl,
  readPublicPage,
  resolveLinkPreview,
} from "../src/link-preview";
import { parseLinkPreview } from "../src/link-preview-parser";
import { PublicResourceFailure } from "@stanley2058/lilac-utils/public-resource";
import { createLinkPreviewParser } from "../src/link-preview-worker-client";

describe("link previews", () => {
  test("Metascraper extracts metadata, entities, and declared PNG/SVG icons", async () => {
    const preview = await parseLinkPreview(
      `<title>Fallback</title>
      <meta property="og:title" content="A &amp; B">
      <meta property="og:description" content="A useful description of this page.">
      <meta property="og:image" content="/share.png">
      <link rel="icon" href="/favicon.png">`,
      "https://example.com/page",
    );
    expect(preview).toEqual({
      title: "A & B",
      description: "A useful description of this page.",
      image: "https://example.com/share.png",
      icon: "https://example.com/favicon.png",
    });
    expect(
      (
        await parseLinkPreview(
          '<title>Lilac</title><link rel="icon" type="image/svg+xml" href="/assets/logo-hash.svg">',
          "https://lilac.example.com/",
        )
      ).icon,
    ).toBe("https://lilac.example.com/assets/logo-hash.svg");
  });
  test("uses HTML title and description without requiring an image", async () => {
    expect(
      await parseLinkPreview(
        '<title>Plain page</title><meta name="description" content="Just a plain page.">',
        "https://example.com/a",
      ),
    ).toEqual({
      title: "Plain page",
      description: "Just a plain page.",
      image: undefined,
      icon: "https://example.com/favicon.ico",
    });
  });
  test("resolves icons against the page base and ignores executable URLs", async () => {
    const preview = await parseLinkPreview(
      '<base href="https://cdn.example.com/assets/"><link rel="icon" href="javascript:alert(1)"><link rel="icon" href="logo.svg"><meta property="og:image" content="data:text/html,bad">',
      "https://example.com",
    );
    expect(preview.icon).toBe("https://cdn.example.com/assets/logo.svg");
    expect(preview.image).toBeUndefined();
    for (const url of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "https://user:secret@example.com",
      "not a url",
    ])
      expect(linkPreviewUrl(url)).toBeUndefined();
    expect(linkPreviewUrl("https://example.com/page?q=1#part")?.href).toBe(
      "https://example.com/page?q=1",
    );
  });
  test("rejects private, mapped, reserved, and non-address destinations", () => {
    for (const ip of [
      "127.0.0.1",
      "10.2.3.4",
      "172.16.1.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "198.18.0.1",
      "224.0.0.1",
      "::1",
      "::ffff:127.0.0.1",
      "fc00::1",
      "fe80::1",
      "2001:db8::1",
      "2002:7f00:1::",
      "localhost",
    ])
      expect(isPublicLinkAddress(ip)).toBe(false);
    for (const ip of ["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"])
      expect(isPublicLinkAddress(ip)).toBe(true);
  });
  test("never connects to local servers", async () => {
    let requests = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        requests++;
        return new Response("private");
      },
    });
    const result = await readPublicPage(new URL(server.url), AbortSignal.timeout(1000));
    expect(result.isErr()).toBe(true);
    expect(requests).toBe(0);
    await server.stop(true);
  });
  test("resolves relative redirects and metadata against the final page", async () => {
    const visited: string[] = [];
    const result = await resolveLinkPreview("https://example.com/start", undefined, async (url) => {
      visited.push(url.href);
      if (visited.length === 1) return Result.ok({ html: "", location: "/news/page" });
      return Result.ok({ html: '<title>News</title><link rel="icon" href="logo.png">' });
    });
    expect(visited).toEqual(["https://example.com/start", "https://example.com/news/page"]);
    expect(result.icon).toBe("https://example.com/news/logo.png");
  });
  test("reads an X post from its oEmbed reply, also after a redirect", async () => {
    const reads: string[] = [];
    const preview = await resolveLinkPreview("https://short.example/a", undefined, (url, signal) =>
      readPublicPage(url, signal, async (target, _signal, kind) => {
        reads.push(`${kind} ${target.href}`);
        if (kind === "page")
          return Result.ok({
            bytes: Buffer.alloc(0),
            mediaType: "text/html",
            location: "https://twitter.com/ada/status/42?s=20",
          });
        return Result.ok({
          bytes: Buffer.from(
            JSON.stringify({
              author_name: 'Ada "A" <L>',
              author_url: "https://x.com/ada",
              html: '<blockquote><p lang="en">a &lt; b &amp; "c"<br><br>see <a href="https://t.co/1">@lilac</a> <a href="https://t.co/2">pic.twitter.com/Ab1</a></p>&mdash; Ada</blockquote>',
            }),
          ),
          mediaType: "application/json",
        });
      }),
    );
    expect(reads).toEqual([
      "page https://short.example/a",
      "json https://publish.x.com/oembed?omit_script=1&url=https%3A%2F%2Fx.com%2Fi%2Fstatus%2F42",
    ]);
    expect(preview).toEqual({
      title: "Ada “A” <L> (@ada) on X",
      description: "a < b & “c” see @lilac",
      image: undefined,
      icon: "https://twitter.com/favicon.ico",
    });
  });
  test("reads a Reddit post from its oEmbed reply", async () => {
    let endpoint = "";
    const preview = await resolveLinkPreview(
      "https://old.reddit.com/comments/5q4qmg",
      undefined,
      (url, signal) =>
        readPublicPage(url, signal, async (target) => {
          endpoint = target.href;
          return Result.ok({
            bytes: Buffer.from('{"title":"Out with 2016, in with 2017","author_name":"spez"}'),
            mediaType: "application/json",
          });
        }),
    );
    expect(endpoint).toBe(
      "https://www.reddit.com/oembed?url=https%3A%2F%2Fwww.reddit.com%2Fr%2Fall%2Fcomments%2F5q4qmg",
    );
    expect(preview.title).toBe("Out with 2016, in with 2017");
    expect(preview.description).toBe("Posted by u/spez");
  });
  test("reads the page when the link is not a post or its oEmbed reply is unusable", async () => {
    const page = { bytes: Buffer.from("<title>Page</title>"), mediaType: "text/html" };
    for (const [href, kinds] of [
      ["https://x.com/ada", ["page"]],
      ["https://www.reddit.com/r/programming/", ["page"]],
      ["https://x.com.example.com/ada/status/42", ["page"]],
      ["https://x.com/ada/status/42bad", ["page"]],
      ["https://x.com:8443/ada/status/42", ["page"]],
      ["https://www.reddit.com/r/a/comments/42.json", ["page"]],
      ["https://x.com/ada/status/42", ["json", "page"]],
      ["https://www.reddit.com/r/a/comments/42/", ["json", "page"]],
    ] as const) {
      for (const body of ["not json", "{}", '{"title":" ","author_name":"a","html":"<p>"}']) {
        const reads: string[] = [];
        const reply = await readPublicPage(
          new URL(href),
          new AbortController().signal,
          async (_url, _signal, kind) => {
            reads.push(kind);
            return Result.ok(kind === "json" ? { ...page, bytes: Buffer.from(body) } : page);
          },
        );
        expect(reads).toEqual([...kinds]);
        expect(reply.unwrap().html).toBe("<title>Page</title>");
      }
    }
  });
  test("reads the page when the oEmbed request runs out of time", async () => {
    using timeout = spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
    const reply = await readPublicPage(
      new URL("https://x.com/ada/status/42"),
      new AbortController().signal,
      async (_url, signal) =>
        signal.aborted
          ? Result.err(new PublicResourceFailure({ message: "aborted" }))
          : Result.ok({ bytes: Buffer.from("<title>Page</title>"), mediaType: "text/html" }),
    );
    expect(timeout).toHaveBeenCalledTimes(1);
    expect(reply.unwrap().html).toBe("<title>Page</title>");
  });
  test("bounds redirect loops and rejects redirects to non-HTTP schemes", async () => {
    let requests = 0;
    expect(
      await resolveLinkPreview("https://example.com", undefined, async () => {
        requests++;
        return Result.ok({ html: "", location: "/loop" });
      }),
    ).toEqual({});
    expect(requests).toBe(4);
    expect(
      await resolveLinkPreview("https://example.com", undefined, async () =>
        Result.ok({ html: "", location: "file:///etc/passwd" }),
      ),
    ).toEqual({});
  });
  test("drops a page that parses too slowly, stays responsive, and parses the next page", async () => {
    const signal = new AbortController().signal;
    const parse = createLinkPreviewParser(60_000);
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
      parse("<div>".repeat(200_000), "https://example.com", signal),
      parse("<title>Next</title>", "https://example.com", signal),
    ]);
    clearInterval(ticker);
    expect(slow).toEqual({});
    expect(ticks).toBeGreaterThan(20);
    expect(next.title).toBe("Next");
    expect(deadlines).toBe(2);
  }, 30_000);
  test("bounds how many pages wait for the worker", async () => {
    const parse = createLinkPreviewParser();
    const signal = new AbortController().signal;
    const previews = await Promise.all(
      Array.from({ length: 40 }, () => parse("<title>Page</title>", "https://example.com", signal)),
    );
    expect(previews.filter((preview) => preview.title === "Page")).toHaveLength(32);
  });
  test("an abort ends the active parse and a waiting one", async () => {
    const parse = createLinkPreviewParser(60_000);
    const controller = new AbortController();
    const dispatched = Promise.withResolvers<void>();
    const postMessage = Worker.prototype.postMessage;
    using post = spyOn(Worker.prototype, "postMessage").mockImplementation(function (
      this: Worker,
      ...args: unknown[]
    ) {
      Reflect.apply(postMessage, this, args);
      dispatched.resolve();
    });
    using terminate = spyOn(Worker.prototype, "terminate");
    const active = parse("<div>".repeat(200_000), "https://example.com", controller.signal);
    const waiting = parse("<title>Late</title>", "https://example.com", controller.signal);
    await dispatched.promise;
    expect(post).toHaveBeenCalledTimes(1);
    controller.abort();
    expect(await Promise.all([active, waiting])).toEqual([{}, {}]);
    expect(terminate).toHaveBeenCalledTimes(1);
    const next = await parse(
      "<title>Next</title>",
      "https://example.com",
      new AbortController().signal,
    );
    expect(next.title).toBe("Next");
  });
  test("an aborted request settles without fetching", async () => {
    expect(await resolveLinkPreview("https://example.com", AbortSignal.abort())).toEqual({});
  });
});
