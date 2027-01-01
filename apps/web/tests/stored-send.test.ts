import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from "bun:test";
import { IDBDatabase, IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";
import type { CacheScope, CommandOutcome } from "@stanley2058/lilac-client";
import type { NativeInput } from "@stanley2058/lilac-client-protocol";
import { WebNativeCache } from "../src/cache";
import {
  canRetryInput,
  deliverPendingInput,
  LOST_FILES_ERROR,
  UNCERTAIN_SEND_ERROR,
  patchPendingInputs,
  type PendingInput,
} from "../src/pending-input";
import {
  restoredCreation,
  restoredInput,
  storedSend,
  storePendingChange,
  type ThreadSend,
} from "../src/stored-send";
import type { Attachment, UploadReference } from "../src/types";
import { BrowserTabs } from "./support/browser-tabs";

globalThis.IDBKeyRange = IDBKeyRange;

const scope: CacheScope = {
  installationId: "install",
  principalId: "owner",
  protocolVersion: 1,
  projectionVersion: 1,
};
const payload: NativeInput = {
  threadId: "thread",
  commandId: "command",
  historyGeneration: 2,
  text: "Hello",
  mode: "prompt",
  modelId: "openai/gpt-5.1",
  attachmentIds: [],
  skillIds: ["skill"],
};
const reference: UploadReference = {
  key: "chip",
  resourceId: "resource",
  name: "notes.txt",
  type: "text/plain",
  size: 5,
  staging: { threadId: "thread", historyGeneration: 2, expiresAt: 100 },
};
function entry(change: Partial<PendingInput> = {}): PendingInput {
  return {
    commandId: "command",
    text: "Hello",
    createdAt: 1,
    submission: {
      text: "Hello",
      skillIds: ["skill"],
      mode: "steer",
      modelId: "openai/gpt-5.1",
      attachments: [],
    },
    optimisticSlotIds: [],
    state: "preparing",
    ...change,
  };
}
function upload(state: "uploading" | "ready"): Attachment {
  return {
    key: "chip",
    resourceId: "resource",
    file: new File(["hello"], "notes.txt", { type: "text/plain" }),
    staging: reference.staging,
    reservation: Promise.resolve("resource"),
    progress: 0,
    state,
  };
}
async function restore(cache: WebNativeCache, target = scope): Promise<ThreadSend[]> {
  const received: ThreadSend[] = [];
  await cache.restoreSends(target, (sends) => received.push(...sends));
  return received;
}

let factory: IDBFactory;
let tabs: BrowserTabs;
beforeEach(() => {
  factory = new IDBFactory();
  tabs = new BrowserTabs(factory);
});
afterEach(() => {
  mock.restore();
});

/** The pending sends of a page, kept in its state and its cache as the app does. */
function page(cache: WebNativeCache) {
  let pending = new Map<string, PendingInput[]>();
  const patch = (update: (entries: PendingInput[]) => PendingInput[]) => {
    const before = pending.get("thread") ?? [];
    pending = patchPendingInputs(pending, "thread", update);
    return storePendingChange(cache, scope, "thread", before, pending.get("thread") ?? [], []);
  };
  return {
    entries: () => pending.get("thread") ?? [],
    add: (added: PendingInput) => patch((entries) => [...entries, added]),
    remove: () => patch(() => []),
    deliver: (sent: PendingInput, submit: (input: NativeInput) => Promise<CommandOutcome>) =>
      deliverPendingInput(
        sent,
        async () => payload,
        submit,
        (change) =>
          patch((entries) =>
            change
              ? entries.map((item) =>
                  item.commandId === sent.commandId ? { ...item, ...change } : item,
                )
              : entries.filter((item) => item.commandId !== sent.commandId),
          ),
        true,
      ),
  };
}

describe("a page that ends during a send", () => {
  test("has stored what it sends before Core gets it", async () => {
    const { cache } = tabs.open();
    const written: (NativeInput | undefined)[] = [];
    const update = cache.updateSend.bind(cache);
    spyOn(cache, "updateSend").mockImplementation(async (...args) => {
      await update(...args);
      written.push(args[2].input);
    });
    const sending = page(cache);
    void sending.add(entry());
    let known: typeof written = [];
    await sending.deliver(entry(), async (): Promise<CommandOutcome> => {
      known = [...written];
      return { kind: "uncertain", commandId: "command" };
    });
    expect(known).toEqual([payload]);
  });

  test("sends although the browser database hangs", async () => {
    jest.useFakeTimers();
    const submit = mock(async (): Promise<CommandOutcome> => ({
      kind: "uncertain",
      commandId: "command",
    }));
    const delivery = deliverPendingInput(
      entry(),
      async () => payload,
      submit,
      () => new Promise<void>(() => {}),
      true,
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(submit).not.toHaveBeenCalled();
    jest.runAllTimers();
    jest.useRealTimers();
    await delivery;
    expect(submit).toHaveBeenCalledTimes(1);
  });

  test("before the payload was stored, may have made the send, and a retry prepares it again", async () => {
    const first = tabs.open();
    void page(first.cache).add(entry());
    first.close();
    const [restored] = await restore(tabs.open().cache);
    expect(restored?.threadId).toBe("thread");
    const waiting = restoredInput(restored!.send);
    expect(waiting).toMatchObject({
      commandId: "command",
      text: "Hello",
      state: "uncertain",
      error: UNCERTAIN_SEND_ERROR,
      submission: { skillIds: ["skill"], mode: "steer", modelId: "openai/gpt-5.1" },
      restored: { opensTurn: true },
    });
    expect(waiting.input).toBeUndefined();
    expect(canRetryInput(waiting)).toBe(true);
    const sent: NativeInput[] = [];
    await page(tabs.open().cache).deliver(waiting, async (input) => {
      sent.push(input);
      return { kind: "uncertain", commandId: "command" };
    });
    expect(sent).toEqual([payload]);
  });

  test("without a receipt, a retry repeats the exact payload and then clears the entry", async () => {
    const first = tabs.open();
    const before = page(first.cache);
    void before.add(entry());
    const sending = Promise.withResolvers<void>();
    void before.deliver(entry(), () => {
      sending.resolve();
      return new Promise(() => {});
    });
    await sending.promise;
    first.close();
    const second = tabs.open();
    const [restored] = await restore(second.cache);
    const waiting = restoredInput(restored!.send);
    expect(waiting).toMatchObject({ state: "uncertain", input: payload });

    const after = page(second.cache);
    void after.add(waiting);
    const sent: NativeInput[] = [];
    await after.deliver(waiting, async (input) => {
      sent.push(input);
      return {
        kind: "accepted",
        receipt: { inputId: "input", messageId: "message", turnId: "turn", state: "admitted" },
      };
    });
    expect(sent).toEqual([payload]);
    // Its turn left the queue, so nothing waits for that turn to appear.
    expect(after.entries()).toEqual([]);
    second.close();
    expect(await restore(tabs.open().cache)).toEqual([]);
  });

  test("after a refusal, the reason stays and a retry prepares a new payload", async () => {
    const first = tabs.open();
    const before = page(first.cache);
    void before.add(entry());
    await before.deliver(entry(), async () => ({
      kind: "rejected",
      error: { kind: "conflict", message: "Thread history is changing" },
    }));
    first.close();
    const [restored] = await restore(tabs.open().cache);
    const waiting = restoredInput(restored!.send);
    expect(waiting).toMatchObject({
      state: "uncertain",
      error: `${UNCERTAIN_SEND_ERROR} Last error: Thread history is changing`,
    });
    expect(waiting.input).toBeUndefined();
    expect(canRetryInput(waiting)).toBe(true);
  });

  test("after a refusal, may have sent it again while the browser stored nothing, and a retry clears it", async () => {
    const accepted: CommandOutcome = {
      kind: "accepted",
      receipt: { inputId: "input", messageId: "message", turnId: "turn", state: "admitted" },
    };
    const first = tabs.open();
    const before = page(first.cache);
    void before.add(entry());
    await before.deliver(entry(), async () => ({
      kind: "rejected",
      error: { kind: "conflict", message: "Thread history is changing" },
    }));
    for (const write of ["updateSend", "deleteSend"] as const)
      spyOn(first.cache, write).mockImplementation(() => new Promise<void>(() => {}));
    jest.useFakeTimers();
    const core = mock(async (_input: NativeInput) => accepted);
    const again = before.deliver(before.entries()[0]!, core);
    for (let step = 0; step < 5; step++) await Promise.resolve();
    jest.runAllTimers();
    jest.useRealTimers();
    await again;
    expect(core).toHaveBeenCalledTimes(1);
    first.close();

    const second = tabs.open();
    const [restored] = await restore(second.cache);
    const waiting = restoredInput(restored!.send);
    expect(waiting.state).toBe("uncertain");
    expect(waiting.error).toStartWith(UNCERTAIN_SEND_ERROR);
    const after = page(second.cache);
    void after.add(waiting);
    await after.deliver(waiting, core);
    expect(core.mock.calls.map(([input]) => input.commandId)).toEqual(["command", "command"]);
    expect(after.entries()).toEqual([]);
  });

  test("a receipt or the user's removal leaves nothing behind", async () => {
    const first = tabs.open();
    const accepted = page(first.cache);
    void accepted.add(entry());
    await accepted.deliver(entry(), async () => ({
      kind: "accepted",
      receipt: { inputId: "input", messageId: "message", turnId: "turn", state: "queued" },
    }));
    expect(accepted.entries()[0]?.state).toBe("accepted");
    const removed = page(first.cache);
    void removed.add(entry({ commandId: "removed" }));
    void removed.remove();
    first.close();
    expect(await restore(tabs.open().cache)).toEqual([]);
  });
});

describe("the draft that a send came from", () => {
  test("goes in the transaction that stores the send", async () => {
    const first = tabs.open({ draftWriteDelayMs: 60_000 });
    void first.cache.saveDraft(scope, "thread", { text: "Hello", skillIds: [] });
    await first.cache.flushDrafts();
    const puts = spyOn(IDBObjectStore.prototype, "put");
    const deletes = spyOn(IDBObjectStore.prototype, "delete");
    const cleared = first.cache.saveDraft(scope, "thread", { text: "", skillIds: [] });
    await Promise.all([first.cache.createSend(scope, "thread", storedSend(entry(), [])), cleared]);
    expect(puts).toHaveBeenCalledTimes(1);
    expect(deletes).toHaveBeenCalledTimes(1);
    const [stored, removed] = [puts, deletes].map(
      (spy) => (spy.mock.contexts[0] as unknown as IDBObjectStore).transaction,
    );
    expect(stored).toBe(removed!);
    first.close();
    const second = tabs.open().cache;
    expect((await second.readDraft(scope, "thread")).text).toBe("");
    expect(await restore(second)).toHaveLength(1);
  });

  test("still clears when the browser cannot store the send", async () => {
    const first = tabs.open();
    await first.cache.saveDraft(scope, "thread", { text: "Hello", skillIds: [] });
    const failing = spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    void first.cache.saveDraft(scope, "thread", { text: "", skillIds: [] });
    await first.cache.createSend(scope, "thread", storedSend(entry(), []));
    failing.mockRestore();
    first.close();
    const second = tabs.open().cache;
    expect((await second.readDraft(scope, "thread")).text).toBe("");
    expect(await restore(second)).toEqual([]);
  });

  test("does not come back over a newer one when the send is stored again", async () => {
    const { cache } = tabs.open({ draftWriteDelayMs: 60_000 });
    const original = IDBObjectStore.prototype.put;
    let isFull = true;
    const put = spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
      this: IDBObjectStore,
      ...args
    ) {
      if (!isFull || this.name !== "drafts") return original.apply(this, args);
      isFull = false;
      void cache.saveDraft(scope, "thread", { text: "Newer", skillIds: [] });
      void cache.flushDrafts();
      throw new DOMException("quota", "QuotaExceededError");
    });
    void cache.saveDraft(scope, "thread", { text: "Older", skillIds: [] });
    await cache.createSend(scope, "thread", storedSend(entry(), []));
    await cache.flushDrafts();
    put.mockRestore();
    expect((await tabs.open().cache.readDraft(scope, "thread")).text).toBe("Newer");
  });

  describe("when the browser closed its database and the user types on", () => {
    async function sendThenType(typed: string, leave: (cache: WebNativeCache) => void = () => {}) {
      const first = tabs.open({ draftWriteDelayMs: 60_000 });
      void first.cache.saveDraft(scope, "thread", { text: "Hello", skillIds: [] });
      await first.cache.flushDrafts();
      spyOn(IDBDatabase.prototype, "transaction").mockImplementationOnce(() => {
        throw new DOMException("The connection is closing", "InvalidStateError");
      });
      void first.cache.saveDraft(scope, "thread", { text: "", skillIds: [] });
      const sent = first.cache.createSend(scope, "thread", storedSend(entry(), []));
      void first.cache.saveDraft(scope, "thread", { text: typed, skillIds: [] });
      leave(first.cache);
      await sent;
      first.close();
      const second = tabs.open().cache;
      const sends = await restore(second);
      return {
        draft: (await second.readDraft(scope, "thread")).text,
        sends: sends.map(({ send }) => send.text),
      };
    }

    test("the next text takes the place of the one that was sent", async () => {
      expect(await sendThenType("Next")).toEqual({ draft: "Next", sends: ["Hello"] });
    });

    test("the sent text goes also when the next one was cleared", async () => {
      expect(await sendThenType("")).toEqual({ draft: "", sends: ["Hello"] });
    });

    test("a removed conversation gets no text back", async () => {
      const left = await sendThenType("Next", (cache) => void cache.remove(scope, "thread"));
      expect(left).toEqual({ draft: "", sends: [] });
    });
  });

  test("a send never lists as a draft", async () => {
    const { cache } = tabs.open();
    await cache.createSend(scope, "thread", storedSend(entry(), []));
    await cache.createSend(scope, "draft:one", storedSend(entry(), []));
    expect(await cache.listDraftedThreads(scope)).toEqual(new Set());
    expect(await cache.listLocalDrafts(scope)).toEqual([]);
  });
});

