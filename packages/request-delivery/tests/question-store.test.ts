import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { QuestionInput } from "@stanley2058/lilac-surface-contracts/question-domain";
import { SqliteQuestionStore } from "../src/question-store";

const temporaryDirectories: string[] = [];

async function createStore(onCreated: (dbPath: string) => void = () => undefined) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "lilac-question-store-"));
  temporaryDirectories.push(directory);
  const dbPath = path.join(directory, "request-delivery.db");
  const owner = new Database(dbPath, { create: true, strict: true });
  owner.run(`
    CREATE TABLE request_delivery_records (
      request_delivery_id TEXT PRIMARY KEY NOT NULL
    ) STRICT
  `);
  owner.run("INSERT INTO request_delivery_records (request_delivery_id) VALUES (?)", [
    "delivery-1",
  ]);
  owner.close();
  onCreated(dbPath);
  return new SqliteQuestionStore({ dbPath, now: () => 1_000 });
}

const questions: QuestionInput = {
  questions: [
    {
      id: "environment",
      header: "Environment",
      question: "Where should this run?",
      options: [
        { id: "staging", label: "Staging", description: "Use staging." },
        { id: "production", label: "Production", description: "Use production." },
      ],
    },
    {
      id: "timing",
      header: "Timing",
      question: "When should this run?",
      options: [
        { id: "now", label: "Now", description: "Run now." },
        { id: "later", label: "Later", description: "Run later." },
      ],
    },
  ],
};

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map(async (directory) => await fs.rm(directory, { recursive: true, force: true })),
  );
});

