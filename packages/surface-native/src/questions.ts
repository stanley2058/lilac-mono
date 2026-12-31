import { createHash, randomUUID } from "node:crypto";
import type { NativeQuestion, NativeRpcInputs } from "@stanley2058/lilac-client-protocol";
import { Result } from "better-result";
import {
  type QuestionAnswers,
  QuestionCancelled,
  QuestionInterrupted,
  QuestionTimedOut,
  QuestionUnavailable,
  type QuestionHandle,
  type QuestionRequest,
  type QuestionServiceError,
} from "@stanley2058/lilac-surface-contracts/question-domain";
import { QUESTION_INACTIVITY_TIMEOUT_MS } from "@stanley2058/lilac-request-delivery/question-service";
import type { SurfaceQuestionPort } from "@stanley2058/lilac-surface-contracts/question";
import { nativeSurfaceError } from "./adapter";
import { nativeFailure } from "@stanley2058/lilac-native-store/errors";
import type { NativeStore, NativeStoreError } from "@stanley2058/lilac-native-store/store";

/** After this, a transaction that the store has refused gets another attempt. */
const STORE_RETRY_MS = 5_000;

type QuestionOutcome = Result<QuestionAnswers, QuestionServiceError>;
type ClosedState = "cancelled" | "expired" | "interrupted";

function isRefusal(error: NativeStoreError): boolean {
  return error._tag === "NativeStoreFailure" && error.temporary === true;
}

function questionFailure(error: { message: string }): QuestionUnavailable {
  return new QuestionUnavailable({ message: error.message });
}

function incompleteQuestion() {
  return nativeSurfaceError(
    "send-message",
    nativeFailure("invalid", "Native questions require a complete question call"),
  );
}

export class NativeQuestions {
  private readonly syncStops = new Set<() => void>();
  private readonly lateCloses = new Set<ReturnType<typeof setTimeout>>();

  constructor(private readonly store: NativeStore) {}

  readonly port: SurfaceQuestionPort<"native"> = {
    begin: (input) => this.begin(input),
    present: async () => Result.err(incompleteQuestion()),
    presentEnd: async () => Result.err(incompleteQuestion()),
    update: async () => Result.ok(undefined),
    finish: async () => Result.ok(undefined),
    subscribeAnswers: async () => ({
      stop: async () => {
        for (const stop of this.syncStops) stop();
        // The next start closes these questions.
        for (const timer of this.lateCloses) clearTimeout(timer);
        this.lateCloses.clear();
      },
    }),
  };

  async begin(input: QuestionRequest): Promise<Result<QuestionHandle, QuestionServiceError>> {
    return Result.gen(function* (this: NativeQuestions) {
      const question = yield* this.create(input).mapError(questionFailure);
      const completion =
        question.mode === "sync"
          ? this.waitForReply(input, question)
          : Promise.resolve(Result.ok([]));
      return Result.ok({
        mode: question.mode,
        questionCallId: question.questionCallId,
        completion,
      });
    }, this);
  }

  private create(input: QuestionRequest) {
    const questionCallId = createHash("sha256")
      .update(JSON.stringify([input.requestDeliveryId, input.toolCallId]))
      .digest("hex");
    return this.store.createQuestion(input.userId, input.sessionId, questionCallId, () => {
      const prompts = input.questions.questions.map((question, index) => ({
        ordinal: index + 1,
        total: input.questions.questions.length,
        header: question.header,
        question: question.question,
        options: question.options.map((option, index) => ({
          index: index + 1,
          label: option.label,
          description: option.description,
          token: randomUUID(),
        })),
        customToken: randomUUID(),
      }));
      const prompt = prompts[0];
      if (!prompt) return Result.err(nativeFailure("invalid", "A question is required"));
      return Result.ok({
        questionCallId,
        requestId: input.requestId,
        respondentId: input.userId,
        historyGeneration: 0,
        mode: input.mode ?? "deferred",
        prompts,
        view: { state: "pending", prompt },
      } satisfies NativeQuestion);
    });
  }

  recover() {
    return this.store.closeAbandonedPrompts();
  }

  read(actorId: string, input: NativeRpcInputs["questions"]["read"]) {
    return this.store.readQuestion(actorId, input.threadId, input.messageId);
  }