test("an unchanged entry writes nothing", async () => {
  const { cache } = tabs.open();
  await cache.createSend(scope, "thread", storedSend(entry(), []));
  const puts = spyOn(IDBObjectStore.prototype, "put");
  await cache.updateSend(scope, "thread", storedSend(entry({ error: undefined }), []));
  expect(puts).not.toHaveBeenCalled();
});

describe("files", () => {
  const withFile = (state: "uploading" | "ready", change: Partial<PendingInput> = {}) =>
    entry({ submission: { ...entry().submission, attachments: [upload(state)] }, ...change });

  test("an uploaded file keeps its reference and its staging limits", () => {
    const restored = restoredInput(storedSend(withFile("ready"), []));
    expect(restored.submission.attachments).toMatchObject([{ key: "chip", reference }]);
    expect(canRetryInput(restored)).toBe(true);
  });

  test("an upload that ends after the send counts as uploaded", () => {
    const send = storedSend(withFile("uploading"), [upload("ready")]);
    expect(send).toMatchObject({ filesLost: false, attachments: [reference] });
  });

  test("a send that lost its file cannot go out without it", () => {
    const restored = restoredInput(storedSend(withFile("uploading"), []));
    expect(restored).toMatchObject({ state: "uncertain", error: LOST_FILES_ERROR });
    expect(canRetryInput(restored)).toBe(false);
  });

  test("an unconfirmed send names its files already, until Core refuses it", () => {
    const input = { ...payload, attachmentIds: ["resource"] };
    const restored = restoredInput(storedSend(withFile("uploading", { input }), []));
    expect(restored.state).toBe("uncertain");
    expect(canRetryInput(restored)).toBe(true);
    expect(canRetryInput({ ...restored, state: "rejected", input: undefined })).toBe(false);
  });
});

