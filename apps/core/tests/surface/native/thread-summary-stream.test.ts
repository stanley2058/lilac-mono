import { expect, test } from "bun:test";
import { createNativeIntegrationFixture } from "./integration-fixture";

test("a reasoning-only update reaches catalog watchers", async () => {
  const fixture = await createNativeIntegrationFixture();
  try {
    const { client } = fixture.connect();
    const thread = await client.threads.create({
      commandId: crypto.randomUUID(),
      title: "Reasoning",
      modelId: "openai/native-fixture",
    });
    const { catalogCursor } = await client.bootstrap.get({});
    const events = (await client.bootstrap.watch({ cursor: catalogCursor }))[
      Symbol.asyncIterator
    ]();
    try {
      await client.threads.update({
        threadId: thread.id,
        expectedRevision: thread.revision,
        reasoning: "provider-default",
      });
      for (;;) {
        const { value, done } = await events.next();
        if (done) throw new Error("Catalog stream ended");
        if (value.kind !== "thread" || value.thread.id !== thread.id) continue;
        expect(value.thread).toMatchObject({
          modelId: "openai/native-fixture",
          reasoning: "provider-default",
        });
        break;
      }
    } finally {
      await events.return?.();
    }
  } finally {
    await fixture.close();
  }
});

test("a thread that is shared and withdrawn at once is removed from the reader's device", async () => {
  const fixture = await createNativeIntegrationFixture({
    additionalLocalUsers: [
      { userId: "reader", username: "reader", password: "reader-fixture-password" },
    ],
  });
  try {
    const owner = fixture.connect().client;
    const reader = fixture.connect(
      await fixture.loginAs("reader", "reader-fixture-password"),
    ).client;
    const thread = await owner.threads.create({ commandId: crypto.randomUUID(), title: "Shared" });
    const events = (await reader.bootstrap.watch({ cursor: "stale" }))[Symbol.asyncIterator]();
    expect(await events.next()).toMatchObject({ value: { kind: "resync" } });
    const share = (grant: "read" | null) =>
      fixture.store
        .shareThread("owner", { threadId: thread.id, userId: "reader", grant })
        .unwrap("share");
    // The stream hears of the first change, and has not reported it when the second one comes. A
    // reader that loads its list between the two has the thread.
    const stop = fixture.store.subscribe(() => {
      stop();
      share(null);
    });
    share("read");
    expect(await events.next()).toMatchObject({ value: { kind: "removed", threadId: thread.id } });
    share("read");
    expect(await events.next()).toMatchObject({ value: { kind: "thread" } });
    // A change that concerns every thread makes the reader load its list again.
    share(null);
    fixture.store
      .upsertUser(fixture.store.getUser("reader").unwrap("reader"))
      .unwrap("a change to every thread");
    expect(await events.next()).toMatchObject({ value: { kind: "removed", threadId: thread.id } });
    expect(await events.next()).toMatchObject({ value: { kind: "resync" } });
    await events.return?.();
    expect(fixture.fatalErrors).toEqual([]);
  } finally {
    await fixture.close();
  }
});
