import { afterEach, describe, expect, it, jest, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Result, type Result as ResultType } from "better-result";

import {
  type QuestionCall,
  type QuestionInput,
  type QuestionRequest,
  QuestionStoreFailed,
} from "@stanley2058/lilac-surface-contracts/question-domain";
import { QUESTION_INACTIVITY_TIMEOUT_MS, QuestionService } from "../src/question-service";
import { SqliteQuestionStore } from "../src/question-store";
import {
  SurfaceMessageNotFound,
  type SurfaceOperationError,
  SurfaceUnavailable,
} from "@stanley2058/lilac-surface-contracts/adapter";
import { BUILTIN_SURFACE_PROTOCOLS } from "@stanley2058/lilac-surface-contracts/builtin-surface-protocols";
import type {
  SurfaceQuestionAnswerHandler,
  SurfaceQuestionActivityHandler,
  SurfaceQuestionFinishInput,
  SurfaceQuestionInteractionUpdate,
  SurfaceQuestionPort,
  SurfaceQuestionPrompt,
} from "@stanley2058/lilac-surface-contracts/question";
import type { SurfaceQuestionResolver } from "@stanley2058/lilac-surface-contracts/runtime-descriptor";
import type { MsgRefFor, SessionRefFor } from "@stanley2058/lilac-surface-contracts/types";

const temporaryDirectories: string[] = [];

const cardContext = {
  platform: "discord",
  channelId: "channel-1",
  messageRef: { platform: "discord", channelId: "channel-1", messageId: "card-1" },
  principal: { platform: "discord", userId: "user-1" },
} as const;

async function createStore(
  create: (dbPath: string) => SqliteQuestionStore = (dbPath) => new SqliteQuestionStore({ dbPath }),
) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "lilac-question-service-"));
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
  owner.run("INSERT INTO request_delivery_records (request_delivery_id) VALUES (?)", [
    "delivery-2",
  ]);
  owner.close();
  return create(dbPath);
}

class TransitionFailingQuestionStore extends SqliteQuestionStore {
  isFull = true;

  override transitionPending(...input: Parameters<SqliteQuestionStore["transitionPending"]>) {
    if (!this.isFull) return super.transitionPending(...input);
    return Result.err(
      new QuestionStoreFailed({
        operation: "transition-pending",
        code: "SQLITE_IOERR",
        message: "Question store SQLite transition-pending failed",
      }),
    );
  }
}

class TestQuestionPort implements SurfaceQuestionPort<"discord"> {
  prompts: SurfaceQuestionPrompt[] = [];
  presentations: Array<{
    readonly sessionRef: SessionRefFor<"discord">;
    readonly replyTo?: MsgRefFor<"discord">;
  }> = [];
  finishes: SurfaceQuestionFinishInput<"discord">[] = [];
  interactionUpdates: SurfaceQuestionInteractionUpdate[] = [];
  handler: SurfaceQuestionAnswerHandler<"discord"> | null = null;
  activityHandler: SurfaceQuestionActivityHandler<"discord"> | null = null;
  dismissHandler: SurfaceQuestionActivityHandler<"discord"> | undefined;
  interactionUpdateGate: Promise<void> | null = null;
  interactionUpdateStarted: (() => void) | null = null;
  finishGate: Promise<void> | null = null;
  finishStarted: (() => void) | null = null;
  /** What Discord answers from now on, or nothing when it does what it is asked. */
  interactionFailure: SurfaceOperationError | null = null;
  presentFailure: SurfaceOperationError | null = null;
  editFailure: SurfaceOperationError | null = null;
  /** What each message shows, by what Core has edited. */
  readonly edits: Array<{ readonly messageId: string; readonly shows: string }> = [];
  readonly recovered: string[] = [];
  /** The tokens on the cards in the channel. */
  unheard: readonly string[] = [];
  searches = 0;
  visiblePrompt: SurfaceQuestionPrompt | null = null;
  searchFailure: SurfaceOperationError | null = null;

  async present(input: {
    readonly sessionRef: SessionRefFor<"discord">;
    readonly replyTo?: MsgRefFor<"discord">;
    readonly prompt: SurfaceQuestionPrompt;
  }) {
    this.prompts.push(input.prompt);
    this.visiblePrompt = input.prompt;
    if (this.presentFailure) return Result.err(this.presentFailure);
    this.presentations.push({
      sessionRef: input.sessionRef,
      ...(input.replyTo ? { replyTo: input.replyTo } : {}),
    });
    return Result.ok(cardContext.messageRef);
  }

  async finish(input: SurfaceQuestionFinishInput<"discord">) {
    this.finishes.push(input);
    this.finishStarted?.();
    if (this.finishGate) await this.finishGate;
    return this.edit(input.messageRef.messageId, input.state);
  }

  async update(input: {
    readonly messageRef: MsgRefFor<"discord">;
    readonly update: SurfaceQuestionInteractionUpdate;
  }) {
    const { update } = input;
    if (!this.editFailure && update.state === "pending") this.visiblePrompt = update.prompt;
    return this.edit(
      input.messageRef.messageId,
      update.state === "pending" ? `part ${update.prompt.ordinal}` : update.state,
    );
  }

  async presentEnd(input: { readonly questionCallId: string }) {
    if (this.editFailure) return Result.err(this.editFailure);
    this.recovered.push(input.questionCallId);
    return Result.ok(cardContext.messageRef);
  }

  async findCard({ hasToken }: { readonly hasToken: (token: string) => boolean }) {
    this.searches += 1;
    if (this.searchFailure) return Result.err(this.searchFailure);
    const matches = this.unheard.map(hasToken);
    return Result.ok(matches.some(Boolean) ? cardContext.messageRef : null);
  }

  private edit(messageId: string, shows: string) {
    if (this.editFailure) return Result.err(this.editFailure);
    this.edits.push({ messageId, shows });
    return Result.ok(undefined);
  }

  async subscribeAnswers(
    handler: SurfaceQuestionAnswerHandler<"discord">,
    handleActivity: SurfaceQuestionActivityHandler<"discord">,
    handleDismiss?: SurfaceQuestionActivityHandler<"discord">,
  ) {
    this.handler = handler;
    this.activityHandler = handleActivity;
    this.dismissHandler = handleDismiss;
    return {
      stop: async () => {
        this.handler = null;
        this.activityHandler = null;
      },
    };
  }

  async finished(count: number): Promise<void> {
    if (this.finishes.length >= count) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.finishStarted = () => {
      if (this.finishes.length >= count) resolve();
    };
    await promise;
  }

  private currentPrompt(): SurfaceQuestionPrompt | undefined {
    const latestUpdate = this.interactionUpdates.at(-1);
    return latestUpdate?.state === "pending" ? latestUpdate.prompt : this.prompts.at(-1);
  }

  async openCustomInput() {
    const prompt = this.currentPrompt();
    if (!prompt || !this.activityHandler) throw new Error("Question prompt is not ready");
    return await this.activityHandler({ ...cardContext, token: prompt.customToken });
  }

