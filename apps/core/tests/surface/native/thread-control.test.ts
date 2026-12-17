import { MockLanguageModelV4 } from "ai/test";
import { expect, test } from "bun:test";

import type { SurfaceThreadControlPort } from "../../../src/surface/thread-control";
import { createNativeIntegrationFixture, nativeFixtureTextResponse } from "./integration-fixture";

type Fixture = Awaited<ReturnType<typeof createNativeIntegrationFixture>>;

/** Resolves once the native store reaches the predicate, without polling on a timer. */
function until(f: Fixture, predicate: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    if (predicate()) return resolve();
    const stop = f.store.subscribe(() => {
      if (!predicate()) return;
      stop();
      resolve();
    });
  });
}

/**
 * A model that holds the first `holds` prompts mentioning "hold" open until released or aborted.
 * Later steps of the same conversation still mention "hold", so only the counted calls block.
 */
function gatedModel(holds: number) {
  const starts = Array.from({ length: holds }, () => Promise.withResolvers<void>());
  let held = 0;
  let release: () => void = () => {};
  const model = new MockLanguageModelV4({
    modelId: "gated-fixture",
    doStream: async ({ prompt, abortSignal }) => {
      const text = JSON.stringify(prompt);
      if (held < holds && text.includes("hold")) {
        starts[held++]!.resolve();
        await new Promise<void>((resolve) => {
          release = resolve;
          if (abortSignal?.aborted) return resolve();
          abortSignal?.addEventListener("abort", () => resolve(), { once: true });
        });
        if (abortSignal?.aborted)
          throw Object.assign(new Error("Fixture canceled"), { name: "AbortError" });
      }
      return nativeFixtureTextResponse("Fixture response.");
    },
  });
  return {
    model,
    started: (index: number) => starts[index]!.promise,
    release: () => release(),
  };
}

async function setup(model?: MockLanguageModelV4) {
  const f = await createNativeIntegrationFixture({
    ...(model ? { model } : {}),
    additionalLocalUsers: [{ userId: "guest", username: "guest", password: "guest-password" }],
  });
  const { client } = f.connect();
  const source = await client.threads.create({ commandId: crypto.randomUUID(), title: "Source" });
  const target = await client.threads.create({ commandId: crypto.randomUUID(), title: "Target" });
  const port = f.runtime.descriptor.createThreadControl?.(f.runtime.descriptor.adapter);
  if (!port) throw new Error("Native thread control is unavailable");
  const caller = { userId: "owner", sourceThreadId: `native:${source.id}` };
  return { f, client, source, target, port, caller };
}

async function submit(
  client: Awaited<ReturnType<typeof setup>>["client"],
  threadId: string,
  text: string,
) {
  return client.inputs.submit({
    threadId,
    commandId: crypto.randomUUID(),
    mode: "prompt",
    historyGeneration: 0,
    text,
    attachmentIds: [],
    skillIds: [],
  });
}

async function setCrossThreadRuns(
  client: Awaited<ReturnType<typeof setup>>["client"],
  triggerRun: boolean,
) {
  const document = await client.config.readDeployment({});
  await client.config.setDeployment({
    settings: { ...document.settings, crossThreadSend: { triggerRun } },
    expectedRevision: document.revision,
  });
}

function value<T>(result: { isOk(): boolean; unwrap(): T }): T {
  return result.unwrap();
}

