import { describe, expect, it } from "bun:test";
import { Result } from "better-result";

import { fetchPublicUrl } from "@stanley2058/lilac-utils/public-resource";
import {
  readPublicRemoteMedia,
  RemoteMediaTooLarge,
} from "../../src/tools/fs/remote-media-download";

describe("restricted remote media", () => {
  it("refuses a hostname that resolves to a private address", async () => {
    let requests = 0;
    using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        requests += 1;
        return new Response("private");
      },
    });
    const read = await readPublicRemoteMedia({
      url: new URL(`http://localhost:${server.port}/image.png`),
      maxBytes: 1024,
    });
    expect(read.isErr()).toBe(true);
    expect(requests).toBe(0);
  });

  it("returns public bytes and enforces the size limit", async () => {
    using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(new Uint8Array(512)),
    });
    const read = (maxBytes: number) =>
      readPublicRemoteMedia(
        { url: new URL(`http://media.example:${server.port}/image.png`), maxBytes },
        (href, init) =>
          fetchPublicUrl(href, init, async () => Result.ok({ address: "127.0.0.1", family: 4 })),
      );
    expect((await read(512)).unwrap().data.byteLength).toBe(512);
    const tooLarge = await read(511);
    expect(tooLarge.match({ ok: () => false, err: (error) => RemoteMediaTooLarge.is(error) })).toBe(
      true,
    );
  });
});