  async answerOption(optionIndex: number) {
    const option = this.currentPrompt()?.options[optionIndex - 1];
    if (!option || !this.handler) throw new Error("Question option is not ready");
    return await this.handler(
      { ...cardContext, token: option.token, answer: { kind: "option", optionIndex } },
      async (update) => await this.updateInteraction(update),
    );
  }

  async answerCustom(text: string) {
    const prompt = this.currentPrompt();
    if (!prompt || !this.handler) throw new Error("Question prompt is not ready");
    return await this.handler(
      { ...cardContext, token: prompt.customToken, answer: { kind: "custom", text } },
      async (update) => await this.updateInteraction(update),
    );
  }

  private async updateInteraction(update: SurfaceQuestionInteractionUpdate) {
    this.interactionUpdateStarted?.();
    if (this.interactionUpdateGate) await this.interactionUpdateGate;
    this.interactionUpdates.push(update);
    if (!this.interactionFailure && update.state === "pending") this.visiblePrompt = update.prompt;
    if (this.interactionFailure) return Result.err(this.interactionFailure);
    return Result.ok(undefined);
  }
}

function createService(
  store: SqliteQuestionStore,
  port: TestQuestionPort,
  warn: (message: string, context: Readonly<Record<string, unknown>>) => void = () => undefined,
  ownsDeferredQuestion?: (call: QuestionCall) => ResultType<boolean, QuestionStoreFailed>,
): QuestionService {
  const resolved = {
    platform: "discord" as const,
    protocol: BUILTIN_SURFACE_PROTOCOLS.discord,
    question: port,
  };
  const surfaces: SurfaceQuestionResolver = {
    entries: () => [resolved],
    resolve: (platform) => (platform === "discord" ? resolved : null),
  };
  return new QuestionService({
    store,
    surfaces,
    logger: { warn },
    ownsDeferredQuestion,
  });
}

async function startedService(create?: (dbPath: string) => SqliteQuestionStore) {
  const store = await createStore(create);
  const port = new TestQuestionPort();
  const service = createService(store, port);
  (await service.start()).unwrap();
  return { store, port, service };
}