test("an agent reads another thread and posts to it when cross-thread runs are off", async () => {
  const { f, client, target, port, caller } = await setup();
  try {
    await setCrossThreadRuns(client, false);
    const receipt = await submit(client, target.id, "Hello target");
    await until(f, () => Boolean(f.store.getInput(receipt.inputId).unwrap().completedAt));

    const read = value(
      await port.read(caller, target.id, { view: "messages", limit: 20, maxCharsPerItem: 500 }),
    );
    expect(read).toMatchObject({ threadId: target.id, title: "Target", activeRunId: null });
    expect(read.items.map((item) => item.text)).toEqual([
      "Hello target",
      "Fixture response.\n\nReady for the next message.",
    ]);
    const reply = read.items[1]!;
    const truncated = value(
      await port.read(caller, target.id, { view: "messages", limit: 20, maxCharsPerItem: 8 }),
    );
    expect(truncated.items[1]).toMatchObject({ text: "Fixture ", nextTextOffset: 8 });
    const rest = value(
      await port.read(caller, target.id, {
        view: "messages",
        limit: 20,
        maxCharsPerItem: 500,
        item: { id: reply.id, textOffset: 8 },
      }),
    );
    expect(rest.items).toEqual([
      expect.objectContaining({
        id: reply.id,
        text: "response.\n\nReady for the next message.",
        textOffset: 8,
        truncated: false,
      }),
    ]);

    const note = { text: "A note from the source thread", mode: "auto" as const, commandId: "n1" };
    const posted = value(await port.send(caller, target.id, note));
    expect(posted.disposition).toBe("posted");
    expect(value(await port.send(caller, target.id, note)).messageId).toBe(posted.messageId);
    const after = value(
      await port.read(caller, target.id, {
        view: "messages",
        after: read.after!,
        limit: 20,
        maxCharsPerItem: 500,
      }),
    );
    expect(after.items.map((item) => item.text)).toEqual(["A note from the source thread"]);
    expect(f.store.getThreadRecord(target.id).unwrap().activeRunId).toBeUndefined();
  } finally {
    await f.close();
  }
});

test("an agent starts, interrupts, steers, and queues on another thread", async () => {
  const gate = gatedModel(2);
  const { f, client, source, target, port, caller } = await setup(gate.model);
  const activeRun = () => f.store.getThreadRecord(target.id).unwrap().activeRunId;
  try {
    await setCrossThreadRuns(client, true);

    const started = value(
      await port.send(caller, target.id, {
        text: "Please hold for the report",
        mode: "auto",
        commandId: "report-1",
      }),
    );
    expect(started.disposition).toBe("started");
    const retried = value(
      await port.send(caller, target.id, {
        text: "Please hold for the report",
        mode: "auto",
        commandId: "report-1",
      }),
    );
    expect(retried.messageId).toBe(started.messageId);
    await gate.started(0);
    await until(f, () => activeRun() === started.runId);

    const stale = value(await port.interrupt(caller, target.id, { runId: "native:other:run" }));
    expect(stale.status).toBe("ended");
    const interrupted = value(await port.interrupt(caller, target.id, {}));
    expect(interrupted).toEqual({ status: "cancelled", runId: started.runId! });
    await until(f, () => activeRun() === undefined);
    expect(value(await port.interrupt(caller, target.id, {})).status).toBe("idle");

    const second = value(
      await port.send(caller, target.id, { text: "Now hold for the summary", mode: "auto" }),
    );
    expect(second.disposition).toBe("started");
    await gate.started(1);
    await until(f, () => activeRun() === second.runId);
    const steered = value(
      await port.send(caller, target.id, { text: "Include the totals", mode: "auto" }),
    );
    expect(steered).toMatchObject({ disposition: "steered", runId: second.runId });
    const queued = value(
      await port.send(caller, target.id, { text: "Then archive it", mode: "queue" }),
    );
    expect(queued.disposition).toBe("queued");

    gate.release();
    await until(
      f,
      () => activeRun() === undefined && f.store.listPendingInputs(target.id).unwrap().length === 0,
    );
    const history = value(
      await port.read(caller, target.id, { view: "messages", limit: 50, maxCharsPerItem: 200 }),
    );
    const texts = history.items.map((item) => item.text);
    expect(texts).toContain("Include the totals");
    expect(texts).toContain("Then archive it");

    const own = await port.send(caller, source.id, { text: "Talk to myself", mode: "auto" });
    expect(own.isErr()).toBe(true);
  } finally {
    gate.release();
    await f.close();
  }
});

