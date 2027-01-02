import { describe, expect, test } from "bun:test";

import { createTestAnswers } from "./helpers/answer-store";

describe("the runs of an answer", () => {
  test("a repeated or recovered run goes on with the answer, another delivery begins one", () => {
    const { answers, beginRun } = createTestAnswers();

    expect(beginRun({ delivery: "one" })).toEqual({ run: 1, firstRun: 1 });
    expect(beginRun({ delivery: "one" })).toEqual({ run: 2, firstRun: 1 });
    expect(beginRun({ delivery: "two" })).toEqual({ run: 3, firstRun: 3 });
    expect(beginRun({ recovers: true })).toEqual({ run: 4, firstRun: 3 });
    expect(beginRun({})).toEqual({ run: 5, firstRun: 5 });

    expect(answers.get("request").unwrap()).toMatchObject({ run: 5, firstRun: 5 });
    expect(answers.get("other").unwrap()).toBeNull();
  });

  test("a resumed run counts the one that began the answer and could not be stored", () => {
    const { answers, beginRun } = createTestAnswers();
    const message = { key: "first", part: null, messageId: "m_1", createdAt: 1 };

    expect(beginRun({ delivery: "one", resumes: true })).toEqual({ run: 2, firstRun: 1 });
    answers.saveMessage("request", message).unwrap();
    expect(beginRun({ delivery: "one", resumes: true })).toEqual({ run: 3, firstRun: 1 });
    expect(answers.get("request").unwrap()?.messages).toEqual([message]);

    expect(beginRun({ delivery: "two", resumes: true })).toEqual({ run: 5, firstRun: 4 });
    expect(answers.get("request").unwrap()?.messages).toEqual([]);
  });

  test("a run that could not be stored has a number when it goes on with an answer", () => {
    const { answers, beginRun } = createTestAnswers();
    const numbered = (requestDeliveryId: string | undefined, recovers = false) =>
      answers
        .numberUnstoredRun({
          requestId: "request",
          platform: "discord",
          sessionId: "channel",
          requestDeliveryId,
          recovers,
          resumes: true,
          now: 1,
        })
        .unwrap();
    expect(numbered("one", true)).toBeUndefined();
    beginRun({ delivery: "one" });

    expect(numbered("two")).toBeUndefined();
    expect(numbered("one")).toEqual({ run: 2, firstRun: 1 });
    expect(numbered(undefined, true)).toEqual({ run: 2, firstRun: 1 });
    expect(answers.get("request").unwrap()).toMatchObject({ run: 1, settledRun: 0 });

    answers.settle({ requestId: "request", run: 2 }).unwrap();
    expect(answers.get("request").unwrap()).toMatchObject({ run: 2, settledRun: 2 });
  });

  test("stores a run later that could not be stored when it began", () => {
    const { answers, beginRun, setDelivery } = createTestAnswers();
    const target = { requestId: "request", platform: "discord", sessionId: "channel", now: 1 };
    const beginUnstored = () => answers.beginUnstoredRun(target).unwrap();
    setDelivery("request", "accepted");

    expect(beginUnstored()).toEqual({ run: 1, firstRun: 1 });
    expect(beginUnstored()).toEqual({ run: 1, firstRun: 1 });
    expect(answers.listUnsettled("discord").unwrap()).toHaveLength(1);
    expect(beginRun({ delivery: "one" })).toEqual({ run: 2, firstRun: 1 });

    setDelivery("request", "accepted", undefined, "two");
    expect(beginUnstored()).toBeUndefined();
    setDelivery("request", "terminal", "completed");
    answers.settle({ requestId: "request", run: 2 }).unwrap();
    expect(beginUnstored()).toBeUndefined();
  });

  test("binds an unstored run to the accepted prompt before a newly prepared steer", () => {
    const { answers, setDelivery, database } = createTestAnswers();
    setDelivery("request", "accepted");
    database.run(
      "INSERT INTO request_delivery_records VALUES ('steer', 'request', 'prepared', 2, NULL, NULL)",
    );
    answers
      .beginUnstoredRun({ requestId: "request", platform: "discord", sessionId: "channel", now: 3 })
      .unwrap();
    expect(answers.get("request").unwrap()?.requestDeliveryId).toBe("one");
  });

  test("keeps the runs of a request that has not ended, or whose end may not be shown", () => {
    const { answers, beginRun, setDelivery } = createTestAnswers();
    for (const requestId of ["ended", "open", "unshown"]) beginRun({ requestId, now: 1 });
    beginRun({ requestId: "new", now: 5 });
    for (const requestId of ["ended", "open", "new"])
      answers.settle({ requestId, run: 1 }).unwrap();
    setDelivery("ended", "terminal");
    setDelivery("unshown", "terminal");
    setDelivery("open", "accepted");

    expect(answers.deleteExpired({ startedBefore: 5 }).unwrap()).toBe(1);

    expect(answers.get("ended").unwrap()).toBeNull();
    expect(answers.get("open").unwrap()).not.toBeNull();
    expect(answers.get("unshown").unwrap()).not.toBeNull();
    expect(answers.get("new").unwrap()).not.toBeNull();
  });
});

