import { Database } from "bun:sqlite";
import { classifyBunSqliteError, runBunSqliteTransaction } from "@stanley2058/lilac-utils";
import { requireSupportedTable } from "@stanley2058/lilac-utils/sqlite";
import { Result, type Result as ResultType } from "better-result";
import { z } from "zod";

import {
  captureRuntimeError,
  projectCapturedRuntimeError,
} from "@stanley2058/lilac-utils/runtime-error-format";
import {
  adaptToolResultToHost,
  preserveToolPanic,
} from "@stanley2058/lilac-utils/tool-result-adapters";
import {
  questionAnswersSchema,
  questionInputSchema,
  QuestionStoreCorrupt,
  QuestionStoreFailed,
  type QuestionActionToken,
  type QuestionAnswer,
  type QuestionCall,
  type QuestionCallState,
  type QuestionInput,
  type QuestionPlatform,
} from "@stanley2058/lilac-surface-contracts/question-domain";

type QuestionCallRow = {
  question_call_id: string;
  request_delivery_id: string;
  request_id: string;
  tool_call_id: string;
  platform: string;
  mode: string;
  session_id: string;
  user_id: string;
  input_json: string;
  current_index: number;
  answers_json: string;
  message_id: string | null;
  state: string;
  created_at: number;
  updated_at: number;
};

type QuestionTokenRow = {
  token_sha256: string;
  question_call_id: string;
  question_index: number;
  kind: "option" | "custom";
  option_index: number | null;
};

const questionCallStateSchema = z.enum([
  "pending",
  "answered",
  "cancelled",
  "interrupted",
  "expired",
]);

export type QuestionStoreError = QuestionStoreFailed | QuestionStoreCorrupt;

function storeFailure(operation: string, cause: Error): QuestionStoreFailed | undefined {
  const classified = classifyBunSqliteError(cause);
  if (!classified) return undefined;
  return new QuestionStoreFailed({
    operation,
    code: classified.code,
    message: `Question store SQLite ${operation} failed`,
  });
}

function captureStoreOperation<T>(
  operation: string,
  effect: () => Awaited<T>,
): ResultType<T, QuestionStoreFailed> {
  const captured = Result.try({
    try: effect,
    catch: captureRuntimeError,
  });
  if (captured.isErr()) {
    const cause = preserveToolPanic(
      projectCapturedRuntimeError(captured.error, "Opaque question store failure"),
    );
    const failure = storeFailure(operation, cause);
    if (failure) return Result.err(failure);
    return adaptToolResultToHost(Result.err(cause));
  }
  return Result.ok(captured.value);
}

function serializeQuestionAnswers(answers: readonly QuestionAnswer[]): string {
  return JSON.stringify(answers);
}

function parseStoredJson(value: string): ResultType<unknown, Error> {
  return Result.try({
    try: () => JSON.parse(value) as unknown,
    catch: () => new Error("Stored question JSON is malformed"),
  });
}