test("thread control follows the caller's native access", async () => {
  const { f, target, port } = await setup();
  try {
    const { client: guestClient } = f.connect(await f.loginAs("guest", "guest-password"));
    const guestThread = await guestClient.threads.create({
      commandId: crypto.randomUUID(),
      title: "Guest",
    });
    const guest = { userId: "guest", sourceThreadId: guestThread.id };
    const read: Awaited<ReturnType<SurfaceThreadControlPort["read"]>> = await port.read(
      guest,
      target.id,
      { view: "messages", limit: 5, maxCharsPerItem: 100 },
    );
    expect(read.isErr()).toBe(true);
    const sent = await port.send(guest, target.id, { text: "hi", mode: "auto" });
    expect(sent.isErr()).toBe(true);

    // The caller must be the starter of the thread its run belongs to.
    const borrowed = await port.read(
      { userId: "guest", sourceThreadId: target.id },
      guestThread.id,
      { view: "messages", limit: 5, maxCharsPerItem: 100 },
    );
    expect(borrowed.isErr()).toBe(true);
  } finally {
    await f.close();
  }
});

test("a read opens around a message, with cursors for both directions", async () => {
  const { f, client, target, port, caller } = await setup();
  try {
    for (const text of ["One", "Two", "Three"]) {
      const receipt = await submit(client, target.id, text);
      await until(f, () => Boolean(f.store.getInput(receipt.inputId).unwrap().completedAt));
    }
    const read = { view: "messages" as const, limit: 20, maxCharsPerItem: 500 };
    const all = value(await port.read(caller, target.id, read)).items;
    expect(all).toHaveLength(6);

    const middle = value(
      await port.read(caller, target.id, { ...read, limit: 3, around: all[2]!.id }),
    );
    expect(middle.items).toEqual(all.slice(1, 4));
    expect(middle).toMatchObject({ before: all[1]!.id, after: all[3]!.id });
    const older = value(await port.read(caller, target.id, { ...read, before: middle.before }));
    expect(older.items).toEqual(all.slice(0, 1));
    const newer = value(await port.read(caller, target.id, { ...read, after: middle.after }));
    expect(newer.items).toEqual(all.slice(4));

    const first = value(
      await port.read(caller, target.id, { ...read, limit: 3, around: all[0]!.id }),
    );
    expect(first.items).toEqual(all.slice(0, 3));
    expect(first.before).toBeUndefined();

    expect((await port.read(caller, target.id, { ...read, around: "missing" })).isErr()).toBe(true);

    const single = value(
      await port.read(caller, target.id, { ...read, limit: 1, around: all[0]!.id }),
    );
    expect(single.items).toEqual(all.slice(0, 1));
    expect(single.before).toBeUndefined();
    expect(newer.before).toBe(all[4]!.id);

    // Without a caller the read is agent memory's: messages only, and only retained threads.
    expect(value(await port.read(null, target.id, read)).items).toEqual(all);
    expect((await port.read(null, target.id, { ...read, view: "activity" })).isErr()).toBe(true);
    const item = { id: `${all[1]!.id}:part`, textOffset: 0 };
    expect((await port.read(null, target.id, { ...read, item })).isErr()).toBe(true);
    await client.threads.delete({
      commandId: crypto.randomUUID(),
      threadId: target.id,
      historyGeneration: 0,
    });
    expect((await port.read(null, target.id, read)).isErr()).toBe(true);
  } finally {
    await f.close();
  }
});

