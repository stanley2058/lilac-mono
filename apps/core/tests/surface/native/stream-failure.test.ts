import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Result } from "better-result";
import { nativeFailure } from "@stanley2058/lilac-native-store/errors";
import { NativeStore } from "@stanley2058/lilac-native-store/store";
import { createNativeIntegrationFixture } from "./integration-fixture";

let fixture: Awaited<ReturnType<typeof createNativeIntegrationFixture>>;
let client: ReturnType<typeof fixture.connect>["client"];
let threadId: string;
beforeEach(async () => {
  fixture = await createNativeIntegrationFixture();
  client = fixture.connect().client;
  const thread = await client.threads.create({ commandId: crypto.randomUUID(), title: "Kept" });
  threadId = thread.id;
});
afterEach(() => fixture.close());

function failOnce(method: "sync" | "getThreadUpdate", code: "sqlite" | "not-found") {
  return spyOn(NativeStore.prototype, method).mockImplementationOnce(() =>
    Result.err(nativeFailure(code, "The read failed")),
  );
}

test("a failed read ends the thread stream as unavailable, not as revoked", async () => {
  const target = { kind: "thread" as const, threadId };
  using read = failOnce("getThreadUpdate", "sqlite");
  const failed = (await client.streams.watch({ target }))[Symbol.asyncIterator]();
  await expect(failed.next()).rejects.toMatchObject({ code: "NOT_READY" });
  expect(read).toHaveBeenCalledTimes(1);
  const events = (await client.streams.watch({ target }))[Symbol.asyncIterator]();
  expect(await events.next()).toMatchObject({ value: { kind: "replay" } });
  await events.return?.();
  expect(fixture.fatalErrors).toEqual([]);
});

test("a thread that is gone still ends its stream as revoked", async () => {
  using read = failOnce("getThreadUpdate", "not-found");
  const stream = await client.streams.watch({ target: { kind: "thread", threadId } });
  const events = stream[Symbol.asyncIterator]();
  expect(await events.next()).toMatchObject({ value: { kind: "revoked" } });
  expect(read).toHaveBeenCalledTimes(1);
});

test("a selected thread that cannot be read does not fail the bootstrap", async () => {
  using _read = failOnce("sync", "sqlite");
  const reply = await client.bootstrap.get({ threadId });
  expect(reply.threads.items.map((thread) => thread.id)).toContain(threadId);
  expect(reply).not.toHaveProperty("selectedThread");
  expect(reply).not.toHaveProperty("selectedThreadUnavailable");
});

test("a failed read of a changed thread makes the client load the list again", async () => {
  const { catalogCursor } = await client.bootstrap.get({});
  const stream = await client.bootstrap.watch({ cursor: catalogCursor });
  const events = stream[Symbol.asyncIterator]();
  const rename = async (title: string) => {
    const { revision } = await client.threads.get({ threadId });
    return client.threads.update({ threadId, expectedRevision: revision, title });
  };
  await rename("Listed");
  for (;;) {
    const { value, done } = await events.next();
    if (done) throw new Error("The catalog stream ended");
    if (value.kind === "thread") break;
  }

  const readThread = NativeStore.prototype.getThread;
  let failing = true;
  // Requests read the thread too, so only the catalog stream's read fails.
  using _read = spyOn(NativeStore.prototype, "getThread").mockImplementation(function (
    this: NativeStore,
    ...args
  ) {
    const catalogRead = new Error().stack?.includes("watchCatalog");
    if (!catalogRead || !failing) return readThread.apply(this, args);
    failing = false;
    return Result.err(nativeFailure("sqlite", "The read failed"));
  });
  await rename("Changed");
  expect(await events.next()).toMatchObject({ value: { kind: "resync" } });
  expect(failing).toBe(false);
  // The client can have loaded the title that this stream could not read.
  await rename("Listed");
  expect(await events.next()).toMatchObject({
    value: { kind: "thread", thread: { title: "Listed" } },
  });
  await events.return?.();
});