export function decodeQuestionCallRow(
  row: QuestionCallRow,
): ResultType<QuestionCall, QuestionStoreCorrupt> {
  const inputJson = parseStoredJson(row.input_json).unwrapOr(null);
  const answersJson = parseStoredJson(row.answers_json).unwrapOr(null);
  const input = questionInputSchema.safeParse(inputJson);
  const answers = questionAnswersSchema.safeParse(answersJson);
  const state = questionCallStateSchema.safeParse(row.state);
  if (
    !input.success ||
    !answers.success ||
    !state.success ||
    (row.platform !== "discord" && row.platform !== "native") ||
    (row.mode !== "sync" && row.mode !== "deferred") ||
    !Number.isSafeInteger(row.current_index) ||
    row.current_index < 0 ||
    row.current_index >= input.data.questions.length
  ) {
    return Result.err(
      new QuestionStoreCorrupt({
        questionCallId: row.question_call_id,
        message: "Stored question call is invalid",
      }),
    );
  }
  return Result.ok({
    questionCallId: row.question_call_id,
    requestDeliveryId: row.request_delivery_id,
    requestId: row.request_id,
    toolCallId: row.tool_call_id,
    platform: row.platform,
    mode: row.mode,
    sessionId: row.session_id,
    userId: row.user_id,
    input: input.data,
    currentIndex: row.current_index,
    answers: answers.data,
    messageId: row.message_id,
    state: state.data,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

/** What a press on a card means for its question. */
export type PressedQuestion =
  | { readonly disposition: "not-found" | "unauthorized" }
  | { readonly disposition: "stale"; readonly questionCallId: string }
  | { readonly disposition: "accepted"; readonly call: QuestionCall };

export type StoredQuestions = {
  readonly calls: readonly QuestionCall[];
  readonly unreadable: readonly QuestionStoreCorrupt[];
};

function decodeQuestionCallRows(rows: readonly QuestionCallRow[]): StoredQuestions {
  const calls: QuestionCall[] = [];
  const unreadable: QuestionStoreCorrupt[] = [];
  for (const row of rows) {
    decodeQuestionCallRow(row).match({
      ok: (call) => calls.push(call),
      err: (error) => unreadable.push(error),
    });
  }
  return { calls, unreadable };
}

export class SqliteQuestionStore {
  readonly #database: Database;
  readonly #now: () => number;

  constructor(input: { readonly dbPath: string; readonly now?: () => number }) {
    this.#database = new Database(input.dbPath, { create: true, strict: true });
    this.#now = input.now ?? Date.now;
    this.#database.run("PRAGMA foreign_keys = ON");
    this.#database.run("PRAGMA journal_mode = WAL");
    this.#database.run(`
      CREATE TABLE IF NOT EXISTS agent_question_calls (
        question_call_id TEXT PRIMARY KEY NOT NULL,
        request_delivery_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        tool_call_id TEXT NOT NULL,
        platform TEXT NOT NULL CHECK (platform IN ('discord', 'native')),
        mode TEXT NOT NULL DEFAULT 'sync' CHECK (mode IN ('sync', 'deferred')),
        session_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        input_json TEXT NOT NULL,
        current_index INTEGER NOT NULL,
        answers_json TEXT NOT NULL,
        message_id TEXT,
        state TEXT NOT NULL CHECK (state IN ('pending', 'answered', 'cancelled', 'interrupted', 'expired')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        card_due INTEGER NOT NULL DEFAULT 0,
        UNIQUE (request_delivery_id, tool_call_id),
        FOREIGN KEY (request_delivery_id) REFERENCES request_delivery_records(request_delivery_id)
          ON DELETE CASCADE
      ) STRICT;
      CREATE TABLE IF NOT EXISTS agent_question_tokens (
        token_sha256 TEXT PRIMARY KEY NOT NULL,
        question_call_id TEXT NOT NULL,
        question_index INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('option', 'custom')),
        option_index INTEGER,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (question_call_id) REFERENCES agent_question_calls(question_call_id)
          ON DELETE CASCADE
      ) STRICT;
      CREATE INDEX IF NOT EXISTS agent_question_calls_pending_idx
        ON agent_question_calls(state, created_at);
      CREATE INDEX IF NOT EXISTS agent_question_tokens_call_idx
        ON agent_question_tokens(question_call_id, question_index);
    `);
    adaptToolResultToHost(
      requireSupportedTable(this.#database, {
        file: "request-delivery.db",
        table: "agent_question_calls",
        definition: "platform IN ('discord', 'native')",
      }),
    );
    this.#addCardDue();
    this.#database.run(
      "CREATE INDEX IF NOT EXISTS agent_question_calls_request_idx ON agent_question_calls(request_id, mode)",
    );
  }

  /** 1 while the surface can show something else than this row. A build that does not know the column leaves it at 0. */
  #addCardDue(): void {
    const column = this.#database
      .query("SELECT 1 FROM pragma_table_info('agent_question_calls') WHERE name = 'card_due'")
      .get();
    if (column) return;
    this.#database.run(
      "ALTER TABLE agent_question_calls ADD COLUMN card_due INTEGER NOT NULL DEFAULT 0",
    );
  }

  listDeferred(
    requestId: string,
    requestDeliveryId?: string,
  ): ResultType<QuestionCall[], QuestionStoreError> {
    const rows = captureStoreOperation("list-deferred", () =>
      this.#database
        .query<QuestionCallRow, [string, string | null, string | null]>(
          "SELECT * FROM agent_question_calls WHERE request_id = ? AND (? IS NULL OR request_delivery_id = ?) AND mode = 'deferred' AND (message_id IS NOT NULL OR state = 'pending') ORDER BY created_at, question_call_id",
        )
        .all(requestId, requestDeliveryId ?? null, requestDeliveryId ?? null),
    );
    return rows.andThen((values) => Result.all(values.map(decodeQuestionCallRow)));
  }

  listPending(): ResultType<StoredQuestions, QuestionStoreFailed> {
    return captureStoreOperation("list-pending", () =>
      decodeQuestionCallRows(
        this.#database
          .query<QuestionCallRow, []>(
            "SELECT * FROM agent_question_calls WHERE state = 'pending' ORDER BY created_at",
          )
          .all(),
      ),
    );
  }

  listTokens(questionCallId: string): ResultType<QuestionActionToken[], QuestionStoreFailed> {
    return captureStoreOperation("list-tokens", () =>
      this.#database
        .query<QuestionTokenRow, [string]>(
          "SELECT * FROM agent_question_tokens WHERE question_call_id = ?",
        )
        .all(questionCallId)
        .map((token) => ({
          tokenSha256: token.token_sha256,
          questionIndex: token.question_index,
          kind: token.kind,
          optionIndex: token.option_index,
        })),
    );
  }

  restoreTokens(
    call: Pick<QuestionCall, "questionCallId" | "currentIndex">,
    tokens: readonly QuestionActionToken[],
  ): ResultType<boolean, QuestionStoreFailed> {
    return runBunSqliteTransaction(
      this.#database,
      () => {
        const current = this.#selectCall(call.questionCallId);
        if (current?.state !== "pending" || current.current_index !== call.currentIndex)
          return Result.ok(false);
        const now = this.#now();
        const stored = new Set(
          this.#database
            .query<{ token_sha256: string }, [string]>(
              "SELECT token_sha256 FROM agent_question_tokens WHERE question_call_id = ?",
            )
            .all(call.questionCallId)
            .map((token) => token.token_sha256),
        );
        for (const token of tokens) {
          if (stored.has(token.tokenSha256)) continue;
          this.#insertToken(call.questionCallId, token, now);
        }
        this.#database
          .query<never, [string]>(
            "UPDATE agent_question_calls SET card_due = 1 WHERE question_call_id = ?",
          )
          .run(call.questionCallId);
        return Result.ok(true);
      },
      (cause) => storeFailure("restore-tokens", cause),
    );
  }

  close(): void {
    this.#database.close();
  }

  getByIdentity(
    requestDeliveryId: string,
    toolCallId: string,
  ): ResultType<QuestionCall | null, QuestionStoreError> {
    const selected = captureStoreOperation("get-by-identity", () =>
      this.#database
        .query<QuestionCallRow, [string, string]>(
          `SELECT * FROM agent_question_calls
           WHERE request_delivery_id = ? AND tool_call_id = ?`,
        )
        .get(requestDeliveryId, toolCallId),
    );
    return selected.andThen((row) => (row ? decodeQuestionCallRow(row) : Result.ok(null)));
  }

  getById(questionCallId: string): ResultType<QuestionCall | null, QuestionStoreError> {
    const selected = captureStoreOperation("get-by-id", () => this.#selectCall(questionCallId));
    return selected.andThen((row) => (row ? decodeQuestionCallRow(row) : Result.ok(null)));
  }

  create(input: {
    readonly questionCallId: string;
    readonly requestDeliveryId: string;
    readonly requestId: string;
    readonly toolCallId: string;
    readonly sessionId: string;
    readonly userId: string;
    readonly questionInput: QuestionInput;
    readonly platform?: QuestionPlatform;
    readonly mode?: "sync" | "deferred";
    readonly tokens: readonly QuestionActionToken[];
  }): ResultType<QuestionCall, QuestionStoreError> {
    const now = this.#now();
    return runBunSqliteTransaction(
      this.#database,
      () => {
        const inserted = this.#database
          .query<
            never,
            [string, string, string, string, string, string, string, string, string, number, number]
          >(
            `INSERT OR IGNORE INTO agent_question_calls (
              question_call_id, request_delivery_id, request_id, tool_call_id, platform, mode,
              session_id, user_id, input_json, current_index, answers_json, message_id,
              state, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '[]', NULL, 'pending', ?, ?)`,
          )
          .run(
            input.questionCallId,
            input.requestDeliveryId,
            input.requestId,
            input.toolCallId,
            input.platform ?? "discord",
            input.mode ?? "sync",
            input.sessionId,
            input.userId,
            JSON.stringify(input.questionInput),
            now,
            now,
          );
        if (inserted.changes === 0) {
          return this.getByIdentity(input.requestDeliveryId, input.toolCallId).andThen((call) =>
            call
              ? Result.ok(call)
              : Result.err(
                  new QuestionStoreCorrupt({
                    questionCallId: input.questionCallId,
                    message: "Question identity conflict has no stored call",
                  }),
                ),
          );
        }
        for (const token of input.tokens) this.#insertToken(input.questionCallId, token, now);
        const row = this.#selectCall(input.questionCallId);
        return row
          ? decodeQuestionCallRow(row)
          : Result.err(
              new QuestionStoreCorrupt({
                questionCallId: input.questionCallId,
                message: "Created question call is missing",
              }),
            );
      },
      (cause) => storeFailure("create", cause),
    );
  }

  /** The questions whose cards can still show something else. */
  listDueCards(): ResultType<StoredQuestions, QuestionStoreFailed> {
    return captureStoreOperation("list-due-cards", () =>
      decodeQuestionCallRows(
        this.#database
          .query<QuestionCallRow, []>(
            "SELECT * FROM agent_question_calls WHERE card_due = 1 ORDER BY created_at",
          )
          .all(),
      ),
    );
  }

  markCardDue(questionCallId: string): ResultType<void, QuestionStoreFailed> {
    return captureStoreOperation("mark-card-due", () => {
      this.#database
        .query<never, [string]>(
          "UPDATE agent_question_calls SET card_due = 1 WHERE question_call_id = ?",
        )
        .run(questionCallId);
    });
  }

  /** The card stays due when the question has changed since `shown` was read. */
  markCardShown(
    shown: Pick<QuestionCall, "questionCallId" | "state" | "currentIndex">,
  ): ResultType<void, QuestionStoreFailed> {
    return captureStoreOperation("mark-card-shown", () => {
      this.#database
        .query<never, [string, string, number]>(
          `UPDATE agent_question_calls SET card_due = 0
           WHERE question_call_id = ? AND state = ? AND current_index = ?`,
        )
        .run(shown.questionCallId, shown.state, shown.currentIndex);
    });
  }

  bindMessage(questionCallId: string, messageId: string): ResultType<void, QuestionStoreFailed> {
    return captureStoreOperation("bind-message", () => {
      this.#database
        .query<never, [string, number, string]>(
          `UPDATE agent_question_calls SET message_id = ?,
             updated_at = CASE WHEN state = 'pending' THEN ? ELSE updated_at END
           WHERE question_call_id = ?`,
        )
        .run(messageId, this.#now(), questionCallId);
    });
  }

  hasToken(questionCallId: string, tokenSha256: string): ResultType<boolean, QuestionStoreFailed> {
    return captureStoreOperation("has-token", () => {
      const token = this.#database
        .query<QuestionTokenRow, [string]>(
          "SELECT * FROM agent_question_tokens WHERE token_sha256 = ?",
        )
        .get(tokenSha256);
      return token?.question_call_id === questionCallId;
    });
  }

  validateActivity(input: {
    readonly tokenSha256: string;
    readonly platform: QuestionPlatform;
    readonly channelId: string;
    readonly userId: string;
  }): ResultType<PressedQuestion, QuestionStoreError> {
    const selected = captureStoreOperation("validate-activity", () => {
      const token = this.#database
        .query<QuestionTokenRow, [string]>(
          "SELECT * FROM agent_question_tokens WHERE token_sha256 = ?",
        )
        .get(input.tokenSha256);
      return {
        token,
        row: token ? this.#selectCall(token.question_call_id) : null,
      };
    });
    return selected.andThen(({ token, row }) => {
      if (!token || !row) return Result.ok({ disposition: "not-found" as const });
      return decodeQuestionCallRow(row).map((call): PressedQuestion => {
        if (call.state !== "pending" || token.question_index !== call.currentIndex) {
          return { disposition: "stale", questionCallId: call.questionCallId };
        }
        if (
          call.platform !== input.platform ||
          call.sessionId !== input.channelId ||
          call.userId !== input.userId
        ) {
          return { disposition: "unauthorized" };
        }
        return { disposition: "accepted", call };
      });
    });
  }

  /** The buttons of the earlier parts keep their tokens, so that a press on one of them still finds its question. */
  applyAnswer(input: {
    readonly tokenSha256: string;
    readonly platform: QuestionPlatform;
    readonly channelId: string;
    readonly messageId: string;
    readonly userId: string;
    readonly answer:
      | { readonly kind: "option"; readonly optionIndex: number }
      | { readonly kind: "custom"; readonly text: string };
    /** For the part after the answered one. Without them, nobody could answer it. */
    readonly nextTokens: readonly QuestionActionToken[];
  }): ResultType<PressedQuestion, QuestionStoreError> {
    const now = this.#now();
    return runBunSqliteTransaction(
      this.#database,
      () => {
        const token = this.#database
          .query<QuestionTokenRow, [string]>(
            "SELECT * FROM agent_question_tokens WHERE token_sha256 = ?",
          )
          .get(input.tokenSha256);
        if (!token) return Result.ok({ disposition: "not-found" });
        const row = this.#selectCall(token.question_call_id);
        if (!row) return Result.ok({ disposition: "not-found" });
        const decoded = decodeQuestionCallRow(row);
        if (decoded.isErr()) return Result.err(decoded.error);
        const call = decoded.value;
        const stale = { disposition: "stale", questionCallId: call.questionCallId } as const;
        if (call.state !== "pending" || token.question_index !== call.currentIndex) {
          return Result.ok(stale);
        }
        if (
          call.platform !== input.platform ||
          call.sessionId !== input.channelId ||
          call.userId !== input.userId
        ) {
          return Result.ok({ disposition: "unauthorized" });
        }
        if (token.kind !== input.answer.kind) return Result.ok(stale);
        if (
          input.answer.kind === "option" &&
          (token.option_index !== input.answer.optionIndex || token.option_index === null)
        ) {
          return Result.ok(stale);
        }
        const question = call.input.questions[call.currentIndex];
        if (!question) return Result.ok(stale);
        let answer: QuestionAnswer;
        if (input.answer.kind === "custom") {
          answer = {
            questionId: question.id,
            answer: { kind: "custom", text: input.answer.text },
          };
        } else {
          const option = question.options[input.answer.optionIndex - 1];
          if (!option) return Result.ok(stale);
          answer = {
            questionId: question.id,
            answer: { kind: "option", optionId: option.id },
          };
        }
        const answers = [...call.answers, answer];
        const answersJson = serializeQuestionAnswers(answers);
        const readable = decodeQuestionCallRow({ ...row, answers_json: answersJson }).match({
          ok: () => true,
          err: () => false,
        });
        if (!readable) {
          return Result.err(
            new QuestionStoreFailed({
              operation: "apply-answer",
              code: "INVALID_ANSWER",
              message: "The answer to the question is empty or too long",
            }),
          );
        }
        const answered = call.currentIndex + 1 >= call.input.questions.length;
        const state: QuestionCallState = answered ? "answered" : "pending";
        const currentIndex = answered ? call.currentIndex : call.currentIndex + 1;
        this.#database
          .query<never, [number, string, string, string, number, string]>(
            // Someone can press a card before Core has heard that the surface shows it.
            `UPDATE agent_question_calls
             SET current_index = ?, answers_json = ?, state = ?,
               message_id = COALESCE(message_id, ?), updated_at = ?, card_due = 1
             WHERE question_call_id = ? AND state = 'pending'`,
          )
          .run(currentIndex, answersJson, state, input.messageId, now, call.questionCallId);
        for (const token of input.nextTokens) this.#insertToken(call.questionCallId, token, now);
        const messageId = call.messageId ?? input.messageId;
        return Result.ok({
          disposition: "accepted",
          call: { ...call, currentIndex, answers, messageId, state, updatedAt: now },
        });
      },
      (cause) => storeFailure("apply-answer", cause),
    );
  }

  transitionPending(
    questionCallId: string,
    state: Extract<QuestionCallState, "cancelled" | "interrupted" | "expired">,
  ): ResultType<void, QuestionStoreFailed> {
    return captureStoreOperation("transition-pending", () => {
      this.#database
        .query<never, [string, number, string]>(
          `UPDATE agent_question_calls SET state = ?, updated_at = ?, card_due = 1
           WHERE question_call_id = ? AND state = 'pending'`,
        )
        .run(state, this.#now(), questionCallId);
    });
  }

  interruptPending(preserved: readonly string[] = []): ResultType<void, QuestionStoreFailed> {
    return captureStoreOperation("interrupt-pending", () => {
      this.#database.run(
        `UPDATE agent_question_calls SET state = 'interrupted', updated_at = ?, card_due = 1
         WHERE state = 'pending'${preserved.length > 0 ? ` AND question_call_id NOT IN (${preserved.map(() => "?").join(",")})` : ""}`,
        [this.#now(), ...preserved],
      );
    });
  }

  #selectCall(questionCallId: string): QuestionCallRow | null {
    return (
      this.#database
        .query<QuestionCallRow, [string]>(
          "SELECT * FROM agent_question_calls WHERE question_call_id = ?",
        )
        .get(questionCallId) ?? null
    );
  }

  #insertToken(questionCallId: string, token: QuestionActionToken, now: number): void {
    this.#database
      .query<never, [string, string, number, string, number | null, number]>(
        `INSERT INTO agent_question_tokens (
          token_sha256, question_call_id, question_index, kind, option_index, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        token.tokenSha256,
        questionCallId,
        token.questionIndex,
        token.kind,
        token.optionIndex,
        now,
      );
  }
}
