import { expect, test } from "bun:test";
import { RecordedChooser } from "../../engine/decisions";
import { Simulation } from "../../engine/simulation";
import { SimulatedChat } from "../chat";
import { react } from "./reactions";
import { DiscordServer, type Reply } from "./server";
import { answerTo, isUnfinished, leftoversFor, leftoversIn } from "./view";

const CHANNEL = "channel-1";
const SUPPRESSED = 1 << 12;
const CANCEL = [
  { type: 1, components: [{ type: 2, style: 4, custom_id: "lilac_cancel:v2:1:m:2" }] },
];

function open() {
  const limits = { events: 1_000, eventsPerInstant: 1_000, virtualMs: 60 * 60_000 };
  const simulation = new Simulation(new RecordedChooser({}), limits);
  const server = new DiscordServer(simulation, {
    botName: "lilac",
    channels: [CHANNEL],
    users: ["user", "other"],
    direct: false,
  });
  const channel = server.idOf(CHANNEL);
  const say = (name: string, text = name) =>
    server.write({ name, channel: CHANNEL, text, user: "user" });
  const answer = (body: object): Reply => server.create(channel, body, []);
  const after = async (ms: number): Promise<void> => {
    simulation.schedule({ id: "later", at: simulation.now + ms, owner: undefined, run() {} });
    await simulation.step([]);
  };
  return { server, channel, say, answer, after };
}

const reference = (id: string) => ({ message_reference: { message_id: id } });
const codeOf = ({ status, body }: Reply) => [status, (body as { code?: number } | undefined)?.code];

test("IDs grow with time and are never the same", async () => {
  const { server, say, after } = open();
  const first = say("message-1");
  const second = say("message-2");
  await after(5_000);
  const third = say("message-3");
  expect(BigInt(second.id)).toBeGreaterThan(BigInt(first.id));
  expect((BigInt(third.id) >> 22n) - (BigInt(first.id) >> 22n)).toBe(5_000n);
  expect(server.named(`discord:${server.idOf(CHANNEL)}:${third.id}`)).toBe(
    "discord:channel-1:message-3",
  );
});

test("a page has the newest messages first, and at most 100", () => {
  const { server, channel, say } = open();
  for (let index = 1; index <= 120; index += 1) say(`message-${index}`);
  server.delete(server.idOf("message-118"));
  const names = (page: object): readonly string[] =>
    (server.page(channel, page).body as ReadonlyArray<{ id: string }>).map(({ id }) =>
      server.named(id).replace("message-", ""),
    );
  expect(names({ limit: 3 })).toEqual(["120", "119", "117"]);
  expect(names({})).toHaveLength(50);
  expect(names({ limit: 2, before: server.idOf("message-4") })).toEqual(["3", "2"]);
  expect(names({ limit: 2, after: server.idOf("message-4") })).toEqual(["6", "5"]);
  expect(names({ limit: 4, around: server.idOf("message-4") })).toEqual(["6", "5", "4", "3", "2"]);
  expect(codeOf(server.page(channel, { limit: 101 }))).toEqual([400, 50_035]);
  expect(codeOf(server.page(server.guildId, {}))).toEqual([404, 10_003]);
});

test("a nonce that must be unique brings back the first message for some minutes", async () => {
  const { server, answer, after } = open();
  const body = { content: "once", nonce: "1", enforce_nonce: true };
  const idOf = ({ body: sent }: Reply) => (sent as { id: string }).id;
  const first = idOf(answer(body));
  expect(idOf(answer(body))).toBe(first);
  server.delete(first);
  expect(idOf(answer(body))).toBe(first);
  expect(idOf(answer({ ...body, enforce_nonce: false }))).not.toBe(first);
  await after(10 * 60_000);
  expect(idOf(answer(body))).not.toBe(first);
});

test("Discord refuses what is too long, empty, or about a message that is gone", () => {
  const { server, say, answer } = open();
  expect(codeOf(answer({ content: "x".repeat(2_001) }))).toEqual([400, 50_035]);
  expect(codeOf(answer({ embeds: [{ description: "x".repeat(4_097) }] }))).toEqual([400, 50_035]);
  expect(codeOf(answer({ content: "" }))).toEqual([400, 50_006]);
  const { id } = say("message-1");
  server.delete(id);
  expect(codeOf(server.edit(id, { content: "late" }))).toEqual([404, 10_008]);
  expect(codeOf(server.delete(id))).toEqual([404, 10_008]);
  expect(codeOf(answer({ content: "late", ...reference(id) }))).toEqual([400, 50_035]);
});

test("a user sees the parts of an answer as one text, and a preview only while there is nothing else", () => {
  const { server, say, answer } = open();
  const { id } = say("message-1");
  const preview = {
    embeds: [{ description: "one ⚪", color: 0xffff00 }],
    components: CANCEL,
    flags: SUPPRESSED,
    ...reference(id),
  };
  answer(preview);
  const early = answerTo(server, "message-1");
  expect(early).toMatchObject({ text: "one", unfinished: true });
  expect(early.cancelButton).toBeDefined();

  const first = answer({ content: "one", ...reference(id) });
  answer({ content: "two", ...reference((first.body as { id: string }).id) });
  answer({ content: "three" });
  answer({ content: "[LILAC_SESSION_DIVIDER] (by user)" });
  say("message-2");
  expect(answerTo(server, "message-1")).toMatchObject({
    text: "one\ntwo\nthree",
    unfinished: false,
  });
  expect(answerTo(server, "message-2").parts).toEqual([]);

  const left = () => leftoversFor(server, "message-1").map(({ name }) => name);
  expect(left()).toEqual(["reply-1"]);
  server.edit(server.idOf("reply-1"), { embeds: [{ description: "one" }], components: [] });
  expect(isUnfinished(server.get("reply-1")!)).toBe(false);
  expect(left()).toEqual(["reply-1"]);
  expect(leftoversIn(server, CHANNEL).map(({ name }) => name)).toEqual(["reply-1"]);
  server.delete(server.idOf("reply-1"));
  expect(left()).toEqual([]);
});

