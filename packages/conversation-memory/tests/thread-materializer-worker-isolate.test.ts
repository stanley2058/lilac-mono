import { expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { ThreadMaterializerWorkerRequest } from "../src/thread-materializer-worker-protocol";

it("reports why a request failed", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "lilac-materializer-isolate-"));
  await writeFile(path.join(dataDir, "core-config.yaml"), "configVersion: banana\n");
  const worker = new Worker(
    new URL("../src/thread-materializer-worker-isolate.ts", import.meta.url),
    { type: "module", env: { ...process.env, DATA_DIR: dataDir } },
  );
  try {
    const response = Promise.withResolvers<unknown>();
    worker.onmessage = (event: MessageEvent<{ id?: string }>) => {
      // Memory samples carry no request id.
      if (event.data.id === "request") response.resolve(event.data);
    };
    worker.onerror = (event) => response.reject(new Error(event.message));
    worker.postMessage({
      id: "request",
      type: "repair-channel",
      kind: "topology",
      channelId: "channel",
      searchDbPath: path.join(dataDir, "search.db"),
    } satisfies ThreadMaterializerWorkerRequest);
    expect(await response.promise).toEqual({
      id: "request",
      ok: false,
      error: expect.stringContaining("Unsupported core config version: banana"),
    });
  } finally {
    worker.terminate();
    await rm(dataDir, { recursive: true, force: true });
  }
});