const input: QuestionInput = {
  questions: [
    {
      id: "environment",
      header: "Environment",
      question: "Where should this run?",
      options: [
        { id: "staging", label: "Staging", description: "Use staging." },
        {
          id: "production",
          label: "Production",
          description: "Use production.",
        },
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

const singleQuestionInput: QuestionInput = {
  questions: [input.questions[0]!],
};

function askInput(toolCallId: string, overrides?: Partial<QuestionRequest>): QuestionRequest {
  return {
    requestDeliveryId: "delivery-1",
    requestId: "request-1",
    toolCallId,
    sessionId: "channel-1",
    userId: "user-1",
    questions: input,
    ...overrides,
  };
}

afterEach(async () => {
  jest.useRealTimers();
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map(async (directory) => await fs.rm(directory, { recursive: true, force: true })),
  );
});

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 50; index += 1) await Promise.resolve();
}

describe("question service", () => {
  it("starts when an open question cannot be read", async () => {
    let dbPath = "";
    const store = await createStore((created) => {
      dbPath = created;
      return new SqliteQuestionStore({ dbPath });
    });
    for (const id of ["unreadable", "readable"]) {
      store
        .create({
          questionCallId: id,
          requestDeliveryId: "delivery-1",
          requestId: "request-1",
          toolCallId: `tool-${id}`,
          sessionId: "channel-1",
          userId: "user-1",
          questionInput: input,
          tokens: [],
        })
        .unwrap();
      store.bindMessage(id, `card-${id}`);
    }
    const db = new Database(dbPath);
    db.run("UPDATE agent_question_calls SET answers_json = ? WHERE question_call_id = ?", [
      JSON.stringify([
        { questionId: "environment", answer: { kind: "custom", text: "x".repeat(4_001) } },
      ]),
      "unreadable",
    ]);
    const warnings: Array<Readonly<Record<string, unknown>>> = [];
    const port = new TestQuestionPort();
    const service = createService(store, port, (_message, context) => warnings.push(context));

    expect((await service.start()).isOk()).toBe(true);
    service.finishStartupRecovery();
    await port.finished(1);

    expect(warnings).toEqual([
      expect.objectContaining({ questionCallId: "unreadable", errorTag: "QuestionStoreCorrupt" }),
    ]);
    expect(port.finishes.map((finish) => finish.messageRef.messageId)).toEqual(["card-readable"]);
    expect(db.query("SELECT DISTINCT state FROM agent_question_calls").all()).toEqual([
      { state: "interrupted" },
    ]);
    db.close();
    await service.stop();
    store.close();
  });

  it("does not acknowledge dismissal when its durable transition fails", async () => {
    const { store, port, service } = await startedService(
      (dbPath) => new TransitionFailingQuestionStore({ dbPath }),
    );
    const handle = (
      await service.begin(askInput("tool-call-1", { questions: singleQuestionInput }))
    ).unwrap();
    const dismissed = await port.dismissHandler!({
      ...cardContext,
      token: port.prompts[0]!.customToken,
    });
    expect(dismissed.isErr()).toBe(true);
    expect((await handle.completion).isErr()).toBe(true);
    expect(service.listDeferred("request-1").isErr()).toBe(true);
    await service.stop();
    store.close();
  });

  it("replays an existing synchronous call with its original delivery mode", async () => {
    const { store, port, service } = await startedService();
    const args = askInput("tool-call-1", { questions: singleQuestionInput });
    const original = (await service.begin({ ...args, mode: "sync" })).unwrap();
    (await port.answerOption(1)).unwrap();
    const replayed = (await service.begin(args)).unwrap();
    expect(replayed.mode).toBe("sync");
    expect(replayed.questionCallId).toBe(original.questionCallId);
    expect((await replayed.completion).unwrap()).toEqual((await original.completion).unwrap());
    expect(service.listDeferred("request-1").unwrap()).toEqual([]);
    await service.stop();
    store.close();
  });

  it("returns a deferred handle before the answer and reuses it on replay", async () => {
    const { store, port, service } = await startedService();
    const args = askInput("tool-call-1", {
      questions: singleQuestionInput,
      mode: "deferred" as const,
    });
    const handle = (await service.begin(args)).unwrap();
    expect(service.listDeferred("request-1").unwrap()[0]?.state).toBe("pending");
    expect((await service.begin(args)).unwrap().questionCallId).toBe(handle.questionCallId);
    expect(port.prompts).toHaveLength(1);
    (await port.answerOption(1)).unwrap();
    expect((await handle.completion).unwrap()[0]?.answer).toEqual({
      kind: "option",
      optionId: "staging",
    });
    await service.stop();
    store.close();
  });

  it("runs sequential prompts on one card and returns stable IDs to the model", async () => {
    const { store, port, service } = await startedService();
    expect(service.supports("discord")).toBe(true);
    expect(service.supports("github")).toBe(false);

    const pending = service.ask(
      askInput("tool-call-1", {
        replyTo: { platform: "discord", channelId: "channel-1", messageId: "turn-1" },
      }),
    );
    await Promise.resolve();
    expect(port.prompts).toHaveLength(1);
    expect(port.presentations).toEqual([
      {
        sessionRef: { platform: "discord", channelId: "channel-1" },
        replyTo: { platform: "discord", channelId: "channel-1", messageId: "turn-1" },
      },
    ]);

    expect((await port.answerOption(2)).status).toBe("ok");
    expect(port.prompts).toHaveLength(1);
    expect(port.interactionUpdates[0]).toMatchObject({
      state: "pending",
      prompt: { ordinal: 2, total: 2, header: "Timing" },
    });
    expect((await port.answerCustom("After the release window")).status).toBe("ok");

    const result = await pending;
    expect(result).toEqual(
      expect.objectContaining({
        status: "ok",
        value: [
          {
            questionId: "environment",
            answer: { kind: "option", optionId: "production" },
          },
          {
            questionId: "timing",
            answer: { kind: "custom", text: "After the release window" },
          },
        ],
      }),
    );
    expect(port.interactionUpdates[1]).toEqual({
      state: "answered",
      summary: {
        answers: [
          {
            header: "Environment",
            answer: { kind: "option", label: "Production" },
          },
          { header: "Timing", answer: { kind: "custom" } },
        ],
      },
    });
    expect(port.finishes).toEqual([]);

    await service.stop();
    store.close();
  });

  it("waits for cancellation cleanup before settling the tool call", async () => {
    const { store, port, service } = await startedService();

    const finishStarted = Promise.withResolvers<void>();
    const finishGate = Promise.withResolvers<void>();
    port.finishStarted = finishStarted.resolve;
    port.finishGate = finishGate.promise;
    const controller = new AbortController();
    let settled = false;
    const pending = service
      .ask(askInput("tool-call-cancel", { signal: controller.signal }))
      .then((result) => {
        settled = true;
        return result;
      });
    await Promise.resolve();

    controller.abort();
    await finishStarted.promise;
    expect(settled).toBe(false);
    finishGate.resolve();

    const result = await pending;
    expect(result).toMatchObject({ status: "error", error: { _tag: "QuestionCancelled" } });
    expect(port.finishes).toEqual([expect.objectContaining({ state: "cancelled" })]);

    await service.stop();
    store.close();
  });

  it("lets an accepted final answer finish before a concurrent abort", async () => {
    const { store, port, service } = await startedService();
    const interactionUpdateStarted = Promise.withResolvers<void>();
    const interactionUpdateGate = Promise.withResolvers<void>();
    port.interactionUpdateStarted = interactionUpdateStarted.resolve;
    port.interactionUpdateGate = interactionUpdateGate.promise;
    const controller = new AbortController();
    const pending = service.ask(
      askInput("tool-call-final-answer-abort", {
        questions: singleQuestionInput,
        signal: controller.signal,
      }),
    );
    await Promise.resolve();

    const answering = port.answerOption(1);
    await interactionUpdateStarted.promise;
    controller.abort();
    expect(port.finishes).toEqual([]);
    interactionUpdateGate.resolve();

    expect(await answering).toMatchObject({ status: "ok", value: "accepted" });
    expect(await pending).toMatchObject({
      status: "ok",
      value: [{ questionId: "environment" }],
    });
    expect(port.finishes).toEqual([]);

    await service.stop();
    store.close();
  });

  it("finishes an intermediate card update before concurrent shutdown interrupts it", async () => {
    const { store, port, service } = await startedService();
    const interactionUpdateStarted = Promise.withResolvers<void>();
    const interactionUpdateGate = Promise.withResolvers<void>();
    port.interactionUpdateStarted = interactionUpdateStarted.resolve;
    port.interactionUpdateGate = interactionUpdateGate.promise;
    const pending = service.ask(askInput("tool-call-intermediate-answer-stop"));
    await Promise.resolve();

    const answering = port.answerOption(1);
    await interactionUpdateStarted.promise;
    const stopping = service.stop();
    await Promise.resolve();
    expect(port.interactionUpdates).toEqual([]);
    expect(port.finishes).toEqual([]);
    interactionUpdateGate.resolve();

    expect(await answering).toMatchObject({ status: "ok", value: "accepted" });
    await stopping;
    expect(await pending).toMatchObject({
      status: "error",
      error: { _tag: "QuestionInterrupted" },
    });
    expect(port.interactionUpdates).toHaveLength(1);
    expect(port.interactionUpdates[0]).toMatchObject({
      state: "pending",
      prompt: { ordinal: 2 },
    });
    expect(port.finishes).toEqual([expect.objectContaining({ state: "interrupted" })]);

    store.close();
  });

  it("does not expire deferred questions after the old sync timeout", async () => {
    jest.useFakeTimers({ now: 0 });
    const { store, port, service } = await startedService();
    const handle = (await service.begin(askInput("deferred-timeout"))).unwrap();
    jest.advanceTimersByTime(QUESTION_INACTIVITY_TIMEOUT_MS * 100);
    expect(store.getById(handle.questionCallId).unwrap()?.state).toBe("pending");
    expect(port.finishes).toEqual([]);
    await service.stop();
    store.close();
  });

  it("resets the timeout after each accepted answer", async () => {
    jest.useFakeTimers({ now: 0 });
    const { store, port, service } = await startedService();
    let settled = false;
    let activityCount = 0;
    const pending = service
      .ask(
        askInput("tool-call-reset-timeout", {
          onActivity: () => {
            activityCount += 1;
          },
        }),
      )
      .then((result) => {
        settled = true;
        return result;
      });
    await Promise.resolve();

    jest.advanceTimersByTime(9 * 60 * 1_000);
    expect((await port.answerOption(1)).status).toBe("ok");
    expect(activityCount).toBe(1);
    jest.advanceTimersByTime(9 * 60 * 1_000);
    expect((await port.openCustomInput()).status).toBe("ok");
    expect(activityCount).toBe(2);
    jest.advanceTimersByTime(2 * 60 * 1_000);
    await Promise.resolve();
    expect(settled).toBe(false);

    jest.advanceTimersByTime(8 * 60 * 1_000);
    expect(await pending).toMatchObject({
      status: "error",
      error: { _tag: "QuestionTimedOut" },
    });
    expect(port.finishes).toEqual([expect.objectContaining({ state: "expired" })]);

    await service.stop();
    store.close();
  });

  it("returns a timeout transition failure without changing the card", async () => {
    jest.useFakeTimers({ now: 0 });
    const { store, port, service } = await startedService(
      (dbPath) => new TransitionFailingQuestionStore({ dbPath }),
    );
    const pending = service.ask(askInput("tool-call-timeout-transition-failure"));
    await Promise.resolve();

    jest.advanceTimersByTime(QUESTION_INACTIVITY_TIMEOUT_MS);

    expect(await pending).toMatchObject({
      status: "error",
      error: { _tag: "QuestionStoreFailed", operation: "transition-pending" },
    });
    expect(port.finishes).toEqual([]);

    await service.stop();
    store.close();
  });

  describe("when the store refuses the end of a question", () => {
    async function endedInAFullStore() {
      jest.useFakeTimers({ now: 0 });
      const store = (await createStore(
        (dbPath) => new TransitionFailingQuestionStore({ dbPath }),
      )) as TransitionFailingQuestionStore;
      const port = new TestQuestionPort();
      const service = createService(store, port);
      (await service.start()).unwrap();
      const handle = (await service.begin(askInput("tool-call-1", { mode: "sync" }))).unwrap();
      jest.advanceTimersByTime(QUESTION_INACTIVITY_TIMEOUT_MS);
      expect((await handle.completion).isErr()).toBe(true);
      const stateOf = () => store.getById(handle.questionCallId).unwrap()!.state;
      return { store, port, service, stateOf };
    }

    it("stores the end once it can, and ends the card", async () => {
      const { store, port, service, stateOf } = await endedInAFullStore();
      jest.advanceTimersByTime(30_000);
      await flushMicrotasks();
      expect(stateOf()).toBe("pending");
      expect(port.finishes).toEqual([]);

      store.isFull = false;
      jest.advanceTimersByTime(5_000);
      await flushMicrotasks();
      expect(stateOf()).toBe("expired");
      expect(port.edits).toEqual([{ messageId: "card-1", shows: "expired" }]);

      await service.stop();
      store.close();
    });

    it.each([
      { isFull: true, state: "pending" },
      { isFull: false, state: "expired" },
    ])("takes no answer for it any more, full: $isFull", async ({ isFull, state }) => {
      const { store, port, service, stateOf } = await endedInAFullStore();
      store.isFull = isFull;

      expect((await port.answerOption(1)).unwrap()).toBe("stale");
      expect(stateOf()).toBe(state);

      await service.stop();
      store.close();
    });

    it("leaves it to the next start when Core stops", async () => {
      const { store, service, stateOf } = await endedInAFullStore();
      await service.stop();
      store.isFull = false;
      jest.advanceTimersByTime(60_000);
      expect(stateOf()).toBe("pending");
      store.close();
    });
  });

  it("interrupts active cards before shutdown settles their tool calls", async () => {
    const { store, port, service } = await startedService();
    const pending = service.ask(askInput("tool-call-stop"));
    await Promise.resolve();

    await service.stop();

    expect(await pending).toMatchObject({
      status: "error",
      error: { _tag: "QuestionInterrupted" },
    });
    expect(port.finishes).toEqual([expect.objectContaining({ state: "interrupted" })]);
    store.close();
  });

  describe("when the store refuses what an open question needs", () => {
    /** Refuses the statements like a full disk, until `recovers`. */
    async function startedInAStoreThatRefuses(statement: string) {
      jest.useFakeTimers({ now: 0 });
      let dbPath = "";
      const started = await startedService((created) => {
        dbPath = created;
        return new SqliteQuestionStore({ dbPath });
      });
      const refuses = () => {
        const db = new Database(dbPath);
        db.run(
          `CREATE TRIGGER refuse BEFORE ${statement} BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
        );
        db.close();
      };
      const recovers = () => {
        const db = new Database(dbPath);
        db.run("DROP TRIGGER refuse");
        db.close();
      };
      return { ...started, refuses, recovers };
    }

    const refused = { error: { _tag: "SurfaceQuestionAnswerHandlingFailed" } };

    it("keeps the question open until its card is stored, and takes the answer", async () => {
      const { store, port, service, refuses, recovers } = await startedInAStoreThatRefuses(
        "UPDATE ON agent_question_calls",
      );
      refuses();
      const pending = service.ask(askInput("tool-call-1", { questions: singleQuestionInput }));
      await flushMicrotasks();
      expect(await port.answerOption(1)).toMatchObject(refused);
      jest.advanceTimersByTime(60_000);
      await flushMicrotasks();

      recovers();
      expect((await port.answerOption(1)).unwrap()).toBe("accepted");
      expect((await pending).unwrap()).toMatchObject([{ answer: { optionId: "staging" } }]);
      expect(port.finishes).toEqual([]);

      await service.stop();
      store.close();
    });

    it("stores the card once it can, and only then lets the model go on", async () => {
      const { store, service, refuses, recovers } = await startedInAStoreThatRefuses(
        "UPDATE ON agent_question_calls",
      );
      refuses();
      let isAsked = false;
      const begun = service.begin(askInput("tool-call-1")).finally(() => {
        isAsked = true;
      });
      await flushMicrotasks();
      expect(isAsked).toBe(false);

      recovers();
      jest.advanceTimersByTime(5_000);
      expect((await begun).isOk()).toBe(true);
      expect(service.listDeferred("request-1").unwrap()).toMatchObject([
        { state: "pending", messageId: "card-1" },
      ]);

      await service.stop();
      store.close();
    });

    it("ends the card that it could not store when the run is cancelled", async () => {
      const { store, port, service, refuses, recovers } = await startedInAStoreThatRefuses(
        "UPDATE ON agent_question_calls",
      );
      refuses();
      const pending = service.ask(askInput("tool-call-1"));
      await flushMicrotasks();
      await service.cancelRequest("request-1");
      expect((await pending).isErr()).toBe(true);

      recovers();
      jest.advanceTimersByTime(5_000);
      await flushMicrotasks();
      expect(port.edits).toEqual([{ messageId: "card-1", shows: "cancelled" }]);
      expect(port.recovered).toEqual([]);

      await service.stop();
      store.close();
    });

    it.each(["UPDATE ON agent_question_calls", "INSERT ON agent_question_tokens"])(
      "lets the user answer a part again after a refused %s",
      async (statement) => {
        const { store, port, service, refuses, recovers } =
          await startedInAStoreThatRefuses(statement);
        const pending = service.ask(askInput("tool-call-1"));
        await flushMicrotasks();
        refuses();
        expect(await port.answerOption(1)).toMatchObject(refused);

        recovers();
        expect((await port.answerOption(2)).unwrap()).toBe("accepted");
        expect((await port.answerOption(1)).unwrap()).toBe("accepted");
        expect((await pending).unwrap()).toMatchObject([
          { answer: { optionId: "production" } },
          { answer: { optionId: "now" } },
        ]);
        expect(port.finishes).toEqual([]);

        await service.stop();
        store.close();
      },
    );

    it("gives the user the whole time again after a refused answer", async () => {
      const { store, port, service, refuses, recovers } = await startedInAStoreThatRefuses(
        "UPDATE ON agent_question_calls",
      );
      const pending = service.ask(askInput("tool-call-1", { questions: singleQuestionInput }));
      await flushMicrotasks();
      jest.advanceTimersByTime(QUESTION_INACTIVITY_TIMEOUT_MS - 1_000);
      refuses();
      expect(await port.answerOption(1)).toMatchObject(refused);
      recovers();
      jest.advanceTimersByTime(QUESTION_INACTIVITY_TIMEOUT_MS - 1_000);
      await flushMicrotasks();

      expect((await port.answerOption(1)).unwrap()).toBe("accepted");
      expect((await pending).isOk()).toBe(true);

      await service.stop();
      store.close();
    });
  });

  const unavailable = new SurfaceUnavailable({
    platform: "discord",
    operation: "edit-message",
    message: "Discord is unavailable",
  });
  const gone = new SurfaceMessageNotFound({
    platform: "discord",
    operation: "edit-message",
    message: "Unknown message",
  });
  const press = (port: TestQuestionPort, token: string, messageId: string) =>
    port.handler!(
      {
        ...cardContext,
        messageRef: { ...cardContext.messageRef, messageId },
        token,
        answer: { kind: "option", optionIndex: 1 },
      },
      async () => Result.ok(undefined),
    );

  it("shows the next question with an edit when its interaction is too old", async () => {
    const { store, port, service } = await startedService();
    const pending = service.ask(askInput("tool-call-update"));
    await Promise.resolve();
    port.interactionFailure = unavailable;

    expect((await port.answerOption(1)).unwrap()).toBe("accepted");
    await flushMicrotasks();
    expect(port.edits).toEqual([{ messageId: "card-1", shows: "part 2" }]);

    port.interactionFailure = null;
    expect((await port.answerOption(1)).unwrap()).toBe("accepted");
    expect((await pending).unwrap()).toHaveLength(2);

    await service.stop();
    store.close();
  });

  it("ends the question and settles the tool call when its card is gone for good", async () => {
    const { store, port, service } = await startedService();
    const pending = service.ask(askInput("tool-call-update"));
    await Promise.resolve();
    port.interactionFailure = unavailable;
    port.editFailure = gone;

    expect((await port.answerOption(1)).unwrap()).toBe("accepted");
    expect(await pending).toMatchObject({
      status: "error",
      error: { _tag: "QuestionPresentationFailed", operation: "update" },
    });

    await flushMicrotasks();
    expect(store.listDueCards().unwrap().calls).toEqual([]);
    await service.stop();
    store.close();
  });

  it("goes on with the card of an ended question until Discord shows the end", async () => {
    jest.useFakeTimers();
    const { store, port, service } = await startedService();
    const controller = new AbortController();
    const pending = service.ask(askInput("tool-call-outage", { signal: controller.signal }));
    await Promise.resolve();
    port.editFailure = unavailable;
    controller.abort();
    expect((await pending).isErr()).toBe(true);
    expect(store.listDueCards().unwrap().calls).toHaveLength(1);

    jest.advanceTimersByTime(1_000);
    await flushMicrotasks();
    port.editFailure = null;
    jest.advanceTimersByTime(2_000);
    await flushMicrotasks();
    expect(port.edits).toEqual([{ messageId: "card-1", shows: "cancelled" }]);
    expect(store.listDueCards().unwrap().calls).toHaveLength(1);

    // Discord can have carried out one of the first two after this one.
    jest.advanceTimersByTime(120_000);
    await flushMicrotasks();
    expect(port.edits).toHaveLength(2);
    expect(store.listDueCards().unwrap().calls).toEqual([]);

    await service.stop();
    store.close();
  });

  it("ends the card of an answered question at the next start", async () => {
    const { store, port, service } = await startedService();
    const handle = (
      await service.begin(askInput("tool-call-1", { questions: singleQuestionInput }))
    ).unwrap();
    port.interactionFailure = unavailable;
    port.editFailure = unavailable;
    (await port.answerOption(1)).unwrap();
    expect((await handle.completion).isOk()).toBe(true);
    await service.stop();

    const nextPort = new TestQuestionPort();
    const next = createService(store, nextPort);
    (await next.start()).unwrap();
    next.finishStartupRecovery();
    await flushMicrotasks();
    expect(nextPort.edits).toEqual([{ messageId: "card-1", shows: "answered" }]);

    await next.stop();
    store.close();
  });

  it("finds the card of a question that nobody has heard back from, and ends it", async () => {
    const { store, port, service } = await startedService();
    port.presentFailure = unavailable;
    const begun = await service.begin(askInput("tool-call-unheard"));
    expect(begun).toMatchObject({ error: { _tag: "QuestionPresentationFailed" } });
    await flushMicrotasks();

    expect(port.recovered).toHaveLength(1);
    expect(port.edits).toEqual([{ messageId: "card-1", shows: "cancelled" }]);
    // The tool call has failed, so its answer must not turn up later.
    expect(service.listDeferred("request-1").unwrap()).toEqual([]);

    await service.stop();
    store.close();
  });

  it.each<{ found: string; isOwn: boolean; shown: string[] }>([
    { found: "its own", isOwn: true, shown: ["cancelled"] },
    { found: "another", isOwn: false, shown: [] },
  ])("looks for the buttons of an old card and finds $found", async ({ isOwn, shown }) => {
    const { store, port, service } = await startedService();
    port.presentFailure = unavailable;
    port.editFailure = unavailable;
    expect((await service.begin(askInput("tool-call-old"))).isErr()).toBe(true);
    await service.stop();

    const nextPort = new TestQuestionPort();
    nextPort.unheard = [isOwn ? port.prompts[0]!.customToken : "other"];
    const next = createService(store, nextPort);
    jest.useFakeTimers({ now: Date.now() + 5 * 60_000 + 1_000 });
    (await next.start()).unwrap();
    next.finishStartupRecovery();
    await flushMicrotasks();
    jest.useRealTimers();

    expect({ searches: nextPort.searches, recovered: nextPort.recovered }).toEqual({
      searches: 1,
      recovered: [],
    });
    expect(nextPort.edits.map(({ shows }) => shows)).toEqual(shown);
    await next.stop();
    store.close();
  });

  it("looks for an old card again when the store could not say whose buttons it has", async () => {
    const { store, port, service } = await startedService();
    port.presentFailure = unavailable;
    port.editFailure = unavailable;
    expect((await service.begin(askInput("tool-call-unread"))).isErr()).toBe(true);
    await service.stop();

    const nextPort = new TestQuestionPort();
    nextPort.unheard = [port.prompts[0]!.customToken];
    const next = createService(store, nextPort);
    using _read = spyOn(store, "hasToken").mockReturnValueOnce(
      Result.err(
        new QuestionStoreFailed({
          operation: "has-token",
          code: "SQLITE_IOERR",
          message: "disk I/O error",
        }),
      ),
    );
    jest.useFakeTimers({ now: Date.now() + 5 * 60_000 + 1_000 });
    (await next.start()).unwrap();
    next.finishStartupRecovery();
    await flushMicrotasks();
    expect({ searches: nextPort.searches, edits: nextPort.edits }).toEqual({
      searches: 1,
      edits: [],
    });
    expect(store.listDueCards().unwrap().calls).toHaveLength(1);

    jest.advanceTimersByTime(1_000);
    await flushMicrotasks();
    jest.useRealTimers();
    expect(nextPort.searches).toBe(2);
    expect(nextPort.edits.map(({ shows }) => shows)).toEqual(["cancelled"]);
    await next.stop();
    store.close();
  });

  it("does not look for a card that Discord has refused", async () => {
    const { store, port, service } = await startedService();
    port.presentFailure = gone;
    expect((await service.begin(askInput("tool-call-refused"))).isErr()).toBe(true);
    await flushMicrotasks();

    expect(port.recovered).toEqual([]);
    expect(store.listDueCards().unwrap().calls).toEqual([]);
    await service.stop();
    store.close();
  });

  it("takes an answer on any copy of the card and brings all of them up to date", async () => {
    const { store, port, service } = await startedService();
    const pending = service.ask(askInput("tool-call-copy"));
    await Promise.resolve();
    const [first] = port.prompts[0]!.options;

    expect((await press(port, first!.token, "copy")).unwrap()).toBe("accepted");
    await flushMicrotasks();
    expect(port.edits).toContainEqual({ messageId: "card-1", shows: "part 2" });

    expect((await press(port, first!.token, "copy")).unwrap()).toBe("stale");
    await flushMicrotasks();
    expect(port.edits.at(-1)).toMatchObject({ shows: "part 2" });

    await service.stop();
    expect((await pending).isErr()).toBe(true);
    store.close();
  });

  it("draws the card of an ended question again when someone presses it", async () => {
    const { store, port, service } = await startedService();
    const handle = (
      await service.begin(askInput("tool-call-1", { questions: singleQuestionInput }))
    ).unwrap();
    const [option] = port.prompts[0]!.options;
    (await port.answerOption(1)).unwrap();
    expect((await handle.completion).isOk()).toBe(true);
    expect(port.edits).toEqual([]);

    expect((await press(port, option!.token, "card-1")).unwrap()).toBe("stale");
    await flushMicrotasks();
    expect(port.edits).toEqual([{ messageId: "card-1", shows: "answered" }]);

    await service.stop();
    store.close();
  });
});

describe("deferred Discord restart recovery", () => {
  function tokens(prompt: SurfaceQuestionPrompt): string[] {
    return [...prompt.options.map(({ token }) => token), prompt.customToken];
  }

  async function retainedQuestion() {
    const store = await createStore();
    const port = new TestQuestionPort();
    const service = createService(store, port, undefined, () => Result.ok(true));
    (await service.start()).unwrap();
    const controller = new AbortController();
    const request = askInput("recoverable", { signal: controller.signal });
    const handle = (await service.begin(request)).unwrap();
    await port.answerOption(2);
    return { store, port, service, controller, request, handle };
  }

  it("retains the current part, answers and working buttons across two restarts", async () => {
    const { store, port, service, request, handle } = await retainedQuestion();
    const shown = port.visiblePrompt!;
    await service.stop();
    expect(store.getById(handle.questionCallId).unwrap()).toMatchObject({
      state: "pending",
      currentIndex: 1,
      answers: [{ questionId: "environment", answer: { kind: "option", optionId: "production" } }],
    });
    for (let restart = 0; restart < 2; restart += 1) {
      const nextPort = new TestQuestionPort();
      nextPort.unheard = tokens(shown);
      const next = createService(store, nextPort, undefined, () => Result.ok(true));
      (await next.start()).unwrap();
      next.finishStartupRecovery();
      await flushMicrotasks();
      const replay = (await next.begin(request)).unwrap();
      expect(replay.questionCallId).toBe(handle.questionCallId);
      expect(nextPort.prompts).toEqual([]);
      expect(nextPort.edits).toEqual([]);
      if (restart === 1) {
        const answer = await nextPort.handler!(
          {
            ...cardContext,
            token: shown.customToken,
            answer: { kind: "custom", text: "Tomorrow" },
          },
          async () => Result.ok(undefined),
        );
        expect(answer.unwrap()).toBe("accepted");
        expect((await replay.completion).unwrap()).toHaveLength(2);
      }
      await next.stop();
    }
    store.close();
  });

  it("rechecks an answer received before startup card recovery begins", async () => {
    jest.useFakeTimers();
    const { store, port, service, handle } = await retainedQuestion();
    const prompt = port.visiblePrompt!;
    await service.stop();
    const nextPort = new TestQuestionPort();
    let shown = "pending";
    using _update = spyOn(nextPort, "update").mockImplementation(async ({ update }) => {
      shown = update.state;
      return Result.ok(undefined);
    });
    const next = createService(store, nextPort, undefined, () => Result.ok(true));
    (await next.start()).unwrap();
    expect(
      (
        await nextPort.handler!(
          {
            ...cardContext,
            token: prompt.customToken,
            answer: { kind: "custom", text: "Tomorrow" },
          },
          async (update) => {
            shown = update.state;
            return Result.ok(undefined);
          },
        )
      ).unwrap(),
    ).toBe("accepted");
    await flushMicrotasks();
    expect(shown).toBe("answered");
    const dueBeforeRecovery = store
      .listDueCards()
      .unwrap()
      .calls.map((call) => call.questionCallId);
    next.finishStartupRecovery();
    await flushMicrotasks();

    shown = "pending";
    jest.advanceTimersByTime(2 * 60_000);
    await flushMicrotasks();

    expect(shown).toBe("answered");
    expect(dueBeforeRecovery).toEqual([handle.questionCallId]);
    expect(store.getById(handle.questionCallId).unwrap()?.state).toBe("answered");
    expect(store.listDueCards().unwrap().calls).toEqual([]);
    expect(nextPort.prompts).toEqual([]);
    await next.stop();
    store.close();
  });

  it("rechecks an intact restored card after an uncertain earlier write arrives", async () => {
    jest.useFakeTimers();
    const { store, port, service, handle } = await retainedQuestion();
    const current = port.visiblePrompt!;
    const earlier = port.prompts[0]!;
    await service.stop();
    const nextPort = new TestQuestionPort();
    nextPort.unheard = tokens(current);
    nextPort.visiblePrompt = current;
    const next = createService(store, nextPort, undefined, () => Result.ok(true));
    (await next.start()).unwrap();
    next.finishStartupRecovery();
    await flushMicrotasks();
    expect(nextPort.edits).toEqual([]);
    const dueBeforeRecheck = store
      .listDueCards()
      .unwrap()
      .calls.map((call) => call.questionCallId);

    nextPort.visiblePrompt = earlier;
    jest.advanceTimersByTime(2 * 60_000);
    await flushMicrotasks();

    expect(nextPort.visiblePrompt).toEqual(current);
    expect(nextPort.edits).toEqual([{ messageId: "card-1", shows: "part 2" }]);
    expect(nextPort.prompts).toEqual([]);
    expect(dueBeforeRecheck).toEqual([handle.questionCallId]);
    expect(store.listDueCards().unwrap().calls).toEqual([]);
    await next.stop();
    store.close();
  });

  it("preserves a recoverable question when its original run aborts, and explicit cancellation wins", async () => {
    const { store, service, controller, handle } = await retainedQuestion();
    controller.abort();
    await handle.completion;
    expect(store.getById(handle.questionCallId).unwrap()?.state).toBe("pending");
    await service.cancelRequest("request-1");
    expect(store.getById(handle.questionCallId).unwrap()?.state).toBe("cancelled");
    await service.stop();
    store.close();
  });

  it.each(["missing", "partial", "earlier"])(
    "repairs %s buttons on the existing card",
    async (kind) => {
      const { store, port, service, handle } = await retainedQuestion();
      const current = port.visiblePrompt!;
      const first = port.prompts[0]!;
      await service.stop();
      const nextPort = new TestQuestionPort();
      nextPort.unheard =
        kind === "partial" ? [current.options[0]!.token] : kind === "earlier" ? tokens(first) : [];
      const next = createService(store, nextPort, undefined, () => Result.ok(true));
      (await next.start()).unwrap();
      next.finishStartupRecovery();
      await flushMicrotasks();
      expect(nextPort.prompts).toEqual([]);
      expect(nextPort.edits).toEqual([{ messageId: "card-1", shows: "part 2" }]);
      const repaired = nextPort.visiblePrompt!;
      expect(repaired.ordinal).toBe(2);
      if (kind === "partial") expect(repaired.options[0]!.token).toBe(current.options[0]!.token);
      expect(
        (
          await nextPort.handler!(
            {
              ...cardContext,
              token: repaired.customToken,
              answer: { kind: "custom", text: "Tomorrow" },
            },
            async () => Result.ok(undefined),
          )
        ).unwrap(),
      ).toBe("accepted");
      expect(store.getById(handle.questionCallId).unwrap()?.answers).toHaveLength(2);
      await next.stop();
      store.close();
    },
  );

  it("restores a card whose original publication was not bound", async () => {
    const { store, port, service, handle } = await retainedQuestion();
    const shown = port.visiblePrompt!;
    await service.stop();
    // A crash can leave the card on Discord before bindMessage stores its ID.
    const unbound = store
      .create({
        questionCallId: "unbound",
        requestDeliveryId: "delivery-1",
        requestId: "request-2",
        toolCallId: "unbound-tool",
        sessionId: "channel-1",
        userId: "user-1",
        questionInput: input,
        mode: "deferred",
        tokens: [],
      })
      .unwrap();
    const nextPort = new TestQuestionPort();
    nextPort.unheard = tokens(shown);
    const next = createService(store, nextPort, undefined, (call) =>
      Result.ok(call.questionCallId === unbound.questionCallId),
    );
    (await next.start()).unwrap();
    expect(next.listDeferred("request-2").unwrap()).toHaveLength(1);
    next.finishStartupRecovery();
    await flushMicrotasks();
    expect(nextPort.prompts).toHaveLength(1);
    expect(store.getById("unbound").unwrap()).toMatchObject({
      state: "pending",
      messageId: "card-1",
    });
    expect(store.getById(handle.questionCallId).unwrap()?.state).toBe("interrupted");
    await next.stop();
    store.close();
  });

  it("finds a published card whose message binding was lost without posting another", async () => {
    const store = await createStore();
    const port = new TestQuestionPort();
    const service = createService(store, port, undefined, () => Result.ok(true));
    (await service.start()).unwrap();
    const bind = spyOn(store, "bindMessage").mockReturnValue(Result.ok(undefined));
    const handle = (await service.begin(askInput("lost-binding"))).unwrap();
    expect(store.getById(handle.questionCallId).unwrap()?.messageId).toBeNull();
    bind.mockRestore();
    await service.stop();
    const nextPort = new TestQuestionPort();
    nextPort.unheard = tokens(port.visiblePrompt!);
    const next = createService(store, nextPort, undefined, () => Result.ok(true));
    (await next.start()).unwrap();
    next.finishStartupRecovery();
    await flushMicrotasks();
    expect(nextPort.prompts).toEqual([]);
    expect(nextPort.edits).toEqual([]);
    expect(store.getById(handle.questionCallId).unwrap()?.messageId).toBe("card-1");
    await next.stop();
    store.close();
  });

  it("fails startup before interrupting any question when an owner cannot be read", async () => {
    const { store, service, handle } = await retainedQuestion();
    await service.stop();
    const error = new QuestionStoreFailed({
      operation: "owner",
      code: "SQLITE_IOERR",
      message: "owner unavailable",
    });
    const next = createService(store, new TestQuestionPort(), undefined, () => Result.err(error));
    expect(await next.start()).toMatchObject({ error });
    expect(store.getById(handle.questionCallId).unwrap()?.state).toBe("pending");
    await next.stop();
    store.close();
  });

  it("keeps durable pending state if the owner becomes unreadable during suspension", async () => {
    const store = await createStore();
    const port = new TestQuestionPort();
    let ownerError = false;
    const error = new QuestionStoreFailed({
      operation: "owner",
      code: "SQLITE_IOERR",
      message: "owner unavailable",
    });
    const service = createService(store, port, undefined, () =>
      ownerError ? Result.err(error) : Result.ok(true),
    );
    (await service.start()).unwrap();
    const controller = new AbortController();
    const handle = (
      await service.begin(askInput("owner-error", { signal: controller.signal }))
    ).unwrap();
    ownerError = true;
    controller.abort();
    expect(await handle.completion).toMatchObject({ error });
    expect(store.getById(handle.questionCallId).unwrap()?.state).toBe("pending");
    await service.stop();
    store.close();
  });

  it.each(["sync", "unowned", "answered", "cancelled", "expired", "interrupted"] as const)(
    "does not revive a %s question",
    async (kind) => {
      const { store, service, handle } = await retainedQuestion();
      await service.stop();
      if (kind === "sync") {
        store
          .create({
            questionCallId: "sync",
            requestDeliveryId: "delivery-1",
            requestId: "request-sync",
            toolCallId: "sync",
            sessionId: "channel-1",
            userId: "user-1",
            questionInput: input,
            mode: "sync",
            tokens: [],
          })
          .unwrap();
      } else if (kind === "answered") {
        const token = store
          .listTokens(handle.questionCallId)
          .unwrap()
          .find((token) => token.questionIndex === 1 && token.kind === "custom")!;
        store
          .applyAnswer({
            tokenSha256: token.tokenSha256,
            platform: "discord",
            channelId: "channel-1",
            messageId: "card-1",
            userId: "user-1",
            answer: { kind: "custom", text: "Tomorrow" },
            nextTokens: [],
          })
          .unwrap();
      } else if (kind !== "unowned") store.transitionPending(handle.questionCallId, kind).unwrap();
      const nextPort = new TestQuestionPort();
      const next = createService(store, nextPort, undefined, () => Result.ok(kind !== "unowned"));
      (await next.start()).unwrap();
      next.finishStartupRecovery();
      await flushMicrotasks();
      const id = kind === "sync" ? "sync" : handle.questionCallId;
      expect(store.getById(id).unwrap()?.state).toBe(
        kind === "sync" || kind === "unowned" ? "interrupted" : kind,
      );
      await next.stop();
      store.close();
    },
  );

  it("honors cancellation while a card search is in flight", async () => {
    const { store, service, handle } = await retainedQuestion();
    await service.stop();
    const nextPort = new TestQuestionPort();
    const search = Promise.withResolvers<void>();
    const searching = Promise.withResolvers<void>();
    using _find = spyOn(nextPort, "findCard").mockImplementation(async () => {
      searching.resolve();
      await search.promise;
      return Result.ok(null);
    });
    const next = createService(store, nextPort, undefined, () => Result.ok(true));
    (await next.start()).unwrap();
    next.finishStartupRecovery();
    await searching.promise;
    const cancelled = next.cancelRequest("request-1");
    search.resolve();
    await cancelled;
    await flushMicrotasks();
    expect(store.getById(handle.questionCallId).unwrap()?.state).toBe("cancelled");
    expect(nextPort.prompts).toEqual([]);
    expect(nextPort.edits.every(({ shows }) => shows === "cancelled")).toBe(true);
    await next.stop();
    store.close();
  });

  it("does not replace a deleted card after cancellation wins during its edit", async () => {
    const { store, service, handle } = await retainedQuestion();
    await service.stop();
    const nextPort = new TestQuestionPort();
    const edit = Promise.withResolvers<void>();
    const editing = Promise.withResolvers<void>();
    using _edit = spyOn(nextPort, "update").mockImplementationOnce(async () => {
      editing.resolve();
      await edit.promise;
      return Result.err(
        new SurfaceMessageNotFound({
          platform: "discord",
          operation: "edit-message",
          message: "deleted",
        }),
      );
    });
    const next = createService(store, nextPort, undefined, () => Result.ok(true));
    (await next.start()).unwrap();
    next.finishStartupRecovery();
    await editing.promise;
    const cancelled = next.cancelRequest("request-1");
    edit.resolve();
    await cancelled;
    expect(nextPort.prompts).toEqual([]);
    expect(store.getById(handle.questionCallId).unwrap()?.state).toBe("cancelled");
    await next.stop();
    store.close();
  });

  it("replaces a deleted card once and preserves its replacement on the next restart", async () => {
    const { store, service, handle } = await retainedQuestion();
    await service.stop();
    const nextPort = new TestQuestionPort();
    using _edit = spyOn(nextPort, "update").mockImplementationOnce(async () =>
      Result.err(
        new SurfaceMessageNotFound({
          platform: "discord",
          operation: "edit-message",
          message: "deleted",
        }),
      ),
    );
    const next = createService(store, nextPort, undefined, () => Result.ok(true));
    (await next.start()).unwrap();
    next.finishStartupRecovery();
    await flushMicrotasks();
    expect(nextPort.prompts).toHaveLength(1);
    const shown = nextPort.visiblePrompt!;
    expect(shown.ordinal).toBe(2);
    await next.stop();
    const finalPort = new TestQuestionPort();
    finalPort.unheard = tokens(shown);
    const final = createService(store, finalPort, undefined, () => Result.ok(true));
    (await final.start()).unwrap();
    final.finishStartupRecovery();
    await flushMicrotasks();
    expect(finalPort.prompts).toEqual([]);
    expect(finalPort.edits).toEqual([]);
    expect(store.getById(handle.questionCallId).unwrap()?.state).toBe("pending");
    await final.stop();
    store.close();
  });

  it("does not interpret an unavailable card search as a missing card", async () => {
    jest.useFakeTimers();
    const { store, port, service } = await retainedQuestion();
    const shown = port.visiblePrompt!;
    await service.stop();
    const nextPort = new TestQuestionPort();
    nextPort.unheard = tokens(shown);
    nextPort.searchFailure = new SurfaceUnavailable({
      platform: "discord",
      operation: "read-message",
      message: "offline",
    });
    const next = createService(store, nextPort, undefined, () => Result.ok(true));
    (await next.start()).unwrap();
    next.finishStartupRecovery();
    await flushMicrotasks();
    expect(nextPort.edits).toEqual([]);
    expect(nextPort.prompts).toEqual([]);
    nextPort.searchFailure = null;
    jest.advanceTimersByTime(1_000);
    await flushMicrotasks();
    expect(nextPort.searches).toBe(2);
    expect(nextPort.edits).toEqual([]);
    await next.stop();
    store.close();
  });
});

describe("deferred delivery cancellation", () => {
  async function pendingDeliveries(store: SqliteQuestionStore) {
    for (const requestDeliveryId of ["delivery-1", "delivery-2"]) {
      store
        .create({
          questionCallId: requestDeliveryId,
          requestDeliveryId,
          requestId: "shared-request",
          toolCallId: "same-tool",
          sessionId: "channel-1",
          userId: "user-1",
          questionInput: input,
          mode: "deferred",
          tokens: [],
        })
        .unwrap();
    }
    const service = createService(store, new TestQuestionPort(), undefined, () => Result.ok(true));
    (await service.start()).unwrap();
    return service;
  }

  it("cancels only the selected delivery including its unbound restored question", async () => {
    const store = await createStore();
    const service = await pendingDeliveries(store);
    const completion = (
      await service.begin(askInput("same-tool", { requestId: "shared-request" }))
    ).unwrap().completion;
    expect((await service.cancelDeferredDelivery("other-request", "delivery-1")).isOk()).toBe(true);
    expect(store.getById("delivery-1").unwrap()?.state).toBe("pending");
    expect((await service.cancelDeferredDelivery("shared-request", "delivery-1")).isOk()).toBe(
      true,
    );
    expect(await completion).toMatchObject({ error: { _tag: "QuestionCancelled" } });
    expect(store.getById("delivery-1").unwrap()?.state).toBe("cancelled");
    expect(store.getById("delivery-2").unwrap()).toMatchObject({
      state: "pending",
      messageId: null,
    });
    expect((await service.cancelDeferredDelivery("shared-request", "delivery-1")).isOk()).toBe(
      true,
    );
    await service.stop();
    store.close();
  });

  it("reports an unresolved write failure and retries that delivery after its waiter settled", async () => {
    jest.useFakeTimers();
    const store = await createStore((dbPath) => new TransitionFailingQuestionStore({ dbPath }));
    const service = await pendingDeliveries(store);
    expect(await service.cancelDeferredDelivery("shared-request", "delivery-1")).toMatchObject({
      error: { _tag: "QuestionStoreFailed", code: "SQLITE_IOERR" },
    });
    expect(store.getById("delivery-1").unwrap()?.state).toBe("pending");
    expect(store.getById("delivery-2").unwrap()?.state).toBe("pending");
    expect(service.listDeferred("shared-request").isOk()).toBe(true);
    (store as TransitionFailingQuestionStore).isFull = false;
    expect((await service.cancelDeferredDelivery("shared-request", "delivery-1")).isOk()).toBe(
      true,
    );
    expect(store.getById("delivery-1").unwrap()?.state).toBe("cancelled");
    expect(store.getById("delivery-2").unwrap()?.state).toBe("pending");
    await service.stop();
    store.close();
  });
});