test("what the chat remembers follows each change of a message, and of what Core says of it", () => {
  const limits = { events: 10, eventsPerInstant: 10, virtualMs: 60_000 };
  const simulation = new Simulation(new RecordedChooser({}), limits);
  const options = { channels: 1, direct: false, outages: false, output: "preview" } as const;
  const chat = new SimulatedChat(simulation, options);
  const { server } = chat;
  chat.write({ channel: CHANNEL, id: "message-1", text: "one" });
  expect(chat.answers).toEqual([]);
  expect(chat.leftoversIn(CHANNEL)).toEqual([]);

  const asked = reference(server.idOf("message-1"));
  server.create(server.idOf(CHANNEL), { content: "*Replying...*", ...asked }, []);
  const id = server.idOf("reply-1");
  expect(chat.leftoversIn(CHANNEL)).toEqual(["reply-1"]);
  chat.assign("reply-1", "request");
  expect(chat.finishedFor("request")).toBe("");
  server.edit(id, { content: "answer" });
  expect(chat.finishedFor("request")).toBe("answer");
  expect(chat.leftoversIn(CHANNEL)).toEqual([]);

  server.create(server.idOf(CHANNEL), { content: "card", flags: SUPPRESSED, ...asked }, []);
  expect(chat.leftoversIn(CHANNEL)).toEqual(["reply-2"]);
  chat.setAside("reply-2");
  expect(chat.leftoversIn(CHANNEL)).toEqual([]);

  chat.sendsAside("unheard card");
  const unheard = { embeds: [{ description: "unheard card" }], flags: SUPPRESSED, ...asked };
  server.create(server.idOf(CHANNEL), unheard, []);
  expect(chat.leftoversIn(CHANNEL)).toEqual([]);
  server.create(server.idOf(CHANNEL), unheard, []);
  expect(chat.leftoversIn(CHANNEL)).toEqual(["reply-4"]);
  for (const name of ["reply-3", "reply-4"]) server.delete(server.idOf(name));

  const before = chat.answers;
  expect(chat.answers).toBe(before);
  react(server, { message: "reply-1", user: "user", emoji: "+1" });
  expect(chat.answers).not.toBe(before);
  server.delete(id);
  expect(chat.answers.map((answer) => answer.id)).toEqual(["reply-2"]);
  expect(chat.finishedFor("request")).toBe("");
});

test("an ID without a name gets the name that it has later", () => {
  const { server, say } = open();
  const next = `${BigInt(say("message-1").id) + 1n}`;
  expect(server.named(`to ${next}`)).toBe("to unknown");
  expect(say("message-2").id).toBe(next);
  expect(server.named(`to ${next}`)).toBe("to message-2");
});

test("a message below the cancelled answer to another request is not a part of it", () => {
  const { server, channel, say, answer } = open();
  const { id } = say("message-1");
  answer({
    content: "Cancelled.",
    flags: SUPPRESSED,
    message_reference: { message_id: id, channel_id: channel },
  });
  say("message-2");
  answer({ content: "two" });
  const requests = new Map([["reply-1", "message-1"]]);
  const left = () =>
    leftoversIn(server, CHANNEL, {
      requestOf: (name) => requests.get(name),
      isAside: () => false,
    }).map(({ name }) => name);

  expect(left()).toEqual(["reply-1"]);
  requests.set("reply-2", "message-1");
  expect(left()).toEqual(["reply-1"]);
  requests.set("reply-2", "message-2");
  expect(left()).toEqual([]);
});

test("the final answer to another request leaves no preview behind, below the same message", () => {
  const { server, channel, say, answer } = open();
  const { id } = say("message-1");
  const toMessage = { message_reference: { message_id: id, channel_id: channel } };
  answer({ content: "one", ...toMessage });
  answer({ content: "Cancelled.", flags: SUPPRESSED, ...toMessage });
  const requests = new Map([["reply-1", "message-0"]]);
  const left = () =>
    leftoversIn(server, CHANNEL, {
      requestOf: (name) => requests.get(name),
      isAside: () => false,
    }).map(({ name }) => name);

  expect(left()).toEqual(["reply-2"]);
  requests.set("reply-2", "message-1");
  expect(left()).toEqual([]);
  requests.set("reply-2", "message-0");
  expect(left()).toEqual(["reply-2"]);
});

test("a card or a message of a tool is not the final answer beside a preview", () => {
  const { server, channel, say, answer } = open();
  const { id } = say("message-1");
  const toMessage = { message_reference: { message_id: id, channel_id: channel } };
  answer({ content: "Cancelled.", flags: SUPPRESSED, ...toMessage });
  answer({ embeds: [{ description: "**Question cancelled**" }], ...toMessage });
  answer({ content: "note" });
  const asides = new Set(["reply-2", "reply-3"]);
  const left = () =>
    leftoversIn(server, CHANNEL, {
      requestOf: () => undefined,
      isAside: (name) => asides.has(name),
    }).map(({ name }) => name);

  expect(left()).toEqual([]);
  answer({ content: "the final answer" });
  expect(left()).toEqual(["reply-1"]);
});
