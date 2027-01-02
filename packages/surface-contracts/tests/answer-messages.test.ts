import { expect, it } from "bun:test";

import { AnswerMessages } from "../src/answer-messages";

const refOf = (messageId: string) =>
  ({ platform: "discord", channelId: "chan", messageId }) as const;

it("records a message before it exists, and keeps it until it is removed", () => {
  const stored = new Map<string, unknown>();
  const messages = new AnswerMessages([], {
    save: (message) => void stored.set(message.key, message),
    remove: ({ key }) => void stored.delete(key),
  });

  const { key } = messages.claim("final:0");
  expect(stored.get(key)).toMatchObject({ part: "final:0" });
  expect(messages.claim("final:0").key).toBe(key);
  expect(messages.recheckDelayMs()).toBe(0);

  messages.created(key, refOf("m_1"));
  expect(messages.recheckDelayMs()).toBeNull();

  messages.discard(() => true);
  expect(messages.find("final:0")).toBeUndefined();
  expect(stored.get(key)).toMatchObject({ part: null, ref: refOf("m_1") });
  expect(messages.recheckDelayMs()).toBe(0);

  messages.removedRef(refOf("m_1"));
  expect(stored.size).toBe(0);
  expect(messages.wasRemoved(refOf("m_1"))).toBe(true);
  expect(messages.recheckDelayMs()).toBeNull();
});

it("gives a key that fits into a Discord nonce", () => {
  expect(new AnswerMessages().claim("final:0").key.length).toBeLessThanOrEqual(25);
});

it("keeps the original nonce and transcript link when taking the same message again", () => {
  const writes: string[] = [];
  const messages = new AnswerMessages([], {
    save: ({ key }) => void writes.push(key),
    remove: ({ key }) => void writes.push(key),
  });
  const { key } = messages.claim("final:0");
  messages.created(key, refOf("m_1"));
  messages.take("final:0", refOf("m_1"));
  expect(writes).toEqual([key, key]);
  expect(messages.wasRemoved(refOf("m_1"))).toBe(false);
});

it("drops the obsolete nonce without unlinking a message still in use", () => {
  const removed: (string | undefined)[] = [];
  const messages = new AnswerMessages([], {
    save: () => {},
    remove: ({ ref }) => void removed.push(ref?.messageId),
  });
  const ref = refOf("m_1");
  const { key } = messages.claim("preview:0:0");
  messages.created(key, ref);
  messages.created(messages.claim("final:0").key, ref);
  messages.removed(key);
  expect(removed).toEqual([undefined]);
  expect(messages.wasRemoved(ref)).toBe(false);
  expect(messages.find("final:0")?.ref).toEqual(ref);
});

it("discards a message without a record, unless it can be one whose creation is recorded", () => {
  const messages = new AnswerMessages();
  messages.created(messages.claim("final:0").key, refOf("m_1"));
  const { key } = messages.claim("final:1");

  messages.discardUnrecorded([refOf("m_1"), refOf("m_2")]);
  expect(messages.list()).toHaveLength(2);

  messages.removed(key);
  messages.discardUnrecorded([refOf("m_1"), refOf("m_2")]);
  expect(messages.list()).toMatchObject([
    { part: "final:0", ref: refOf("m_1") },
    { part: null, ref: refOf("m_2") },
  ]);
});

it("gives a part the message that already shows it", () => {
  const removed: string[] = [];
  const messages = new AnswerMessages([], {
    save: () => {},
    remove: ({ ref }) => void removed.push(ref?.messageId ?? "unheard"),
  });
  messages.discardUnrecorded([refOf("m_1")]);
  messages.claim("final:0");

  messages.take("final:0", refOf("m_1"));
  messages.take(null, refOf("m_2"));

  expect(messages.list()).toMatchObject([
    { part: "final:0", ref: refOf("m_1") },
    { part: null, ref: refOf("m_2") },
  ]);
  expect(removed).toEqual(["unheard"]);
});
