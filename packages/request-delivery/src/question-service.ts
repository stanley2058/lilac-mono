import { createHash } from "node:crypto";
import { Result, type Result as ResultType } from "better-result";

import {
  SurfaceQuestionAnswerHandlingFailed,
  type SurfaceQuestionActivity,
  type SurfaceQuestionAnswer,
  type SurfaceQuestionAnswerDisposition,
  type SurfaceQuestionInteractionUpdater,
  type SurfaceQuestionAnswerSubscription,
  type SurfaceQuestionPort,
  type SurfaceQuestionPrompt,
} from "@stanley2058/lilac-surface-contracts/question";
import type { SurfaceQuestionResolver } from "@stanley2058/lilac-surface-contracts/runtime-descriptor";
import type { SurfaceOperationError } from "@stanley2058/lilac-surface-contracts/adapter";
import { isAdapterPlatform } from "@stanley2058/lilac-event-bus/is-adapter-platform";
import {
  QuestionCancelled,
  QuestionInterrupted,
  QuestionPresentationFailed,
  QuestionStoreFailed,
  QuestionTimedOut,
  QuestionUnavailable,
  type QuestionActionToken,
  type QuestionAnswers,
  type QuestionCall,
  type QuestionHandle,
  type QuestionPlatform,
  type QuestionRequest,
  type QuestionServiceError,
} from "@stanley2058/lilac-surface-contracts/question-domain";
import { QuestionCards } from "./question-cards";
import { SqliteQuestionStore, type QuestionStoreError } from "./question-store";

type QuestionServiceLogger = {
  warn(message: string, context: Readonly<Record<string, unknown>>): void;
};

type PendingQuestion = {
  mode: "sync" | "deferred";
  readonly requestId: string;
  readonly completion: Promise<ResultType<QuestionAnswers, QuestionServiceError>>;
  readonly resolve: (result: ResultType<QuestionAnswers, QuestionServiceError>) => void;
  readonly onActivity?: () => void;
  timeout: ReturnType<typeof setTimeout> | null;
  interactionOperation: Promise<void> | null;
  terminalOperation: Promise<void> | null;
};

type QuestionEnd = "cancelled" | "interrupted" | "expired";

/** An end that the store has refused, and what the card needs once the store has it. */
type RefusedEnd = { readonly state: QuestionEnd; readonly settleCard: () => void };

export const QUESTION_INACTIVITY_TIMEOUT_MS = 10 * 60 * 1_000;
const REFUSED_END_RETRY_MS = 5_000;

type IssuedPrompt = {
  readonly prompt: SurfaceQuestionPrompt;
  readonly tokens: readonly QuestionActionToken[];
};

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function issuePrompt(call: QuestionCall): IssuedPrompt {
  const question = call.input.questions[call.currentIndex]!;
  const options = question.options.map((option, index) => {
    const token = crypto.randomUUID();
    return {
      view: {
        index: index + 1,
        label: option.label,
        description: option.description,
        token,
      },
      stored: {
        tokenSha256: sha256(token),
        questionIndex: call.currentIndex,
        kind: "option" as const,
        optionIndex: index + 1,
      },
    };
  });
  const customToken = crypto.randomUUID();
  return {
    prompt: {
      ordinal: call.currentIndex + 1,
      total: call.input.questions.length,
      header: question.header,
      question: question.question,
      options: options.map((option) => option.view),
      customToken,
    },
    tokens: [
      ...options.map((option) => option.stored),
      {
        tokenSha256: sha256(customToken),
        questionIndex: call.currentIndex,
        kind: "custom",
        optionIndex: null,
      },
    ],
  };
}

function presentationFailure(
  operation: "present" | "update",
  cause: SurfaceOperationError,
): QuestionPresentationFailed {
  return new QuestionPresentationFailed({
    operation,
    cause,
    message: `Question ${operation} failed: ${cause.message}`,
  });
}

function answerHandlingFailure(error: {
  readonly message: string;
}): SurfaceQuestionAnswerHandlingFailed {
  return new SurfaceQuestionAnswerHandlingFailed({ message: error.message });
}

