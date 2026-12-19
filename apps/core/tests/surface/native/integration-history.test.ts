import { MockLanguageModelV4 } from "ai/test";
import { expect, test } from "bun:test";
import {
  completed,
  createNativeIntegrationFixture,
  integrationValue,
  nativeFixtureTextResponse,
  nativePrompt,
  turnSettled,
} from "./integration-fixture";

test("rewind removes discarded model context and reconnect cannot restore its suffix", async () => {
  const prompts: string[] = [];
  const fixture = await createNativeIntegrationFixture({
    realBus: true,
    model: new MockLanguageModelV4({
      modelId: "rewind-fixture",
      doStream: async ({ prompt }) => {
        prompts.push(JSON.stringify(prompt));
        return nativeFixtureTextResponse(`reply-${prompts.length}`);
      },
    }),
  });
  try {
    const { client } = fixture.connect();
    const thread = await client.threads.create({ commandId: crypto.randomUUID(), title: "Rewind" });
    const first = await client.inputs.submit({
      threadId: thread.id,
      commandId: crypto.randomUUID(),
      historyGeneration: 0,
      text: "keep-first",
      mode: "prompt",
      attachmentIds: [],
      skillIds: [],
    });
    await completed(fixture.store, first.inputId);
    const second = await client.inputs.submit({
      threadId: thread.id,
      commandId: crypto.randomUUID(),
      historyGeneration: 0,
      text: "erase-second",
      mode: "prompt",
      attachmentIds: [],
      skillIds: [],
    });
    await completed(fixture.store, second.inputId);
    await fixture.runner.waitForIdle();
    await turnSettled(fixture.store, thread.id, second.turnId);
    const before = await client.threads.sync({ threadId: thread.id });
    if (!second.turnId) throw new Error("Full turn missing stable identity");
    const rewind = await client.threads.rewind({
      threadId: thread.id,
      commandId: crypto.randomUUID(),
      historyGeneration: 0,
      expectedRevision: before.checkpoint.projectionRevision,
      turnId: second.turnId,
    });
    expect(rewind.text).toBe("erase-second");
    expect(rewind.checkpoint.historyGeneration).toBe(1);
    const staleReplay = await fixture
      .connect()
      .client.threads.sync({ threadId: thread.id, checkpoint: before.checkpoint });
    expect(staleReplay.kind).toBe("window");
    expect(staleReplay.checkpoint.historyGeneration).toBe(1);
    expect(JSON.stringify(staleReplay)).not.toContain("erase-second");
    const replacement = await client.inputs.submit({
      threadId: thread.id,
      commandId: crypto.randomUUID(),
      historyGeneration: 1,
      text: "replacement-third",
      mode: "prompt",
      attachmentIds: [],
      skillIds: [],
    });
    await completed(fixture.store, replacement.inputId);
    expect(prompts).toHaveLength(3);
    expect(prompts[2]).toContain("keep-first");
    expect(prompts[2]).toContain("reply-1");
    expect(prompts[2]).toContain("replacement-third");
    expect(prompts[2]).not.toContain("erase-second");
    expect(prompts[2]).not.toContain("reply-2");
    expect(fixture.fatalErrors).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("file input is acknowledged before upload and model admission waits for its resource URI", async () => {
  const prompts: string[] = [];
  const fixture = await createNativeIntegrationFixture({
    realBus: true,
    model: new MockLanguageModelV4({
      modelId: "upload-fixture",
      doStream: async ({ prompt }) => {
        prompts.push(JSON.stringify(prompt));
        return nativeFixtureTextResponse("File received.");
      },
    }),
  });
  try {
    const { client } = fixture.connect();
    const thread = await client.threads.create({ commandId: crypto.randomUUID(), title: "Upload" });
    const bytes = new TextEncoder().encode("native attachment contents");
    const upload = await client.resources.reserve({
      threadId: thread.id,
      commandId: crypto.randomUUID(),
      name: "report.txt",
      mediaType: "text/plain",
      size: bytes.byteLength,
    });
    const receipt = await client.inputs.submit({
      threadId: thread.id,
      commandId: crypto.randomUUID(),
      historyGeneration: 0,
      text: "Inspect upload",
      mode: "prompt",
      attachmentIds: [upload.id],
      skillIds: [],
    });
    expect(receipt.state).toBe("uploading");
    expect(prompts).toHaveLength(0);
    const pending = await client.threads.sync({ threadId: thread.id });
    expect(JSON.stringify(pending)).toContain("report.txt");
    expect(JSON.stringify(pending)).toContain("pending");
    const response = await fetch(new URL(`api/uploads/${upload.id}`, fixture.url), {
      method: "PUT",
      headers: { authorization: `Bearer ${fixture.token}` },
      body: bytes,
    });
    expect(response.status).toBe(200);
    await completed(fixture.store, receipt.inputId);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("resource://");
    const final = await client.resources.get({ resourceId: upload.id });
    expect(final.state).toBe("ready");
    expect(fixture.fatalErrors).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("two sockets steer the active turn, remove queued input and cancel the remaining followups", async () => {
  const started = Promise.withResolvers<void>();
  let modelCalls = 0;
  const fixture = await createNativeIntegrationFixture({
    realBus: true,
    model: new MockLanguageModelV4({
      modelId: "cancel-fixture",
      doStream: async ({ abortSignal }) => {
        modelCalls += 1;
        started.resolve();
        await new Promise<void>((resolve) => {
          if (abortSignal?.aborted) return resolve();
          abortSignal?.addEventListener("abort", () => resolve(), { once: true });
        });
        throw Object.assign(new Error("Fixture canceled"), { name: "AbortError" });
      },
    }),
  });
  try {
    const first = fixture.connect().client;
    const second = fixture.connect().client;
    const thread = await first.threads.create({ commandId: crypto.randomUUID(), title: "Queue" });
    const active = await first.inputs.submit(nativePrompt(thread.id, "Begin"));
    await started.promise;
    const steer = await second.inputs.submit(nativePrompt(thread.id, "Adjust direction", "steer"));
    expect(steer.turnId).toBe(active.turnId);
    expect(steer.runId).toBe(integrationValue(fixture.store.getInput(active.inputId)).requestId);
    const removed = await first.inputs.submit(nativePrompt(thread.id, "Remove this", "followup"));
    const dropped = await second.inputs.submit(
      nativePrompt(thread.id, "Drop on cancel", "followup"),
    );
    expect(
      (await first.runs.queue({ threadId: thread.id })).items.map((item) => item.inputId),
    ).toEqual([removed.inputId, dropped.inputId]);
    await second.runs.removeQueued({
      threadId: thread.id,
      commandId: crypto.randomUUID(),
      historyGeneration: 0,
      inputId: removed.inputId,
    });
    expect(
      (await first.runs.queue({ threadId: thread.id })).items.map((item) => item.inputId),
    ).toEqual([dropped.inputId]);
    await second.runs.cancel({
      threadId: thread.id,
      commandId: crypto.randomUUID(),
      historyGeneration: 0,
      runId: active.runId,
    });
    expect((await first.runs.queue({ threadId: thread.id })).items).toEqual([]);
    expect(integrationValue(fixture.store.getInput(removed.inputId)).state).toBe("canceled");
    expect(integrationValue(fixture.store.getInput(dropped.inputId)).state).toBe("canceled");
    expect(fixture.runner.getActiveLevel1Work()).toEqual([]);
    expect(modelCalls).toBe(1);
    expect(fixture.fatalErrors).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("shared reader sees only shared threads and cannot mutate their owner history or configuration", async () => {
  const fixture = await createNativeIntegrationFixture({
    realBus: true,
    additionalLocalUsers: [
      { userId: "reader", username: "reader", password: "reader-fixture-password" },
    ],
  });
  try {
    const owner = fixture.connect().client;
    const reader = fixture.connect(
      await fixture.loginAs("reader", "reader-fixture-password"),
    ).client;
    const shared = await owner.threads.create({ commandId: crypto.randomUUID(), title: "Shared" });
    const hidden = await owner.threads.create({ commandId: crypto.randomUUID(), title: "Private" });
    const receipt = await owner.inputs.submit(nativePrompt(shared.id, "Visible conversation"));
    await completed(fixture.store, receipt.inputId);
    expect((await reader.threads.list({})).items).toEqual([]);
    await owner.participants.set({ threadId: shared.id, userId: "reader", role: "read" });
    const list = await reader.threads.list({});
    expect(list.items.map((item) => item.id)).toEqual([shared.id]);
    expect(list.items[0]?.capabilities).toEqual({ read: true, edit: false, share: false });
    const history = await reader.threads.sync({ threadId: shared.id });
    expect(JSON.stringify(history)).toContain("Visible conversation");
    await expect(reader.threads.sync({ threadId: hidden.id })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      reader.inputs.submit(nativePrompt(shared.id, "Cannot write")),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      reader.runs.cancel({
        threadId: shared.id,
        commandId: crypto.randomUUID(),
        historyGeneration: 0,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    if (!receipt.turnId) throw new Error("Missing full turn identity");
    await expect(
      reader.threads.rewind({
        threadId: shared.id,
        commandId: crypto.randomUUID(),
        historyGeneration: 0,
        expectedRevision: history.checkpoint.projectionRevision,
        turnId: receipt.turnId,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(reader.config.read({ kind: "core" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const own = await reader.threads.create({
      commandId: crypto.randomUUID(),
      title: "Participant started",
    });
    expect(own.starterId).toBe("reader");
    expect((await owner.threads.list({})).items).toHaveLength(3);
    await owner.participants.remove({ threadId: shared.id, userId: "reader" });
    await expect(reader.threads.sync({ threadId: shared.id })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(fixture.fatalErrors).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("permanent DM compacts through the real runner without removing display history", async () => {
  const fixture = await createNativeIntegrationFixture({ realBus: true });
  try {
    const { client } = fixture.connect();
    const bootstrap = await client.bootstrap.get({});
    const dm = bootstrap.threads.items.find((thread) => thread.kind === "dm")!;
    expect(dm).toBeDefined();
    for (const text of ["Remember project A", "Now discuss dinner", "Return to project A"]) {
      const receipt = await client.inputs.submit(nativePrompt(dm.id, text));
      await completed(fixture.store, receipt.inputId);
    }
    const before = await client.threads.sync({ threadId: dm.id });
    const command = {
      ...nativePrompt(dm.id, "/compact"),
      command: { id: "compact", arguments: "" },
    };
    const receipt = await client.inputs.submit(command);
    await completed(fixture.store, receipt.inputId);
    await turnSettled(fixture.store, dm.id, receipt.turnId);
    expect((await client.inputs.submit(command)).inputId).toEqual(receipt.inputId);
    const after = await client.threads.sync({ threadId: dm.id });
    expect(after.kind).toBe("window");
    if (before.kind !== "window" || after.kind !== "window") throw new Error("Expected windows");
    expect(after.slots.length).toBe(before.slots.length + 1);
    const parts = after.slots.flatMap((slot) =>
      slot.kind === "ready" ? slot.messages.flatMap((message) => message.parts) : [],
    );
    expect(
      parts.some((part) => part.type === "data-compaction" && part.data.state === "complete"),
    ).toBe(true);
    expect((await client.threads.context({ threadId: dm.id })).hasSummary).toBe(true);
    const followup = await client.inputs.submit(nativePrompt(dm.id, "Next subject"));
    await completed(fixture.store, followup.inputId);
    expect((await client.threads.context({ threadId: dm.id })).hasSummary).toBe(true);
    await expect(
      client.threads.delete({
        threadId: dm.id,
        commandId: crypto.randomUUID(),
        historyGeneration: 0,
      }),
    ).rejects.toThrow();
    expect(fixture.fatalErrors).toEqual([]);
  } finally {
    await fixture.close();
  }
}, 30_000);