describe("an answer on its way to a surface", () => {
  const messageOf = (key: string, messageId: string | null = null) => ({
    key,
    part: "final:0",
    messageId,
    createdAt: 1,
  });

  test("is found by its message on the same surface", () => {
    const { answers, beginRun } = createTestAnswers();
    beginRun({ delivery: "one" });
    answers.saveMessage("request", messageOf("first", "m_1")).unwrap();

    expect(answers.requestOfMessage("discord", "m_1").unwrap()).toBe("request");
    expect(answers.requestOfMessage("github", "m_1").unwrap()).toBeNull();
    expect(answers.requestOfMessage("discord", "m_2").unwrap()).toBeNull();
  });

  test("is unsettled until the surface shows the end of its latest run", () => {
    const { answers, beginRun } = createTestAnswers();
    beginRun({ delivery: "one" });
    answers.saveMessage("request", messageOf("first")).unwrap();
    answers.saveMessage("request", messageOf("first", "m_1")).unwrap();
    answers.saveMessage("request", messageOf("second")).unwrap();
    answers.removeMessage("second").unwrap();
    answers
      .recordMove({ requestId: "request", lane: 1, replyTo: "steer", afterCursor: "1-0" })
      .unwrap();
    beginRun({ delivery: "one" });

    answers.settle({ requestId: "request", run: 1 }).unwrap();
    expect(answers.listUnsettled("discord").unwrap()).toMatchObject([
      {
        requestId: "request",
        settledRun: 0,
        messages: [messageOf("first", "m_1")],
        moves: [{ replyTo: "steer", afterCursor: "1-0" }],
      },
    ]);
    expect(answers.listUnsettled("github").unwrap()).toEqual([]);

    answers.settle({ requestId: "request", run: 2 }).unwrap();
    expect(answers.listUnsettled("discord").unwrap()).toEqual([]);
    expect(answers.get("request").unwrap()).toMatchObject({ settledRun: 2 });
  });

  test("keeps its messages and moves for a run that a crash repeats after the surface showed the end", () => {
    const { answers, beginRun } = createTestAnswers();
    beginRun({ delivery: "one" });
    answers.saveMessage("request", messageOf("first", "m_1")).unwrap();
    answers
      .recordMove({ requestId: "request", lane: 1, replyTo: "steer", afterCursor: "1-0" })
      .unwrap();
    answers.settle({ requestId: "request", run: 1 }).unwrap();

    beginRun({ delivery: "one" });

    expect(answers.listUnsettled("discord").unwrap()).toMatchObject([
      {
        run: 2,
        firstRun: 1,
        messages: [messageOf("first", "m_1")],
        moves: [{ replyTo: "steer", afterCursor: "1-0" }],
      },
    ]);
  });

  test("keeps when it began while a later run goes on with it", () => {
    const { answers, beginRun } = createTestAnswers();
    const startedAt = () => answers.get("request").unwrap()?.startedAt;
    beginRun({ delivery: "one", now: 1 });

    beginRun({ delivery: "one", now: 5 });
    expect(startedAt()).toBe(1);

    beginRun({ delivery: "two", now: 7 });
    expect(startedAt()).toBe(7);
  });

  test("begins an answer without the messages of the one before", () => {
    const { answers, beginRun } = createTestAnswers();
    beginRun({ delivery: "one" });
    answers.saveMessage("request", messageOf("first", "m_1")).unwrap();

    beginRun({ delivery: "two" });

    expect(answers.get("request").unwrap()?.messages).toEqual([]);
  });

  test("tells whether a run still writes it, and whether a user has cancelled it", () => {
    const { answers, beginRun, setDelivery } = createTestAnswers();
    for (const requestId of ["open", "resolved", "cancelled", "pressed"]) beginRun({ requestId });
    setDelivery("open", "accepted");
    setDelivery("resolved", "terminal", "completed");
    setDelivery("cancelled", "terminal", "cancelled");
    answers.cancel("pressed").unwrap();
    const read = (requestId: string) => answers.get(requestId).unwrap();

    expect(read("open")).toMatchObject({ ended: false, cancelled: false });
    expect(read("resolved")).toMatchObject({ ended: true, cancelled: false });
    expect(read("cancelled")).toMatchObject({ ended: true, cancelled: true });
    expect(read("pressed")).toMatchObject({ cancelled: true });
    beginRun({ requestId: "pressed" });
    expect(read("pressed")).toMatchObject({ cancelled: false });
  });

  test.each(["failed", "cancelled"])(
    "keeps the owning delivery's %s outcome after a cancel found no target",
    (outcome) => {
      const { answers, database, beginRun, setDelivery } = createTestAnswers();
      beginRun({ delivery: "one" });
      setDelivery("request", "terminal", outcome, "one", 2);
      if (outcome === "failed") answers.cancel("request").unwrap();
      database.run(
        `INSERT INTO request_delivery_records VALUES
           ('button', 'request', 'terminal', 3, 4, '{"kind":"abandoned","code":"control-target-absent"}')`,
      );

      expect(answers.get("request").unwrap()?.cancelled).toBe(outcome === "cancelled");
    },
  );

  test("tells whether the delivery of its latest run has ended with an answer", () => {
    const { answers, beginRun, setDelivery } = createTestAnswers();
    const isCompleted = () => answers.get("request").unwrap()?.completed;
    beginRun({ delivery: "one", now: 7 });
    expect(answers.get("request").unwrap()).toMatchObject({ completed: false, startedAt: 7 });

    setDelivery("request", "accepted");
    expect(isCompleted()).toBe(false);
    setDelivery("request", "terminal", "failed");
    expect(isCompleted()).toBe(false);
    setDelivery("request", "terminal", "completed", "two");
    expect(isCompleted()).toBe(false);
    setDelivery("request", "terminal", "completed");
    expect(isCompleted()).toBe(true);
  });
});
