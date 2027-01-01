import { expect, test } from "bun:test";
import { MockLanguageModelV4 } from "ai/test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createNativeIntegrationFixture,
  nativeFixtureTextResponse,
  nativePrompt,
  turnSettled,
} from "./integration-fixture";

test("agent links keep the published bytes after path changes and release them on rewind", async () => {
  const fixture = await createNativeIntegrationFixture({
    realBus: true,
    model: new MockLanguageModelV4({
      doStream: async () =>
        nativeFixtureTextResponse(
          '![Chart](./chart.png) [Notes](<./my notes.txt> "Download") [Again](./chart.png) [Missing](./missing.txt) [Site](https://example.org) `./chart.png`',
        ),
    }),
  });
  try {
    const { client } = fixture.connect();
    const thread = await client.threads.create({ commandId: crypto.randomUUID(), title: "Files" });
    const image = join(fixture.workspaceRoot, "chart.png");
    const notes = join(fixture.workspaceRoot, "my notes.txt");
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    await writeFile(image, png);
    await writeFile(notes, "initial");
    const receipt = await client.inputs.submit(nativePrompt(thread.id, "Show files"));
    await turnSettled(fixture.store, thread.id, receipt.turnId);
    await fixture.runner.waitForIdle();
    await rm(image);
    await writeFile(notes, "changed");
    const snapshot = await fixture.connect().client.threads.sync({ threadId: thread.id });
    if (snapshot.kind !== "window" || !receipt.turnId) throw new Error("Expected saved reply");
    const text = snapshot.slots
      .flatMap((slot) => (slot.kind === "ready" ? slot.messages : []))
      .flatMap((message) => message.parts)
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("");
    const ids = Array.from(
      text.matchAll(/\/api\/resources\/([a-f0-9-]{36})/gu),
      (match) => match[1]!,
    );
    expect(ids).toHaveLength(3);
    expect(ids[0]).toBe(ids[2]);
    expect(ids[0]).not.toBe(ids[1]);
    expect(text).toContain("![Chart](/api/resources/");
    expect(text).toContain('> "Download")');
    expect(text).toContain("[Missing](/api/resources/unavailable)");
    expect(text).toContain("[Site](https://example.org) `./chart.png`");
    const read = (id: string) =>
      fetch(new URL("api/resources/" + id, fixture.url), {
        headers: { authorization: "Bearer " + fixture.token },
      });
    const response = await read(ids[0]!);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toStartWith("image/png");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
    expect(await (await read(ids[1]!)).text()).toBe("initial");
    expect(fixture.store.getUpload(ids[0]!).unwrap().published).toBe(true);
    await client.threads.rewind({
      threadId: thread.id,
      commandId: crypto.randomUUID(),
      historyGeneration: 0,
      expectedRevision: snapshot.checkpoint.projectionRevision,
      turnId: receipt.turnId,
    });
    for (const id of ids) expect(fixture.store.getUpload(id).unwrap().published).toBe(false);
    expect(fixture.fatalErrors).toEqual([]);
  } finally {
    await fixture.close();
  }
});