test("a read gives a user's agent resource URIs for files, and agent memory only their names", async () => {
  const { f, client, source, target, port, caller } = await setup();
  const upload = async (filename: string, threadId = target.id) => {
    const bytes = new TextEncoder().encode(filename);
    const reserved = value(
      f.runtime.resources.reserve("owner", {
        threadId,
        filename,
        mediaType: "text/plain",
        size: bytes.byteLength,
      }),
    );
    return value(await f.runtime.resources.upload("owner", reserved.id, new Response(bytes).body!));
  };
  try {
    const linked = await upload("linked.txt");
    const loose = await upload("loose.txt");
    const missing = crypto.randomUUID();
    const receipt = await client.inputs.submit({
      threadId: target.id,
      commandId: crypto.randomUUID(),
      mode: "prompt",
      historyGeneration: 0,
      text: `[linked.txt](/api/resources/${linked.id}) and [gone.txt](/api/resources/${missing}) here`,
      attachmentIds: [linked.id, loose.id],
      skillIds: [],
    });
    await until(f, () => Boolean(f.store.getInput(receipt.inputId).unwrap().completedAt));

    const read = { view: "messages" as const, limit: 20, maxCharsPerItem: 500 };
    const item = value(await port.read(caller, target.id, read)).items[0]!;
    expect(item.text).toBe(
      `[linked.txt](${linked.resourceUri}) and gone.txt here\n[Attachment: loose.txt | text/plain | ${loose.resourceUri}]`,
    );
    const access = f.runtime.resourceAccessForContext({
      requestId: `native:${source.id}:run`,
      sessionId: source.id,
      requestClient: "native",
      serverOwnedRequest: true,
      requestInitiator: { platform: "native", userId: "owner" },
    });
    expect(access?.describe(linked.resourceUri!).isOk()).toBe(true);

    const rest = value(
      await port.read(caller, target.id, { ...read, item: { id: item.id, textOffset: 13 } }),
    );
    expect(rest.items[0]!.text).toBe(item.text.slice(13));

    expect(value(await port.read(null, target.id, read)).items[0]!.text).toBe(
      "[Attachment: linked.txt | text/plain] and gone.txt here\n[Attachment: loose.txt | text/plain]",
    );

    const turnId = f.store.getInput(receipt.inputId).unwrap().turnId!;
    const elsewhere = await upload("elsewhere.txt", source.id);
    value(f.store.publishUpload("owner", elsewhere.id));
    const unsent = await upload("unsent.txt");
    const url = `/api/resources/${linked.id}`;
    const pending = {
      type: "data-resource" as const,
      id: missing,
      data: {
        resourceId: missing,
        name: "draft [1].txt",
        mediaType: "text/plain",
        size: 1,
        state: "pending" as const,
      },
    };
    value(
      f.store.appendMessage(target.id, 0, turnId, {
        id: "links",
        role: "assistant",
        parts: [
          {
            type: "text",
            text: `\`[a](${url})\` [${url}](<${url}>) ![b](/api/resources/${elsewhere.id}) [draft \\[1\\].txt](/api/resources/${missing})`,
          },
          pending,
        ],
      }),
    );
    const links = async (as: typeof caller | null) =>
      value(await port.read(as, target.id, { ...read, limit: 1 })).items[0]!.text;
    const rewritten = `\`[a](${url})\` [${url}](<${linked.resourceUri}>)`;
    expect(await links(caller)).toBe(`${rewritten} ![b](${elsewhere.resourceUri}) draft [1].txt`);
    // A relay opens one thread, so it must not hand over files from the user's other threads.
    const relay = { userId: "owner", sourceThreadId: target.id, relayed: true };
    expect(await links(relay)).toBe(`${rewritten} b draft [1].txt`);
    const memory = await links(null);
    expect(memory).toBe(`\`[a](${url})\` ${url} b draft [1].txt`);

    let count = 0;
    const post = (text: string, parts: (typeof pending)[] = []) =>
      value(
        f.store.appendMessage(target.id, 0, turnId, {
          id: `case-${count++}`,
          role: "assistant",
          parts: [{ type: "text", text }, ...parts],
        }),
      );
    const uri = linked.resourceUri;
    const encoded = url.replace("-", "&#45;");
    // Parsing this would stall Core, so its links stay as written.
    const nested = ">".repeat(32_000);
    const cases = [
      [`[a](${url} "${url}")`, `[a](${uri} "${url}")`],
      [`[a](${encoded})`, `[a](${uri})`],
      [
        `[![a](/api/resources/${elsewhere.id})](${url})`,
        `[![a](${elsewhere.resourceUri})](${uri})`,
      ],
      [`[a][f] ![b][f]\n\n[f]: ${url}`, `[a][f] ![b][f]\n\n[f]: ${uri}`],
      [`[a][f]\n\n[f]: /api/resources/${missing}`, `a\n\n[f]: /api/resources/${missing}`],
      [`[a](/api/resources/${unsent.id})`, "a"],
      [`${nested}[a](${url})`, `${nested}[a](${url})`],
    ] as const;
    for (const [text, expected] of cases) {
      post(text);
      const last = { ...read, limit: 1, maxCharsPerItem: 100_000 };
      expect(value(await port.read(caller, target.id, last)).items[0]!.text).toBe(expected);
    }
    post(`[](/api/resources/${missing})`, [{ ...pending, data: { ...pending.data, name: " " } }]);
    expect(await links(caller)).toBe("file");
  } finally {
    await f.close();
  }
});

