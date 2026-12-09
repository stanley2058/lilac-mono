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
