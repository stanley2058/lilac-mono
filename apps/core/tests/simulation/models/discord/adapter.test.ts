import { afterAll, expect, test } from "bun:test";
import type { SurfaceOutputStream } from "@stanley2058/lilac-surface-contracts/adapter";
import type { AdapterEvent } from "@stanley2058/lilac-surface-contracts/events";
import type { MsgRef } from "@stanley2058/lilac-surface-contracts/types";
import { RecordedChooser, type Decisions } from "../../engine/decisions";
import { SimulatedProcess } from "../../engine/process";
import { runCase, type Scenario } from "../../engine/run-case";
import type { Generation } from "../../engine/simulation";
import { loadCoreProduction, loadProduction } from "../../production";
import { chatConfig, createChatAdapter, SimulatedChat, type ChatOutput } from "../chat";

const production = await loadProduction();
const CHANNEL = "channel-1";

type Stage = {
  readonly life: string;
  readonly chat: SimulatedChat;
  readonly adapter: ReturnType<typeof createChatAdapter>["adapter"];
  readonly store: ReturnType<typeof createChatAdapter>["searchStore"];
  /** The IDs of what the output created, in every life. */
  readonly posted: MsgRef[];
  /** Waits until the adapter has told of this event. */
  hears(what: string): Promise<void>;
  start(messageId: string, resumeAt?: MsgRef): Promise<SurfaceOutputStream>;
};

type Play = {
  readonly output?: ChatOutput;
  readonly outages?: boolean;
  readonly decisions?: Decisions;
  readonly script: (stage: Stage) => Promise<void>;
};

const used = new Set<string>();
afterAll(() => expect([...used].filter((key) => /\d{17,}/u.test(key))).toEqual([]));

/** Runs a script against production's adapter, in every life of Core until one of them reaches its end. */
async function play({ output = "preview", outages = false, decisions = {}, script }: Play) {
  let chat!: SimulatedChat;
  const heard: string[] = [];
  const posted: MsgRef[] = [];
  let done = false;
  const scenario: Scenario = {
    name: "adapter",
    limits: { events: 20_000, eventsPerInstant: 2_000, virtualMs: 60 * 60_000 },
    recoveryMs: 10 * 60_000,
    rates: {},
    parameters: () => ({}),
    exhaustive: [],
    simpler: () => [],
    async create({ simulation, directory }) {
      const core = await loadCoreProduction(production);
      chat = new SimulatedChat(simulation, { channels: 1, direct: false, outages, output });
      const discord = chatConfig(chat, directory);
      const config = core.config.parseCoreConfigV2ToUniversal({ agent: {}, surface: { discord } });
      const session = { platform: "discord", channelId: chat.server.idOf(CHANNEL) } as const;
      const boot = (generation: Generation): void => {
        const waiting = new Map<string, () => void>();
        const hear = (event: AdapterEvent): void => {
          if (!event.type.startsWith("adapter.message.")) return;
          const ref =
            "message" in event ? event.message.ref : (event as { messageRef: MsgRef }).messageRef;
          const what = `${event.type.slice("adapter.message.".length)} ${chat.named(ref.messageId)}`;
          heard.push(`${generation.id} ${what}`);
          waiting.get(what)?.();
        };
        generation.task("script", async () => {
          const connected = createChatAdapter({
            generation,
            chat,
            core,
            config,
            directory,
            fatal: (error) => simulation.defect(error.message),
          });
          const { adapter, searchStore } = connected;
          await connected.startIndexer();
          await adapter.subscribe(hear);
          await adapter.connect();
          await script({
            life: generation.id,
            chat,
            adapter,
            store: searchStore,
            posted,
            hears(what) {
              if (heard.includes(`${generation.id} ${what}`)) return Promise.resolve();
              const { promise, resolve } = Promise.withResolvers<void>();
              waiting.set(what, resolve);
              return promise;
            },
            async start(messageId, resumeAt) {
              const started = await adapter.startOutput(session, {
                replyTo: { ...session, messageId: chat.server.idOf(messageId) },
                requestId: `discord:${session.channelId}:${chat.server.idOf(messageId)}`,
                ...(resumeAt ? { resumeAt } : {}),
                onMessageCreated: (ref) => void posted.push(ref),
              });
              if (started.isErr()) throw started.error;
              return started.value;
            },
          });
          done = true;
        });
      };
      const process = new SimulatedProcess(simulation, "core", boot);
      process.startAfter(0);
      return {
        processes: [process],
        submitted: true,
        check() {},
        afterFaults() {},
        outstanding: () => (done ? [] : ["the script"]),
        probe() {},
        close() {},
      };
    },
  };
  const chooser = new RecordedChooser(decisions);
  const run = await runCase({ scenario, production, parameters: {}, chooser, sharedHost: true });
  expect(run.outcome).toEqual({ kind: "passed" });
  expect(Object.keys(decisions).filter((key) => !(key in run.decisions))).toEqual([]);
  for (const { key } of run.points) used.add(key);
  return { chat, heard, trace: run.trace };
}

