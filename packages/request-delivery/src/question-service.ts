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
  type QuestionAnswers,
  type QuestionCall,
  type QuestionHandle,
  type QuestionPlatform,
  type QuestionRequest,
  type QuestionServiceError,
} from "@stanley2058/lilac-surface-contracts/question-domain";
import { QuestionCards, issuePrompt, type IssuedPrompt } from "./question-cards";
import {
  SqliteQuestionStore,
  type PressedQuestion,
  type QuestionStoreError,
} from "./question-store";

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
/** After this, a write that the store has refused gets another attempt. */
const STORE_RETRY_MS = 5_000;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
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
      readonly ownsDeferredQuestion?: (
        call: QuestionCall,
      ) => ResultType<boolean, QuestionStoreFailed>;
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
    const pending = this.input.store.listPending();
    if (pending.isErr()) return Result.err(pending.error);
    const preserved: QuestionCall[] = [];
    for (const call of pending.value.calls) {
      const owned = this.isRecoverable(call);
      if (owned.isErr()) return Result.err(owned.error);
      if (owned.value) preserved.push(call);
    }
    const interrupted = this.input.store.interruptPending(
      preserved.map((call) => call.questionCallId),
    );
    if (interrupted.isErr()) return interrupted;
    for (const call of preserved) {
      const due = this.input.store.markCardDue(call.questionCallId);
      if (due.isErr()) return due;
      this.waitForAnswer(call.questionCallId, call.requestId, "deferred");
      this.#cards.restore(call.questionCallId);
    }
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

    return Result.ok(undefined);
  }

  private isRecoverable(call: QuestionCall): ResultType<boolean, QuestionStoreFailed> {
    if (call.state !== "pending" || call.platform !== "discord" || call.mode !== "deferred")
      return Result.ok(false);
    return this.input.ownsDeferredQuestion?.(call) ?? Result.ok(false);
  }

  private detachRecoverable(
    questionCallId: string,
    waiter: PendingQuestion,
    keepWaiting = false,
  ): boolean {
    const read = this.input.store.getById(questionCallId);
    if (read.isErr()) {
      waiter.resolve(Result.err(read.error));
      return true;
    }
    if (!read.value) return false;
    const owned = this.isRecoverable(read.value);
    if (owned.isErr()) {
      waiter.resolve(Result.err(owned.error));
      return true;
    }
    if (!owned.value) return false;
    waiter.resolve(Result.err(new QuestionInterrupted({ message: "Question suspended" })));
    if (keepWaiting) this.waitForAnswer(questionCallId, waiter.requestId, "deferred");
    return true;
  }

  /** The cards that the surface may not show as stored. */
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
      const operation = this.queueTerminalOperation(questionCallId, waiter, async () => {
        if (this.detachRecoverable(questionCallId, waiter)) return;
        await this.interruptPendingQuestion(questionCallId, waiter.resolve);
      });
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
    const deferred = this.input.store.listDeferred(requestId);
    if (deferred.isErr()) {
      this.#deferredFailures.set(requestId, deferred.error);
      return;
    }
    for (const call of deferred.value) {
      if (call.state !== "pending") continue;
      await this.transitionAndFinishQuestion(call.questionCallId, "cancelled");
    }
    this.#deferredFailures.delete(requestId);
  }

  async cancelDeferredDelivery(
    requestId: string,
    requestDeliveryId: string,
  ): Promise<ResultType<void, QuestionStoreError>> {
    const deferred = this.input.store.listDeferred(requestId, requestDeliveryId);
    if (deferred.isErr()) return Result.err(deferred.error);
    for (const call of deferred.value) {
      if (call.state !== "pending") continue;
      const cancelled = await this.cancelDeferredCall(call.questionCallId);
      if (cancelled.isErr()) return cancelled;
    }
    return Result.ok(undefined);
  }

  private async cancelDeferredCall(
    questionCallId: string,
  ): Promise<ResultType<void, QuestionStoreError>> {
    let waiter = this.#waiters.get(questionCallId);
    while (waiter) {
      const current = waiter;
      await this.queueTerminalOperation(questionCallId, current, async () => {
        const ended = this.endQuestion(questionCallId, "cancelled");
        await ended.match({
          ok: () => this.#cards.show(questionCallId),
          err: () => Promise.resolve(),
        });
        // The caller retries the stored end; another delivery with this request ID must not inherit its failure.
        current.resolve(Result.err(new QuestionCancelled({ message: "Question cancelled" })));
      });
      waiter = this.#waiters.get(questionCallId);
    }
    const read = this.input.store.getById(questionCallId);
    if (read.isErr()) return Result.err(read.error);
    if (read.value?.state !== "pending") return Result.ok(undefined);
    const failure = await this.transitionAndFinishQuestion(questionCallId, "cancelled");
    return failure ? Result.err(failure) : Result.ok(undefined);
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
      const pending = this.#waiters.get(call.questionCallId);
      if (!call.messageId && !pending)
        return Result.err(
          new QuestionInterrupted({ message: "The previous question was not presented" }),
        );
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
    const posted = presented.match({
      ok: ({ messageId }) => Result.ok(messageId),
      err: (error) => this.endUnpresentedQuestion(initialCall, error),
    });
    if (posted.isErr()) return Result.err(posted.error);
    const waiter = this.waitForAnswer(
      questionCallId,
      input.requestId,
      input.mode ?? "deferred",
      input.signal,
      input.onActivity,
    );
    await this.bindCard(questionCallId, posted.value, waiter);
    const { mode, completion } = waiter;
    return Result.ok({ mode, questionCallId, completion });
  }

  /**
   * The user can answer the card from now on, so a store that refuses its message does not end the question. An answer
   * brings the message along.
   */
  private async bindCard(
    questionCallId: string,
    messageId: string,
    waiter: PendingQuestion,
  ): Promise<void> {
    while (this.#waiters.get(questionCallId) === waiter) {
      const bound = this.input.store
        .bindMessage(questionCallId, messageId)
        .andThen(() => this.input.store.getById(questionCallId));
      const refusal = bound.match({
        ok: (call) => this.settleEarlyEnd(call, waiter),
        err: (error) => error,
      });
      if (!refusal) return;
      if (refusal._tag === "QuestionStoreCorrupt") return waiter.resolve(Result.err(refusal));
      this.input.logger.warn("The card of a question waits for another attempt to store it", {
        questionCallId,
        errorTag: refusal._tag,
        errorMessage: refusal.message,
      });
      this.#cards.posted(questionCallId, messageId);
      const retry = Promise.withResolvers<void>();
      const timer = setTimeout(retry.resolve, STORE_RETRY_MS);
      await Promise.race([retry.promise, waiter.completion]);
      clearTimeout(timer);
    }
  }

  /** Someone can press a card before Core has heard that the surface shows it. */
  private settleEarlyEnd(call: QuestionCall | null, waiter: PendingQuestion): null {
    if (!call || call.state === "pending") return null;
    waiter.resolve(
      call.state === "answered"
        ? Result.ok(call.answers)
        : Result.err(new QuestionCancelled({ message: "Question cancelled" })),
    );
    return null;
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
    }, STORE_RETRY_MS);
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
  ): ResultType<string, QuestionServiceError> {
    const stored = this.input.store.getById(questionCallId).unwrapOr(null);
    // Someone has pressed it.
    if (stored?.messageId) return Result.ok(stored.messageId);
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
  ): PendingQuestion {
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
      const operation = this.queueTerminalOperation(questionCallId, waiter, async () => {
        if (this.detachRecoverable(questionCallId, waiter, true)) return;
        await this.cancelPendingQuestion(questionCallId, settle);
      });
      void operation;
    };
    const pending: PendingQuestion = {
      requestId,
      mode,
      completion: completion.promise,
      resolve: settle,
      ...(onActivity ? { onActivity } : {}),
      timeout: null,
      interactionOperation: null,
      terminalOperation: null,
    };
    this.#waiters.set(questionCallId, pending);
    this.resetQuestionTimeout(questionCallId);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    return pending;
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

  /** What a press means now. A question whose end the store has refused is over all the same. */
  private pressedQuestion(
    press: SurfaceQuestionActivity<QuestionPlatform>,
  ): ResultType<PressedQuestion, SurfaceQuestionAnswerHandlingFailed> {
    this.storeRefusedEnds();
    const pressed = this.input.store.validateActivity({
      tokenSha256: sha256(press.token),
      platform: press.platform,
      channelId: press.channelId,
      userId: press.principal.userId,
    });
    return pressed.mapError(answerHandlingFailure).map((value): PressedQuestion => {
      if (value.disposition !== "accepted") return value;
      const { questionCallId } = value.call;
      return this.#refusedEnds.has(questionCallId)
        ? { disposition: "stale", questionCallId }
        : value;
    });
  }

  private noteActivity(questionCallId: string): void {
    this.#waiters.get(questionCallId)?.onActivity?.();
    this.resetQuestionTimeout(questionCallId);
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
    const { messageId } = answer.messageRef;
    const pressed = this.pressedQuestion(answer);
    if (pressed.isErr()) return Result.err(pressed.error);
    if (pressed.value.disposition !== "accepted")
      return Result.ok(this.refusePress(pressed.value, messageId));

    const { questionCallId, input, currentIndex } = pressed.value.call;
    const isLast = currentIndex + 1 >= input.questions.length;
    const next = isLast
      ? null
      : issuePrompt({ ...pressed.value.call, currentIndex: currentIndex + 1 });
    const applied = this.input.store.applyAnswer({
      tokenSha256: sha256(answer.token),
      platform: answer.platform,
      channelId: answer.channelId,
      messageId,
      userId: answer.principal.userId,
      answer: answer.answer,
      nextTokens: next?.tokens ?? [],
    });
    if (applied.isErr()) {
      // The surface tells the user, who can answer again.
      this.noteActivity(questionCallId);
      return Result.err(answerHandlingFailure(applied.error));
    }
    if (applied.value.disposition !== "accepted")
      return Result.ok(this.refusePress(applied.value, messageId));

    const { call } = applied.value;
    return await this.runQuestionInteraction(questionCallId, () =>
      this.finishAcceptedAnswer(call, next, messageId, updateInteraction),
    );
  }

  private refusePress(
    pressed: Exclude<PressedQuestion, { readonly disposition: "accepted" }>,
    messageId: string,
  ): "not-found" | "stale" | "unauthorized" {
    if (pressed.disposition === "stale") this.#cards.redraw(pressed.questionCallId, messageId);
    return pressed.disposition;
  }

  private async finishAcceptedAnswer(
    call: QuestionCall,
    next: IssuedPrompt | null,
    pressedMessageId: string,
    updateInteraction: SurfaceQuestionInteractionUpdater,
  ): Promise<ResultType<SurfaceQuestionAnswerDisposition, SurfaceQuestionAnswerHandlingFailed>> {
    this.noteActivity(call.questionCallId);
    if (next) {
      this.#cards.ask(call.questionCallId, next.prompt);
      await this.#cards.showThroughPress(call, pressedMessageId, updateInteraction);
      return Result.ok("accepted");
    }
    this.clearQuestionTimeout(call.questionCallId);
    await this.#cards.showThroughPress(call, pressedMessageId, updateInteraction);
    this.#waiters.get(call.questionCallId)?.resolve(Result.ok(call.answers));
    return Result.ok("accepted");
  }

  private async handleDismiss(
    activity: SurfaceQuestionActivity<QuestionPlatform>,
  ): Promise<ResultType<SurfaceQuestionAnswerDisposition, SurfaceQuestionAnswerHandlingFailed>> {
    const pressed = this.pressedQuestion(activity);
    if (pressed.isErr()) return Result.err(pressed.error);
    if (pressed.value.disposition !== "accepted") return Result.ok(pressed.value.disposition);
    const { questionCallId } = pressed.value.call;
    const waiter = this.#waiters.get(questionCallId);
    if (!waiter) return Result.ok("stale");
    await this.queueTerminalOperation(questionCallId, waiter, () =>
      this.cancelPendingQuestion(questionCallId, waiter.resolve),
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
    const pressed = this.pressedQuestion(activity);
    if (pressed.isErr()) return Result.err(pressed.error);
    if (pressed.value.disposition !== "accepted")
      return Result.ok(this.refusePress(pressed.value, activity.messageRef.messageId));
    this.noteActivity(pressed.value.call.questionCallId);
    return Result.ok("accepted");
  }
}