test("a conversation that was not created keeps its command and then moves to its thread", async () => {
  const first = tabs.open();
  const creation = { commandId: "create", title: "Hello", autoTitle: true, entry: entry() };
  await first.cache.createSend(scope, "draft:one", storedSend(creation.entry, [], creation));
  first.close();
  const second = tabs.open();
  const [restored] = await restore(second.cache);
  expect(restored?.threadId).toBe("draft:one");
  expect(restoredCreation(restored!.send)).toMatchObject({
    commandId: "create",
    title: "Hello",
    autoTitle: true,
    modelId: "openai/gpt-5.1",
    entry: { commandId: "command", text: "Hello", state: "uncertain", error: UNCERTAIN_SEND_ERROR },
  });
  await second.cache.updateSend(scope, "created", storedSend(entry(), []), "draft:one");
  second.close();
  const moved = await restore(tabs.open().cache);
  expect(moved.map((item) => [item.threadId, item.send.creation])).toEqual([
    ["created", undefined],
  ]);
});

describe("private text", () => {
  test("a sign-out deletes the sends and later changes do not bring them back", async () => {
    const first = tabs.open();
    await first.cache.createSend(scope, "thread", storedSend(entry(), []));
    await first.cache.purge(scope);
    await first.cache.updateSend(scope, "thread", storedSend(entry({ input: payload }), []));
    first.close();
    expect(await restore(tabs.open().cache)).toEqual([]);
  });

  test("a removed conversation takes only its own sends", async () => {
    const first = tabs.open();
    await first.cache.createSend(scope, "thread", storedSend(entry(), []));
    await first.cache.createSend(
      scope,
      "thread2",
      storedSend(entry({ commandId: "command2" }), []),
    );
    await first.cache.remove(scope, "thread");
    await first.cache.updateSend(scope, "thread", storedSend(entry({ input: payload }), []));
    first.close();
    const left = await restore(tabs.open().cache);
    expect(left.map((item) => item.threadId)).toEqual(["thread2"]);
  });

  function failWrites() {
    const put = IDBObjectStore.prototype.put;
    return spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
      this: IDBObjectStore,
      ...args
    ) {
      const request = put.apply(this, args);
      this.transaction.abort();
      return request;
    });
  }

  test("the send alone names its conversation, so that a page asks whether it still exists", async () => {
    const first = tabs.open();
    await first.cache.createSend(scope, "thread", storedSend(entry(), []));
    expect(await first.cache.threads(scope)).toEqual(["thread"]);
    first.close();
    expect(await tabs.open().cache.threads(scope)).toEqual(["thread"]);
  });

  test("a send that was never stored is not stored after another tab removed its conversation", async () => {
    const first = tabs.open();
    const failing = failWrites();
    await first.cache.createSend(scope, "thread", storedSend(entry(), []));
    failing.mockRestore();
    const second = tabs.open();
    await second.cache.remove(scope, "thread");
    await first.cache.updateSend(scope, "thread", storedSend(entry({ input: payload }), []));
    first.close();
    expect(await restore(second.cache)).toEqual([]);
  });

  describe("a send whose move to its conversation failed", () => {
    async function failMove() {
      const first = tabs.open();
      await first.cache.createSend(scope, "draft", storedSend(entry(), []));
      const failing = failWrites();
      await first.cache.updateSend(scope, "thread", storedSend(entry(), []), "draft");
      failing.mockRestore();
      return first;
    }

    test("leaves no text that the removal of the conversation misses", async () => {
      const first = await failMove();
      await first.cache.remove(scope, "thread");
      first.close();
      expect(await restore(tabs.open().cache)).toEqual([]);
    });

    test("does not return after another tab removed the conversation", async () => {
      const first = await failMove();
      const second = tabs.open();
      await second.cache.remove(scope, "thread");
      await first.cache.updateSend(scope, "thread", storedSend(entry({ input: payload }), []));
      first.close();
      expect(await restore(second.cache)).toEqual([]);
    });
  });

  test.each(["purge", "remove"] as const)(
    "a %s in another tab is not undone by the tab that sent it",
    async (action) => {
      const first = tabs.open();
      await first.cache.createSend(scope, "thread", storedSend(entry(), []));
      const second = tabs.open();
      if (action === "purge") await second.cache.purge(scope);
      else await second.cache.remove(scope, "thread");
      await first.cache.updateSend(scope, "thread", storedSend(entry({ input: payload }), []));
      await first.cache.updateSend(scope, "thread2", storedSend(entry(), []), "thread");
      first.close();
      expect(await restore(tabs.open().cache)).toEqual([]);
    },
  );

  test("a sign-out during the restore hands over nothing", async () => {
    const first = tabs.open();
    await first.cache.createSend(scope, "thread", storedSend(entry(), []));
    first.close();
    const { cache } = tabs.open();
    const [restored] = await Promise.all([restore(cache), cache.purge(scope)]);
    expect(restored).toEqual([]);
    expect(await restore(cache)).toEqual([]);
  });

  test("another user of this browser does not see a send", async () => {
    const first = tabs.open();
    await first.cache.createSend(scope, "thread", storedSend(entry(), []));
    first.close();
    expect(await restore(tabs.open().cache, { ...scope, principalId: "other" })).toEqual([]);
  });
});