const ask = (chat: SimulatedChat, id: string): void =>
  chat.write({ channel: CHANNEL, id, text: `@lilac ${id}` });
const words = (count: number): string =>
  Array.from({ length: count }, (_, index) => `word-${index + 1}`).join(" ");
const flat = (text: string): string => text.replace(/\s+/gu, " ").trim();

async function writeText(output: SurfaceOutputStream, text: string): Promise<void> {
  const pushed = await output.push({ type: "text.delta", delta: text });
  if (pushed.isErr()) throw pushed.error;
  const finished = await output.finish();
  if (finished.isErr()) throw finished.error;
}

/** Answers message-1 with a text, after an earlier life or not. */
const answerWith =
  (text: string) =>
  async ({ life, chat, hears, posted, start }: Stage): Promise<void> => {
    if (life === "core#1") {
      ask(chat, "message-1");
      await hears("created message-1");
    }
    await writeText(await start("message-1", posted.at(-1)), text);
  };

test.each(["default", "preview", "inline"] as const)(
  "a long answer reaches the user in parts, shown as %s",
  async (output) => {
    const text = words(900);
    const { chat } = await play({ output, script: answerWith(text) });
    const answer = chat.answerTo("message-1");
    expect(answer.parts.length).toBeGreaterThan(1);
    expect(flat(answer.text)).toBe(text);
    expect(answer).toMatchObject({ unfinished: false, cancelButton: undefined });
    expect(chat.leftoversIn(CHANNEL)).toEqual([]);
  },
);

test("the adapter tells of messages, edits and deletions, and indexes them", async () => {
  const { heard } = await play({
    async script({ chat, hears, store }) {
      ask(chat, "message-1");
      await hears("created message-1");
      chat.edit("message-1", "another text");
      await hears("updated message-1");
      ask(chat, "message-2");
      await hears("created message-2");
      const indexed = store.getIndexedMessage({
        channelId: chat.server.idOf(CHANNEL),
        messageId: chat.server.idOf("message-1"),
      });
      expect(indexed?.text).toBe("another text");
      chat.delete("message-1");
      await hears("deleted message-1");
    },
  });
  expect(heard).toEqual([
    "core#1 created message-1",
    "core#1 updated message-1",
    "core#1 created message-2",
    "core#1 deleted message-1",
  ]);
});

test.each([
  { fate: "twice", hears: true },
  { fate: "dropped", hears: true },
  { fate: "reconnect", hears: true },
  { fate: "forgotten", hears: false },
])("a session that ends with $fate brings the message back: $hears", async ({ fate, hears }) => {
  const { heard } = await play({
    decisions: { "gateway:core#1<create(message-2)": fate },
    async script(stage) {
      ask(stage.chat, "message-1");
      await stage.hears("created message-1");
      ask(stage.chat, "message-2");
      if (hears) return stage.hears("created message-2");
      // Then the client has a new session, and Discord tells it what happens from then on.
      // test-wait-justification: virtual time, which the simulation moves on by itself
      await Bun.sleep(30_000);
      ask(stage.chat, "message-3");
      await stage.hears("created message-3");
    },
  });
  const second = heard.filter((line) => line.endsWith("created message-2"));
  expect(second).toHaveLength(hears ? 1 : 0);
});

