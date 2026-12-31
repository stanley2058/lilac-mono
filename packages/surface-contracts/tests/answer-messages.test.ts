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