  pending(actorId: string, input: NativeRpcInputs["questions"]["pending"]) {
    return this.store.listPendingQuestions(actorId, input.threadId);
  }

  dismiss(actorId: string, input: NativeRpcInputs["questions"]["dismiss"]) {
    return this.store.dismissQuestion(actorId, input);
  }

  /** What the user has made of the question, or null while it is open. */
  private outcomeOf(
    input: QuestionRequest,
    messageId: string,
  ): Result<QuestionOutcome | null, NativeStoreError> {
    return Result.gen(function* (this: NativeQuestions) {
      const { view } = yield* this.read(input.userId, { threadId: input.sessionId, messageId });
      switch (view.state) {
        case "pending":
          return Result.ok(null);
        case "cancelled":
          return Result.ok(Result.err(new QuestionCancelled({ message: "Question cancelled" })));
        case "expired":
          return Result.ok(Result.err(new QuestionTimedOut({ message: "Question timed out" })));
      }
      if (view.state !== "answered" || !view.replyInputId)
        return Result.ok(
          Result.err(new QuestionInterrupted({ message: "Question closed without a reply" })),
        );
      const reply = yield* this.store.getInput(view.replyInputId);
      const answers: QuestionAnswers = [
        {
          questionId: messageId,
          answer: {
            kind: "message",
            text: reply.text,
            messageId: reply.messageId,
            attachmentIds: reply.attachmentIds,
          },
        },
      ];
      return Result.ok(Result.ok(answers));
    }, this);
  }

  /** Nobody waits for the question any more, so only its card is left to close. */
  private closeLater(input: QuestionRequest, messageId: string, state: ClosedState): void {
    const timer = setTimeout(() => {
      this.lateCloses.delete(timer);
      this.store
        .finishQuestion(input.userId, input.sessionId, messageId, state)
        .tapError((error) => {
          if (isRefusal(error)) this.closeLater(input, messageId, state);
        });
    }, STORE_RETRY_MS);
    this.lateCloses.add(timer);
  }

  private waitForReply(input: QuestionRequest, initial: NativeQuestion): Promise<QuestionOutcome> {
    const messageId = initial.questionCallId;
    return new Promise((resolve) => {
      let settled = false;
      let unsubscribe = () => {};
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let recheck: ReturnType<typeof setTimeout> | undefined;
      const settle = (result: QuestionOutcome) => {
        if (settled) return;
        settled = true;
        unsubscribe();
        clearTimeout(timeout);
        clearTimeout(recheck);
        input.signal?.removeEventListener("abort", abort);
        this.syncStops.delete(stop);
        resolve(result);
      };
      const check = () => {
        if (settled) return;
        this.outcomeOf(input, messageId).match({
          ok: (outcome) => {
            if (outcome) settle(outcome);
          },
          err: (error) => {
            if (!isRefusal(error)) return settle(Result.err(questionFailure(error)));
            clearTimeout(recheck);
            recheck = setTimeout(check, STORE_RETRY_MS);
          },
        });
      };
      const finish = (state: ClosedState, onRefusal: () => void) => {
        this.store.finishQuestion(input.userId, input.sessionId, messageId, state).match({
          // An answer that came first counts.
          ok: check,
          err: (error) => {
            if (isRefusal(error)) return onRefusal();
            settle(Result.err(questionFailure(error)));
          },
        });
      };
      // Until the store takes the end, the user can still answer.
      const expire = () =>
        finish("expired", () => {
          timeout = setTimeout(expire, STORE_RETRY_MS);
        });
      const leave = (state: ClosedState, error: QuestionServiceError) => {
        finish(state, () => this.closeLater(input, messageId, state));
        settle(Result.err(error));
      };
      const abort = () =>
        leave("cancelled", new QuestionCancelled({ message: "Question cancelled" }));
      const stop = () =>
        leave("interrupted", new QuestionInterrupted({ message: "Question interrupted" }));
      this.syncStops.add(stop);
      unsubscribe = this.store.subscribe((threadId) => {
        if (threadId === input.sessionId) check();
      });
      timeout = setTimeout(expire, QUESTION_INACTIVITY_TIMEOUT_MS);
      input.signal?.addEventListener("abort", abort, { once: true });
      if (input.signal?.aborted) abort();
      check();
    });
  }
}