test.each(["429", "refused", "reply-lost", "500", "500-done"])(
  "a final message whose request meets %s is there once",
  async (fate) => {
    const { chat, trace } = await play({
      output: "default",
      decisions: { "net:core#1>discord/create(channel-1)": fate },
      script: answerWith("done"),
    });
    expect(chat.repliesTo("message-1").map(({ text }) => text)).toEqual(["done"]);
    expect(trace.join("\n")).toContain("discord/create(channel-1)~2 = 200");
  },
);

test("an edit of the preview that fails for good does not keep the answer from the user", async () => {
  const { chat, trace } = await play({
    outages: true,
    decisions: { "net:core#1>discord/edit(reply-1)": "down-30000" },
    script: answerWith("done"),
  });
  expect(trace.filter((line) => line.endsWith("discord/edit(reply-1) = 503"))).toHaveLength(1);
  expect(chat.answerTo("message-1")).toMatchObject({ text: "done", unfinished: false });
  expect(chat.leftoversIn(CHANNEL)).toEqual([]);
});

test("a preview that a user deletes does not take the answer with it", async () => {
  const { chat } = await play({
    async script({ chat, hears, start }) {
      ask(chat, "message-1");
      await hears("created message-1");
      const output = await start("message-1");
      const pushed = await output.push({ type: "text.delta", delta: "first " });
      expect(pushed.isOk()).toBe(true);
      expect(chat.answerTo("message-1")).toMatchObject({ text: "first", unfinished: true });
      chat.delete("reply-1");
      await writeText(output, "second");
    },
  });
  expect(chat.answerTo("message-1").text).toBe("first second");
  expect(chat.leftoversIn(CHANNEL)).toEqual([]);
});

test("a crash between the final message and the end of its preview leaves the preview", async () => {
  const { chat } = await play({
    decisions: {
      "crash:core@core#1<discord/create(channel-1)~2.response arrives": 1_000,
      "unsent:core#1>discord/delete(reply-1)": "unsent",
    },
    script: answerWith("done"),
  });
  expect(chat.answerTo("message-1")).toMatchObject({ text: "done", unfinished: false });
  expect(chat.leftoversIn(CHANNEL)).toEqual(["reply-1"]);
});

test("a crash after the first message makes it the preview of the next Core", async () => {
  const { chat, trace } = await play({
    decisions: { "crash:core@core#1<discord/create(channel-1).response arrives": 1_000 },
    script: answerWith("done"),
  });
  expect(trace.join("\n")).toContain("core#2>discord/edit(reply-1) = 200");
  expect(chat.answerTo("message-1")).toMatchObject({ text: "done", unfinished: false });
  expect(chat.leftoversIn(CHANNEL)).toEqual([]);
});

test("a user can cancel with the button of the preview, and with the command of the message", async () => {
  await play({
    async script({ adapter, chat, hears, start }) {
      const cancelled = Promise.withResolvers<string>();
      await adapter.subscribe((event) => {
        if (event.type === "adapter.request.cancel") cancelled.resolve(chat.named(event.requestId));
      });
      ask(chat, "message-1");
      await hears("created message-1");
      const output = await start("message-1");
      await output.push({ type: "text.delta", delta: "first" });
      expect(chat.repliesTo("message-1")[0]!.cancels).toBe("discord:channel-1:message-1");
      chat.pressCancel("reply-1");
      expect(await cancelled.promise).toBe("discord:channel-1:message-1");
      const aborted = await output.abort("cancel");
      expect(aborted.isOk()).toBe(true);
      expect(chat.leftoversIn(CHANNEL)).toEqual([]);
    },
  });
});