describe("several tabs", () => {
  test("a send of an open tab stays in that tab", async () => {
    const first = tabs.open();
    await first.cache.createSend(scope, "thread", storedSend(entry(), []));
    const second = tabs.open();
    expect(await restore(second.cache)).toEqual([]);
    await second.cache.deleteSend(scope, "thread", "command");
    second.close();
    first.close();
    expect(await restore(tabs.open().cache)).toHaveLength(1);
  });

  test("only one of two new tabs gets the send of a closed one", async () => {
    const first = tabs.open();
    await first.cache.createSend(scope, "thread", storedSend(entry(), []));
    first.close();
    const received = await Promise.all([restore(tabs.open().cache), restore(tabs.open().cache)]);
    expect(received.flat()).toHaveLength(1);
  });

  test("a page that is still ending hands over its send when it is gone", async () => {
    const first = tabs.open();
    await first.cache.createSend(scope, "thread", storedSend(entry(), []));
    const received = Promise.withResolvers<ThreadSend[]>();
    await tabs.open().cache.restoreSends(scope, received.resolve);
    first.close();
    expect(await received.promise).toHaveLength(1);
  });
});

test("without locks a send stays in memory, as another tab could show it as failed", async () => {
  const cache = new WebNativeCache({ indexedDB: factory, locks: null });
  await cache.createSend(scope, "thread", storedSend(entry(), []));
  expect(await restore(tabs.open().cache)).toEqual([]);
  cache.close();
});