test("a messages page is filled with messages, not the tool calls between them", async () => {
  const { f, client, target, port, caller } = await setup();
  try {
    const input = await submit(client, target.id, "Question");
    await until(f, () => Boolean(f.store.getInput(input.inputId).unwrap().completedAt));
    const read = { view: "messages" as const, limit: 20, maxCharsPerItem: 500 };
    const reply = value(await port.read(caller, target.id, read)).items[1]!;
    const turnId = f.store.getInput(input.inputId).unwrap().turnId!;
    const activity = (id: string) => ({
      id,
      role: "assistant" as const,
      parts: [
        {
          type: "data-activity" as const,
          id: "call",
          data: { kind: "tool" as const, label: id, state: "complete" as const },
        },
      ],
    });
    value(
      f.store.appendMessage(target.id, 0, turnId, {
        id: "blank",
        role: "assistant",
        parts: [{ type: "text", text: "\u00a0\u3000" }],
      }),
    );
    for (const id of ["call-1", "call-2", "call-3"])
      value(f.store.appendMessage(target.id, 0, turnId, activity(id)));

    const page = value(await port.read(caller, target.id, { ...read, limit: 2 }));
    expect(page.items.map((item) => item.text)).toEqual(["Question", reply.text]);
    const last = value(await port.read(caller, target.id, { ...read, limit: 1 }));
    expect(last).toMatchObject({ items: [{ id: reply.id }], before: reply.id, after: reply.id });
    const newer = value(await port.read(caller, target.id, { ...read, after: reply.id }));
    expect(newer.items).toEqual([]);

    const calls = value(
      await port.read(caller, target.id, { ...read, view: "activity", limit: 2 }),
    );
    expect(calls.items.map((item) => item.id)).toEqual(["call-2:call", "call-3:call"]);

    // A place inside a hidden tool call still opens the messages around it.
    const around = value(
      await port.read(caller, target.id, { ...read, limit: 1, around: "call-2:call" }),
    );
    expect(around.items.map((item) => item.id)).toEqual([reply.id]);
    expect(around.before).toBe(reply.id);

    // Near either end, the side with messages left fills the page.
    const question = page.items[0]!;
    for (const place of ["call-2:call", reply.id, question.id]) {
      const filled = value(
        await port.read(caller, target.id, { ...read, limit: 2, around: place }),
      );
      expect(filled.items.map((item) => item.id)).toEqual([question.id, reply.id]);
      expect(filled.before).toBeUndefined();
    }
  } finally {
    await f.close();
  }
});