describe("SQLite question store", () => {
  it("maps display indexes back to stable option IDs and takes each prompt token once", async () => {
    const store = await createStore();
    const created = store.create({
      questionCallId: "call-1",
      requestDeliveryId: "delivery-1",
      requestId: "request-1",
      toolCallId: "tool-call-1",
      sessionId: "channel-1",
      userId: "user-1",
      questionInput: questions,
      tokens: [
        {
          tokenSha256: "first-token",
          questionIndex: 0,
          kind: "option",
          optionIndex: 2,
        },
      ],
    });
    expect(created.status).toBe("ok");
    store.bindMessage("call-1", "message-1");

    const first = store.applyAnswer({
      tokenSha256: "first-token",
      platform: "discord",
      channelId: "channel-1",
      messageId: "message-1",
      userId: "user-1",
      answer: { kind: "option", optionIndex: 2 },
      nextTokens: [
        { tokenSha256: "custom-token", questionIndex: 1, kind: "custom", optionIndex: null },
      ],
    });
    expect(first.status).toBe("ok");
    if (first.status === "error" || first.value.disposition !== "accepted") return;
    expect(first.value.call).toMatchObject({
      currentIndex: 1,
      state: "pending",
      answers: [{ questionId: "environment", answer: { kind: "option", optionId: "production" } }],
    });
    expect(
      store.applyAnswer({
        tokenSha256: "first-token",
        platform: "discord",
        channelId: "channel-1",
        messageId: "message-1",
        userId: "user-1",
        answer: { kind: "option", optionIndex: 2 },
        nextTokens: [],
      }),
    ).toEqual(
      expect.objectContaining({
        status: "ok",
        value: { disposition: "stale", questionCallId: "call-1" },
      }),
    );

    const final = store.applyAnswer({
      tokenSha256: "custom-token",
      platform: "discord",
      channelId: "channel-1",
      messageId: "message-1",
      userId: "user-1",
      answer: { kind: "custom", text: "After the release window" },
      nextTokens: [],
    });
    expect(final.status).toBe("ok");
    if (final.status === "error" || final.value.disposition !== "accepted") return;
    expect(final.value.call).toMatchObject({
      state: "answered",
      answers: [
        { questionId: "environment", answer: { kind: "option", optionId: "production" } },
        { questionId: "timing", answer: { kind: "custom", text: "After the release window" } },
      ],
    });

    store.close();
  });

  it("binds a call to its intended Discord user and session", async () => {
    const store = await createStore();
    store.create({
      questionCallId: "call-2",
      requestDeliveryId: "delivery-1",
      requestId: "request-1",
      toolCallId: "tool-call-2",
      sessionId: "channel-1",
      userId: "user-1",
      questionInput: questions,
      tokens: [
        {
          tokenSha256: "bound-token",
          questionIndex: 0,
          kind: "option",
          optionIndex: 1,
        },
      ],
    });
    store.bindMessage("call-2", "message-1");

    const wrongUser = store.applyAnswer({
      tokenSha256: "bound-token",
      platform: "discord",
      channelId: "channel-1",
      messageId: "message-1",
      userId: "user-2",
      answer: { kind: "option", optionIndex: 1 },
      nextTokens: [],
    });
    const otherSession = store.applyAnswer({
      tokenSha256: "bound-token",
      platform: "discord",
      channelId: "channel-2",
      messageId: "message-1",
      userId: "user-1",
      answer: { kind: "option", optionIndex: 1 },
      nextTokens: [],
    });
    const otherCopy = store.applyAnswer({
      tokenSha256: "bound-token",
      platform: "discord",
      channelId: "channel-1",
      messageId: "message-2",
      userId: "user-1",
      answer: { kind: "option", optionIndex: 1 },
      nextTokens: [],
    });

    expect(wrongUser).toEqual(
      expect.objectContaining({ status: "ok", value: { disposition: "unauthorized" } }),
    );
    expect(otherSession.unwrap()).toEqual({ disposition: "unauthorized" });
    expect(otherCopy.unwrap()).toMatchObject({
      disposition: "accepted",
      call: { messageId: "message-1" },
    });

    store.close();
  });

  it("keeps a card due until it shows what its question has become", async () => {
    const store = await createStore();
    const created = store
      .create({
        questionCallId: "call-4",
        requestDeliveryId: "delivery-1",
        requestId: "request-1",
        toolCallId: "tool-call-4",
        sessionId: "channel-1",
        userId: "user-1",
        questionInput: questions,
        tokens: [],
      })
      .unwrap();
    const due = () =>
      store
        .listDueCards()
        .unwrap()
        .calls.map(({ state }) => state);
    expect(due()).toEqual([]);

    store.interruptPending().unwrap();
    expect(due()).toEqual(["interrupted"]);
    store.markCardShown(created).unwrap();
    expect(due()).toEqual(["interrupted"]);
    store.markCardShown({ ...created, state: "interrupted" }).unwrap();
    expect(due()).toEqual([]);
    store.close();
  });

  it("opens the questions of a release without due cards", async () => {
    let dbPath = "";
    const store = await createStore((created) => {
      dbPath = created;
    });
    store.close();
    const older = new Database(dbPath);
    older.run("ALTER TABLE agent_question_calls DROP COLUMN card_due");
    older.close();

    const reopened = new SqliteQuestionStore({ dbPath });
    expect(reopened.listDueCards().unwrap().calls).toEqual([]);
    reopened.close();
  });

  it("rejects an answer that it could not read back and keeps the prompt open", async () => {
    const store = await createStore();
    store.create({
      questionCallId: "call-3",
      requestDeliveryId: "delivery-1",
      requestId: "request-1",
      toolCallId: "tool-call-3",
      sessionId: "channel-1",
      userId: "user-1",
      questionInput: questions,
      tokens: [
        { tokenSha256: "custom-token", questionIndex: 0, kind: "custom", optionIndex: null },
      ],
    });
    store.bindMessage("call-3", "message-1");
    const answer = (text: string) =>
      store.applyAnswer({
        tokenSha256: "custom-token",
        platform: "discord",
        channelId: "channel-1",
        messageId: "message-1",
        userId: "user-1",
        answer: { kind: "custom", text },
        nextTokens: [],
      });

    for (const text of ["", "\u{1f600}".repeat(2_001)]) {
      const rejected = answer(text);
      expect(rejected.isErr() && rejected.error).toMatchObject({
        _tag: "QuestionStoreFailed",
        code: "INVALID_ANSWER",
      });
    }
    expect(store.getById("call-3").unwrap()).toMatchObject({ currentIndex: 0, answers: [] });

    const longest = "\u{1f600}".repeat(2_000);
    expect(answer(longest).unwrap().disposition).toBe("accepted");
    expect(store.getById("call-3").unwrap()).toMatchObject({
      currentIndex: 1,
      answers: [{ answer: { kind: "custom", text: longest } }],
    });
    store.close();
  });
});

it("refuses the questions of a release that knew only Discord", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "lilac-question-old-"));
  temporaryDirectories.push(directory);
  const dbPath = path.join(directory, "delivery.db");
  const older = new Database(dbPath);
  older.run(`CREATE TABLE agent_question_calls (
    question_call_id TEXT PRIMARY KEY NOT NULL, platform TEXT NOT NULL CHECK (platform = 'discord'),
    state TEXT NOT NULL, created_at INTEGER NOT NULL
  ) STRICT`);
  older.close();

  expect(() => new SqliteQuestionStore({ dbPath })).toThrow("See MIGRATIONS.md");
});