export class QuestionService {
  readonly #deferredFailures = new Map<string, QuestionServiceError>();
  readonly #listeners = new Set<(requestId: string) => void>();
  readonly #waiters = new Map<string, PendingQuestion>();
  readonly #subscriptions: SurfaceQuestionAnswerSubscription[] = [];
  readonly #cards: QuestionCards;
  readonly #refusedEnds = new Map<string, RefusedEnd>();
  #refusedEndTimer: ReturnType<typeof setTimeout> | null = null;
  #isStopped = false;

  constructor(
    private readonly input: {
      readonly store: SqliteQuestionStore;
      readonly surfaces: SurfaceQuestionResolver;
      readonly logger: QuestionServiceLogger;
    },
  ) {
    this.#cards = new QuestionCards({
      ...input,
      onUnshowable: (questionCallId, cause) => this.endUnshowableQuestion(questionCallId, cause),
    });
  }

  supports(platform: string): boolean {
    return isAdapterPlatform(platform) && this.input.surfaces.resolve(platform) !== null;
  }

  async start(): Promise<ResultType<void, QuestionStoreError>> {
    for (const resolved of this.input.surfaces.entries()) {
      const subscription = await resolved.question.subscribeAnswers(
        async (answer, updateInteraction) =>
          await this.handleAnswer(
            answer as SurfaceQuestionAnswer<QuestionPlatform>,
            updateInteraction,
          ),
        async (activity) =>
          await this.handleActivity(activity as SurfaceQuestionActivity<QuestionPlatform>),
        async (activity) =>
          await this.handleDismiss(activity as SurfaceQuestionActivity<QuestionPlatform>),
      );
      this.#subscriptions.push(subscription);
    }

    return this.input.store.interruptPending();
  }

  /** The cards of questions that ended while the surface did not answer, or while Core was away. */
  finishStartupRecovery(): void {
    this.#cards.resume();
  }

  async stop(): Promise<void> {
    for (const subscription of this.#subscriptions.splice(0)) await subscription.stop();
    for (const [questionCallId, waiter] of this.#waiters) {
      this.clearQuestionTimeout(questionCallId);
      if (waiter.terminalOperation) {
        await waiter.terminalOperation;
        continue;
      }
      const operation = this.queueTerminalOperation(questionCallId, waiter, () =>
        this.interruptPendingQuestion(questionCallId, waiter.resolve),
      );
      await operation;
    }
    this.#isStopped = true;
    if (this.#refusedEndTimer) clearTimeout(this.#refusedEndTimer);
    this.#refusedEnds.clear();
    this.#cards.stop();
    this.#waiters.clear();
    this.#deferredFailures.clear();
  }

  subscribe(listener: (requestId: string) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  listDeferred(requestId: string) {
    const failure = this.#deferredFailures.get(requestId);
    if (failure) return Result.err(failure);
    return this.input.store.listDeferred(requestId);
  }

  async cancelRequest(requestId: string): Promise<void> {
    for (const [id, pending] of this.#waiters) {
      if (pending.requestId !== requestId) continue;
      await this.queueTerminalOperation(id, pending, () =>
        this.cancelPendingQuestion(id, pending.resolve),
      );
    }
    this.#deferredFailures.delete(requestId);
  }

  async ask(input: QuestionRequest): Promise<ResultType<QuestionAnswers, QuestionServiceError>> {
    const started = await this.begin({ ...input, mode: "sync" });
    if (started.isErr()) return Result.err(started.error);
    return await started.value.completion;
  }

  async begin(input: QuestionRequest): Promise<ResultType<QuestionHandle, QuestionServiceError>> {
    if (input.signal?.aborted) {
      return Result.err(new QuestionCancelled({ message: "Question cancelled" }));
    }
    const resolved = this.input.surfaces.resolve(input.platform ?? "discord");
    if (!resolved) {
      return Result.err(
        new QuestionUnavailable({
          message: "The active surface does not support questions",
        }),
      );
    }
    if (resolved.question.begin) return resolved.question.begin(input);
    const existing = this.input.store.getByIdentity(input.requestDeliveryId, input.toolCallId);
    if (existing.isErr()) return Result.err(existing.error);
    const call = existing.value;
    if (call) {
      if (!call.messageId)
        return Result.err(
          new QuestionInterrupted({ message: "The previous question was not presented" }),
        );
      const pending = this.#waiters.get(call.questionCallId);
      const completion =
        pending?.completion ??
        Promise.resolve(
          call.state === "answered"
            ? Result.ok(call.answers)
            : Result.err(
                new QuestionInterrupted({ message: "The previous question call did not complete" }),
              ),
        );
      return Result.ok({ mode: call.mode, questionCallId: call.questionCallId, completion });
    }

    const questionCallId = crypto.randomUUID();
    const initialCall: QuestionCall = {
      questionCallId,
      requestDeliveryId: input.requestDeliveryId,
      requestId: input.requestId,
      toolCallId: input.toolCallId,
      platform: input.platform ?? "discord",
      mode: input.mode ?? "deferred",
      sessionId: input.sessionId,
      userId: input.userId,
      input: input.questions,
      currentIndex: 0,
      answers: [],
      messageId: null,
      state: "pending",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const issued = issuePrompt(initialCall);
    const created = this.input.store.create({
      questionCallId,
      requestDeliveryId: input.requestDeliveryId,
      requestId: input.requestId,
      toolCallId: input.toolCallId,
      sessionId: input.sessionId,
      userId: input.userId,
      questionInput: input.questions,
      platform: input.platform ?? "discord",
      mode: input.mode ?? "deferred",
      tokens: issued.tokens,
    });
    if (created.isErr()) return Result.err(created.error);

    this.#cards.ask(questionCallId, issued.prompt);
    const port = resolved.question as SurfaceQuestionPort<QuestionPlatform>;
    const presented = await port.present({
      sessionRef: { platform: input.platform ?? "discord", channelId: input.sessionId },
      requestId: input.requestId,
      questionCallId,
      userId: input.userId,
      mode: input.mode ?? "deferred",
      ...(input.replyTo ? { replyTo: input.replyTo } : {}),
      prompt: issued.prompt,
    });
    const bound = presented.match({
      ok: ({ messageId }) => this.bindCard(questionCallId, messageId),
      err: (error) => this.endUnpresentedQuestion(initialCall, error),
    });
    if (bound.isErr()) return Result.err(bound.error);
    const completion = this.waitForAnswer(
      questionCallId,
      input.requestId,
      input.mode ?? "deferred",
      input.signal,
      input.onActivity,
    );
    return Result.ok({ mode: input.mode ?? "deferred", questionCallId, completion });
  }

  private bindCard(
    questionCallId: string,
    messageId: string,
  ): ResultType<void, QuestionServiceError> {
    return this.input.store.bindMessage(questionCallId, messageId).tapError(() => {
      const settleCard = () => void this.#cards.show(questionCallId, messageId);
      this.endQuestion(questionCallId, "cancelled", settleCard);
      settleCard();
    });
  }

  /**
   * Nobody else ends a question whose run goes on without it, and its card would take an answer that reaches no one. So
   * an end that the store refuses is stored later. The next start of Core ends what is still open.
   */
  private endQuestion(
    questionCallId: string,
    state: QuestionEnd,
    settleCard: () => void = () => void this.#cards.show(questionCallId),
  ): ResultType<void, QuestionStoreFailed> {
    return this.input.store.transitionPending(questionCallId, state).tapError((error) => {
      if (this.#isStopped) return;
      this.input.logger.warn("The end of a question waits for another attempt", {
        questionCallId,
        errorTag: error._tag,
        errorMessage: error.message,
      });
      this.#refusedEnds.set(questionCallId, { state, settleCard });
      this.scheduleRefusedEnds();
    });
  }

  private scheduleRefusedEnds(): void {
    this.#refusedEndTimer ??= setTimeout(() => {
      this.#refusedEndTimer = null;
      this.storeRefusedEnds();
      if (this.#refusedEnds.size > 0) this.scheduleRefusedEnds();
    }, REFUSED_END_RETRY_MS);
  }

  private storeRefusedEnds(): void {
    for (const [questionCallId, { state, settleCard }] of this.#refusedEnds) {
      this.input.store.transitionPending(questionCallId, state).tap(() => {
        this.#refusedEnds.delete(questionCallId);
        settleCard();
      });
    }
  }

  /** The surface can have posted the card all the same. */
  private endUnpresentedQuestion(
    { questionCallId, currentIndex }: QuestionCall,
    cause: SurfaceOperationError,
  ): ResultType<void, QuestionServiceError> {
    const stored = this.input.store.getById(questionCallId).unwrapOr(null);
    // Someone has pressed it.
    if (stored?.messageId) return Result.ok(undefined);
    const settleCard = () => {
      if (cause._tag === "SurfaceUnavailable") void this.#cards.show(questionCallId);
      else this.#cards.forget({ questionCallId, state: "cancelled", currentIndex });
    };
    this.endQuestion(questionCallId, "cancelled", settleCard);
    settleCard();
    return Result.err(presentationFailure("present", cause));
  }

  private endUnshowableQuestion(questionCallId: string, cause: SurfaceOperationError): void {
    const waiter = this.#waiters.get(questionCallId);
    if (!waiter) {
      this.endQuestion(questionCallId, "cancelled");
      return;
    }
    void this.queueTerminalOperation(questionCallId, waiter, async () => {
      this.endQuestion(questionCallId, "cancelled");
      waiter.resolve(Result.err(presentationFailure("update", cause)));
      await this.#cards.show(questionCallId);
    });
  }

  private waitForAnswer(
    questionCallId: string,
    requestId: string,
    mode: "sync" | "deferred",
    signal?: AbortSignal,
    onActivity?: () => void,
  ): Promise<ResultType<QuestionAnswers, QuestionServiceError>> {
    const completion = Promise.withResolvers<ResultType<QuestionAnswers, QuestionServiceError>>();
    const settle = (result: ResultType<QuestionAnswers, QuestionServiceError>) => {
      signal?.removeEventListener("abort", abort);
      this.clearQuestionTimeout(questionCallId);
      this.#waiters.delete(questionCallId);
      result.match({
        ok: () => undefined,
        err: (error) => {
          if (
            mode === "sync" ||
            error._tag === "QuestionCancelled" ||
            error._tag === "QuestionTimedOut" ||
            error._tag === "QuestionInterrupted"
          )
            return;
          this.#deferredFailures.set(requestId, error);
        },
      });
      completion.resolve(result);
      for (const listener of this.#listeners) listener(requestId);
    };
    const abort = () => {
      const waiter = this.#waiters.get(questionCallId);
      if (!waiter || waiter.terminalOperation) return;
      this.clearQuestionTimeout(questionCallId);
      const operation = this.queueTerminalOperation(questionCallId, waiter, () =>
        this.cancelPendingQuestion(questionCallId, settle),
      );
      void operation;
    };
    this.#waiters.set(questionCallId, {
      requestId,
      mode,
      completion: completion.promise,
      resolve: settle,
      ...(onActivity ? { onActivity } : {}),
      timeout: null,
      interactionOperation: null,
      terminalOperation: null,
    });
    this.resetQuestionTimeout(questionCallId);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    const stored = this.input.store.getById(questionCallId);
    stored.match({
      ok: (call) => {
        if (!call || call.state === "pending") return;
        if (call.state === "answered") {
          settle(Result.ok(call.answers));
          return;
        }
        settle(Result.err(new QuestionCancelled({ message: "Question cancelled" })));
      },
      err: (error) => settle(Result.err(error)),
    });
    return completion.promise;
  }

  private clearQuestionTimeout(questionCallId: string): void {
    const waiter = this.#waiters.get(questionCallId);
    if (!waiter?.timeout) return;
    clearTimeout(waiter.timeout);
    waiter.timeout = null;
  }

  private resetQuestionTimeout(questionCallId: string): void {
    const waiter = this.#waiters.get(questionCallId);
    if (!waiter || waiter.mode === "deferred") return;
    this.clearQuestionTimeout(questionCallId);
    const timeout = setTimeout(() => {
      const current = this.#waiters.get(questionCallId);
      if (current?.timeout !== timeout) return;
      current.timeout = null;
      const operation = this.queueTerminalOperation(questionCallId, current, () =>
        this.expirePendingQuestion(questionCallId, current.resolve),
      );
      void operation;
    }, QUESTION_INACTIVITY_TIMEOUT_MS);
    waiter.timeout = timeout;
  }

  private queueTerminalOperation(
    questionCallId: string,
    waiter: PendingQuestion,
    terminalize: () => Promise<void>,
  ): Promise<void> {
    if (waiter.terminalOperation) return waiter.terminalOperation;
    const interactionOperation = waiter.interactionOperation;
    const operation = (async () => {
      if (interactionOperation) await interactionOperation;
      if (this.#waiters.get(questionCallId) !== waiter) return;
      await terminalize();
    })();
    waiter.terminalOperation = operation;
    return operation;
  }

  private async runQuestionInteraction<T>(
    questionCallId: string,
    interact: () => Promise<T>,
  ): Promise<T> {
    const waiter = this.#waiters.get(questionCallId);
    if (!waiter) return await interact();
    const completed = Promise.withResolvers<void>();
    waiter.interactionOperation = completed.promise;
    return await interact().finally(() => {
      completed.resolve();
      const current = this.#waiters.get(questionCallId);
      if (current?.interactionOperation === completed.promise) {
        current.interactionOperation = null;
      }
    });
  }

  private async expirePendingQuestion(
    questionCallId: string,
    settle: (result: ResultType<QuestionAnswers, QuestionServiceError>) => void,
  ): Promise<void> {
    const transitionError = await this.transitionAndFinishQuestion(questionCallId, "expired");
    if (transitionError) {
      settle(Result.err(transitionError));
      return;
    }
    settle(
      Result.err(
        new QuestionTimedOut({
          message: "Question timed out after 10 minutes without an answer",
        }),
      ),
    );
  }

  private async cancelPendingQuestion(
    questionCallId: string,
    settle: (result: ResultType<QuestionAnswers, QuestionServiceError>) => void,
  ): Promise<void> {
    const transitionError = await this.transitionAndFinishQuestion(questionCallId, "cancelled");
    if (transitionError) {
      settle(Result.err(transitionError));
      return;
    }
    settle(Result.err(new QuestionCancelled({ message: "Question cancelled" })));
  }

  private async interruptPendingQuestion(
    questionCallId: string,
    settle: (result: ResultType<QuestionAnswers, QuestionServiceError>) => void,
  ): Promise<void> {
    const transitionError = await this.transitionAndFinishQuestion(questionCallId, "interrupted");
    if (transitionError) {
      settle(Result.err(transitionError));
      return;
    }
    settle(
      Result.err(
        new QuestionInterrupted({
          message: "Question interrupted by shutdown",
        }),
      ),
    );
  }

  private async transitionAndFinishQuestion(
    questionCallId: string,
    state: QuestionEnd,
  ): Promise<QuestionStoreFailed | null> {
    const transitioned = this.endQuestion(questionCallId, state);
    if (transitioned.isErr()) return transitioned.error;
    await this.#cards.show(questionCallId);
    return null;
  }

  private async handleAnswer(
    answer: SurfaceQuestionAnswer<QuestionPlatform>,
    updateInteraction: SurfaceQuestionInteractionUpdater,
  ): Promise<
    ResultType<
      "accepted" | "not-found" | "stale" | "unauthorized",
      SurfaceQuestionAnswerHandlingFailed
    >
  > {
    this.storeRefusedEnds();
    const applied = this.input.store.applyAnswer({
      tokenSha256: sha256(answer.token),
      platform: answer.platform,
      channelId: answer.channelId,
      messageId: answer.messageRef.messageId,
      userId: answer.principal.userId,
      answer: answer.answer,
    });
    if (applied.isErr()) return Result.err(answerHandlingFailure(applied.error));
    const { value } = applied;
    const { messageId } = answer.messageRef;
    if (value.disposition === "stale") this.#cards.redraw(value.questionCallId, messageId);
    if (value.disposition !== "accepted") return Result.ok(value.disposition);

    const { call } = value;
    return await this.runQuestionInteraction(call.questionCallId, () =>
      this.finishAcceptedAnswer(call, messageId, updateInteraction),
    );
  }

  private async finishAcceptedAnswer(
    call: QuestionCall,
    pressedMessageId: string,
    updateInteraction: SurfaceQuestionInteractionUpdater,
  ): Promise<ResultType<SurfaceQuestionAnswerDisposition, SurfaceQuestionAnswerHandlingFailed>> {
    this.#waiters.get(call.questionCallId)?.onActivity?.();
    if (call.state === "answered") {
      this.clearQuestionTimeout(call.questionCallId);
      await this.#cards.showThroughPress(call, pressedMessageId, updateInteraction);
      this.#waiters.get(call.questionCallId)?.resolve(Result.ok(call.answers));
      return Result.ok("accepted");
    }
    this.resetQuestionTimeout(call.questionCallId);
    const issued = issuePrompt(call);
    const added = this.input.store.addTokens(call.questionCallId, issued.tokens);
    if (added.isErr()) return await this.cancelAcceptedAnswer(call, added.error);
    this.#cards.ask(call.questionCallId, issued.prompt);
    await this.#cards.showThroughPress(call, pressedMessageId, updateInteraction);
    return Result.ok("accepted");
  }

  private async cancelAcceptedAnswer(
    call: QuestionCall,
    failure: QuestionStoreFailed,
  ): Promise<ResultType<never, SurfaceQuestionAnswerHandlingFailed>> {
    this.endQuestion(call.questionCallId, "cancelled");
    await this.#cards.show(call.questionCallId);
    this.#waiters.get(call.questionCallId)?.resolve(Result.err(failure));
    return Result.err(answerHandlingFailure(failure));
  }

  private async handleDismiss(
    activity: SurfaceQuestionActivity<QuestionPlatform>,
  ): Promise<ResultType<SurfaceQuestionAnswerDisposition, SurfaceQuestionAnswerHandlingFailed>> {
    const validated = this.input.store.validateActivity({
      tokenSha256: sha256(activity.token),
      platform: activity.platform,
      channelId: activity.channelId,
      userId: activity.principal.userId,
    });
    if (validated.isErr()) return Result.err(answerHandlingFailure(validated.error));
    const { value } = validated;
    if (value.disposition !== "accepted") return Result.ok(value.disposition);
    const waiter = this.#waiters.get(value.questionCallId);
    if (!waiter) return Result.ok("stale");
    await this.queueTerminalOperation(value.questionCallId, waiter, () =>
      this.cancelPendingQuestion(value.questionCallId, waiter.resolve),
    );
    const settled = await waiter.completion;
    return settled.match<
      ResultType<SurfaceQuestionAnswerDisposition, SurfaceQuestionAnswerHandlingFailed>
    >({
      ok: () => Result.ok("stale"),
      err: (error) => {
        if (error._tag === "QuestionCancelled") return Result.ok("accepted");
        if (error._tag === "QuestionTimedOut" || error._tag === "QuestionInterrupted")
          return Result.ok("stale");
        return Result.err(answerHandlingFailure(error));
      },
    });
  }

  private async handleActivity(
    activity: SurfaceQuestionActivity<QuestionPlatform>,
  ): Promise<ResultType<SurfaceQuestionAnswerDisposition, SurfaceQuestionAnswerHandlingFailed>> {
    this.storeRefusedEnds();
    const validated = this.input.store.validateActivity({
      tokenSha256: sha256(activity.token),
      platform: activity.platform,
      channelId: activity.channelId,
      userId: activity.principal.userId,
    });
    if (validated.isErr()) return Result.err(answerHandlingFailure(validated.error));
    const { value } = validated;
    if (value.disposition === "stale")
      this.#cards.redraw(value.questionCallId, activity.messageRef.messageId);
    if (value.disposition === "accepted") {
      this.#waiters.get(value.questionCallId)?.onActivity?.();
      this.resetQuestionTimeout(value.questionCallId);
    }
    return Result.ok(value.disposition);
  }
}
