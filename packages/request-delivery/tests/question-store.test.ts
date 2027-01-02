import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type {
  QuestionActionToken,
  QuestionInput,
} from "@stanley2058/lilac-surface-contracts/question-domain";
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

describe("pending question restoration", () => {
  const original: QuestionActionToken = {
    tokenSha256: "original",
    questionIndex: 0,
    kind: "custom",
    optionIndex: null,
  };
  const replacement: QuestionActionToken = {
    tokenSha256: "replacement",
    questionIndex: 0,
    kind: "option",
    optionIndex: 1,
  };

  async function pending(onCreated?: (dbPath: string) => void) {
    const store = await createStore(onCreated);
    const call = store
      .create({
        questionCallId: "restored",
        requestDeliveryId: "delivery-1",
        requestId: "request-1",
        toolCallId: "restored",
        sessionId: "channel-1",
        userId: "user-1",
        questionInput: questions,
        mode: "deferred",
        tokens: [original],
      })
      .unwrap();
    return { store, call };
  }

  it("retains original tokens and appends replacement tokens only once", async () => {
    const { store, call } = await pending();
    expect(store.restoreTokens(call, [original, replacement]).unwrap()).toBe(true);
    expect(store.restoreTokens(call, [original, replacement]).unwrap()).toBe(true);
    expect(store.listTokens(call.questionCallId).unwrap()).toHaveLength(2);
    expect(store.listDeferred("request-1").unwrap()).toHaveLength(1);
    expect(store.listDueCards().unwrap().calls).toHaveLength(1);
    store
      .applyAnswer({
        tokenSha256: original.tokenSha256,
        platform: "discord",
        channelId: "channel-1",
        messageId: "card",
        userId: "user-1",
        answer: { kind: "custom", text: "Staging" },
        nextTokens: [],
      })
      .unwrap();
    expect(store.restoreTokens(call, [{ ...replacement, tokenSha256: "obsolete" }]).unwrap()).toBe(
      false,
    );
    expect(store.hasToken(call.questionCallId, "obsolete").unwrap()).toBe(false);
    const advanced = store.getById(call.questionCallId).unwrap()!;
    store.transitionPending(call.questionCallId, "cancelled").unwrap();
    expect(store.restoreTokens(advanced, [{ ...replacement, questionIndex: 1 }]).unwrap()).toBe(
      false,
    );
    store.close();
  });

  it("rolls back replacement tokens when marking the card due fails", async () => {
    let dbPath = "";
    const { store, call } = await pending((created) => {
      dbPath = created;
    });
    const db = new Database(dbPath);
    db.run(
      `CREATE TRIGGER refuse_restore BEFORE UPDATE OF card_due ON agent_question_calls BEGIN SELECT RAISE(ABORT, 'refused'); END`,
    );
    expect(store.restoreTokens(call, [replacement]).isErr()).toBe(true);
    expect(store.listTokens(call.questionCallId).unwrap()).toEqual([original]);
    expect(store.getById(call.questionCallId).unwrap()).toEqual(call);
    db.close();
    store.close();
  });
});

it("lists deferred questions for one delivery without decoding another delivery", async () => {
  let dbPath = "";
  const store = await createStore((created) => {
    dbPath = created;
  });
  const db = new Database(dbPath);
  db.run("INSERT INTO request_delivery_records (request_delivery_id) VALUES ('delivery-2')");
  for (const requestDeliveryId of ["delivery-1", "delivery-2"]) {
    store
      .create({
        questionCallId: requestDeliveryId,
        requestDeliveryId,
        requestId: "shared-request",
        toolCallId: "same-tool",
        sessionId: "channel-1",
        userId: "user-1",
        questionInput: questions,
        mode: "deferred",
        tokens: [],
      })
      .unwrap();
  }
  db.run(
    "UPDATE agent_question_calls SET input_json = 'unreadable' WHERE request_delivery_id = 'delivery-2'",
  );
  expect(
    store
      .listDeferred("shared-request", "delivery-1")
      .unwrap()
      .map((call) => call.questionCallId),
  ).toEqual(["delivery-1"]);
  expect(store.listDeferred("other-request", "delivery-1").unwrap()).toEqual([]);
  expect(store.listDeferred("shared-request").isErr()).toBe(true);
  db.close();
  store.close();
});

it.each(["answered", "cancelled", "expired", "interrupted", "pending"] as const)(
  "keeps the resolution time when a card acknowledgment arrives after %s",
  async (state) => {
    let dbPath = "";
    const initial = await createStore((created) => {
      dbPath = created;
    });
    initial.close();
    let now = 1_000;
    const store = new SqliteQuestionStore({ dbPath, now: () => now });
    store
      .create({
        questionCallId: "late-card",
        requestDeliveryId: "delivery-1",
        requestId: "request-1",
        toolCallId: "late-card",
        sessionId: "channel-1",
        userId: "user-1",
        questionInput: { questions: [questions.questions[0]!] },
        mode: "deferred",
        tokens: [
          { tokenSha256: "answer-token", questionIndex: 0, kind: "custom", optionIndex: null },
        ],
      })
      .unwrap();
    now = 2_000;
    if (state === "answered") {
      store
        .applyAnswer({
          tokenSha256: "answer-token",
          platform: "discord",
          channelId: "channel-1",
          messageId: "pressed-card",
          userId: "user-1",
          answer: { kind: "custom", text: "Staging" },
          nextTokens: [],
        })
        .unwrap();
    } else if (state !== "pending") store.transitionPending("late-card", state).unwrap();
    const before = store.getById("late-card").unwrap()!;
    now = 2 * 24 * 60 * 60_000;
    store.bindMessage("late-card", "acknowledged-card").unwrap();
    expect(store.getById("late-card").unwrap()).toEqual({
      ...before,
      messageId: "acknowledged-card",
      updatedAt: state === "pending" ? now : before.updatedAt,
    });
    store.close();
  },
);
