import { createHash } from "node:crypto";

import {
  isCardKeyForgotten,
  type SurfaceOperationError,
} from "@stanley2058/lilac-surface-contracts/adapter";
import type {
  SurfaceQuestionInteractionUpdate,
  SurfaceQuestionInteractionUpdater,
  SurfaceQuestionPort,
  SurfaceQuestionPrompt,
  SurfaceQuestionSummary,
} from "@stanley2058/lilac-surface-contracts/question";
import type {
  QuestionActionToken,
  QuestionCall,
  QuestionPlatform,
  QuestionStoreFailed,
} from "@stanley2058/lilac-surface-contracts/question-domain";
import type { MsgRef } from "@stanley2058/lilac-surface-contracts/types";
import type { SurfaceQuestionResolver } from "@stanley2058/lilac-surface-contracts/runtime-descriptor";
import { Result, type Result as ResultType } from "better-result";

import type { SqliteQuestionStore, QuestionStoreError } from "./question-store";

const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;
/** A client that takes this long has sent its write more than once, or has given up an attempt. */
const SLOW_WRITE_MS = 10_000;
/** A surface can carry out a write that its client has given up, and so put an older state back. */
const RECHECK_AFTER_MS = 2 * 60_000;

export type IssuedPrompt = {
  readonly prompt: SurfaceQuestionPrompt;
  readonly tokens: readonly QuestionActionToken[];
};

export function issuePrompt(
  call: QuestionCall,
  recovered: ReadonlyMap<number, string> = new Map(),
): IssuedPrompt {
  const question = call.input.questions[call.currentIndex]!;
  const options = question.options.map((option, index) => {
    const token = recovered.get(index + 1) ?? crypto.randomUUID();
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
  const customToken = recovered.get(0) ?? crypto.randomUUID();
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

type Card = {
  restoring: boolean;
  prompt: SurfaceQuestionPrompt | null;
  /** Usually one. A surface that has forgotten the first message can have posted the card again. */
  readonly messageIds: Set<string>;
  lastWrite: Promise<void>;
  /** With the one that runs. */
  openWrites: number;
  failedWrites: number;
  /** Whether a write that nobody has heard of can still change the card. */
  isUnsure: boolean;
  recheckAt: number | null;
  timer: ReturnType<typeof setTimeout> | null;
};

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

type Failure = { readonly _tag: string; readonly message: string; readonly retryAfterMs?: number };

function isTemporary({ _tag }: SurfaceOperationError): boolean {
  return _tag === "SurfaceUnavailable" || _tag === "SurfaceRateLimited";
}

function questionSummary(call: QuestionCall): SurfaceQuestionSummary {
  return {
    answers: call.answers.map((answer) => {
      const question = call.input.questions.find((candidate) => candidate.id === answer.questionId);
      const selectedAnswer = answer.answer;
      if (selectedAnswer.kind !== "option") {
        return {
          header: question?.header ?? answer.questionId,
          answer: { kind: "custom" as const },
        };
      }
      const option = question?.options.find(
        (candidate) => candidate.id === selectedAnswer.optionId,
      );
      return {
        header: question?.header ?? answer.questionId,
        answer: {
          kind: "option" as const,
          label: option?.label ?? selectedAnswer.optionId,
        },
      };
    }),
  };
}

/**
 * Brings the card of each question to what the store says about the question, and tries until the surface takes it. A
 * card that is still wrong when Core stops is due in the store, and `resume` goes on with it.
 */
export class QuestionCards {
  readonly #cards = new Map<string, Card>();
  #resumeTimer: ReturnType<typeof setTimeout> | null = null;
  #isStopped = false;

  constructor(
    private readonly input: {
      readonly store: SqliteQuestionStore;
      readonly surfaces: SurfaceQuestionResolver;
      readonly logger: {
        warn(message: string, context: Readonly<Record<string, unknown>>): void;
      };
      /** The surface refuses for good to show an open question. */
      readonly onUnshowable: (questionCallId: string, cause: SurfaceOperationError) => void;
    },
  ) {}

  restore(questionCallId: string): void {
    const card = this.#cardOf(questionCallId);
    card.restoring = true;
    card.isUnsure = true;
  }

  /** What the card asks from now on. */
  ask(questionCallId: string, prompt: SurfaceQuestionPrompt): void {
    this.#cardOf(questionCallId).prompt = prompt;
  }

  /** For a card whose message the store has not taken yet. */
  posted(questionCallId: string, messageId: string): void {
    this.#cardOf(questionCallId).messageIds.add(messageId);
  }

  /** The surface shows no card of this question. */
  forget(call: Pick<QuestionCall, "questionCallId" | "state" | "currentIndex">): void {
    this.#cards.delete(call.questionCallId);
    this.#store("mark-shown", call.questionCallId, this.input.store.markCardShown(call));
  }

  resume(): void {
    const due = this.input.store.listDueCards();
    if (due.isErr()) {
      this.#warn("Could not read the question cards that are due", null, due.error);
      this.#resumeTimer = setTimeout(() => this.resume(), MAX_RETRY_MS);
      return;
    }
    for (const error of due.value.unreadable)
      this.#warn("Skipped the card of an unreadable question call", error.questionCallId, error);
    for (const { questionCallId } of due.value.calls) {
      this.#cardOf(questionCallId).isUnsure = true;
      void this.show(questionCallId);
    }
  }

  /** The due marks stay, for the next start. */
  stop(): void {
    this.#isStopped = true;
    if (this.#resumeTimer) clearTimeout(this.#resumeTimer);
    for (const { timer } of this.#cards.values()) if (timer) clearTimeout(timer);
    this.#cards.clear();
  }

  /** Someone has pressed a button that no longer counts, so their card is out of date. */
  redraw(questionCallId: string, messageId: string): void {
    this.#store("mark-due", questionCallId, this.input.store.markCardDue(questionCallId));
    void this.show(questionCallId, messageId);
  }

  /** Shows the outcome of a press through its interaction, which is the fastest way, but works for 3 s only. */
  async showThroughPress(
    call: QuestionCall,
    messageId: string,
    updateInteraction: SurfaceQuestionInteractionUpdater,
  ): Promise<void> {
    const card = this.#cardOf(call.questionCallId);
    card.messageIds.add(messageId);
    if (call.messageId) card.messageIds.add(call.messageId);
    const update = this.#updateOf(call, card);
    if (!update) return;
    const startedAt = Date.now();
    const updated = await updateInteraction(update);
    if (this.#isStopped) return;
    const isUpdated = updated.match({ ok: () => true, err: () => false });
    if (!isUpdated || this.#isSlow(startedAt)) card.isUnsure = true;
    const isOnlyWrite = card.openWrites === 0 && card.timer === null && !card.isUnsure;
    if (isOnlyWrite && card.messageIds.size === 1) {
      this.#settle(call, card);
      return;
    }
    void this.show(call.questionCallId);
  }

  /** Tries once, after the writes before it. If that fails, more attempts follow in the background. */
  show(questionCallId: string, messageId?: string): Promise<void> {
    if (this.#isStopped) return Promise.resolve();
    const card = this.#cardOf(questionCallId);
    if (messageId) card.messageIds.add(messageId);
    if (card.timer) clearTimeout(card.timer);
    card.timer = null;
    card.openWrites += 1;
    card.lastWrite = card.lastWrite.then(async () => {
      await this.#write(questionCallId, card);
      card.openWrites -= 1;
    });
    return card.lastWrite;
  }

  async #write(questionCallId: string, card: Card): Promise<void> {
    if (this.#isStopped) return;
    const read = this.input.store.getById(questionCallId);
    if (read.isErr()) {
      this.#tryAgain(questionCallId, card, read.error);
      return;
    }
    const call = read.value;
    if (!call) {
      this.#cards.delete(questionCallId);
      return;
    }
    const surface = this.input.surfaces.resolve(call.platform);
    if (!surface) return;
    const port = surface.question as SurfaceQuestionPort<QuestionPlatform>;
    if (call.messageId) card.messageIds.add(call.messageId);
    const startedAt = Date.now();
    if (call.state === "pending" && card.restoring) {
      const restored = await this.#restorePending(port, call, card, startedAt);
      if (restored.isErr()) {
        this.#recoveryFailure(call, card, restored.error);
        return;
      }
      if (restored.value) return;
    }
    const found = await this.#findCard(port, call, card);
    if (this.#isStopped) return;
    if (found.isErr()) {
      const { error } = found;
      if (error._tag === "QuestionStoreFailed") this.#tryAgain(questionCallId, card, error);
      else this.#afterFailure(call, card, error);
      return;
    }
    let failure = await this.#edit(port, call, card);
    if (failure?._tag === "SurfaceMessageNotFound" && call.state === "pending" && card.restoring) {
      const presented = await this.#presentPending(port, call, card);
      if (presented.isErr()) {
        this.#recoveryFailure(call, card, presented.error);
        return;
      }
      failure = await this.#edit(port, call, card);
    }
    if (this.#isStopped) return;
    if (failure) {
      this.#afterFailure(call, card, failure);
      return;
    }
    this.#completeWrite(call, card, startedAt);
  }

  #completeWrite(call: QuestionCall, card: Card, startedAt: number): void {
    card.restoring = false;
    card.failedWrites = 0;
    if (card.isUnsure || this.#isSlow(startedAt)) card.recheckAt = Date.now() + RECHECK_AFTER_MS;
    card.isUnsure = false;
    if (card.recheckAt !== null && card.recheckAt > Date.now()) {
      this.#schedule(call.questionCallId, card, card.recheckAt - Date.now());
      return;
    }
    card.recheckAt = null;
    this.#settle(call, card);
  }

  async #restorePending(
    port: SurfaceQuestionPort<QuestionPlatform>,
    call: QuestionCall,
    card: Card,
    startedAt: number,
  ): Promise<ResultType<boolean, SurfaceOperationError | QuestionStoreError>> {
    const stored = this.input.store.listTokens(call.questionCallId);
    if (stored.isErr()) return Result.err(stored.error);
    const byHash = new Map(stored.value.map((token) => [token.tokenSha256, token]));
    const recovered = new Map<number, string>();
    const found =
      (await port.findCard?.({
        sessionRef: { platform: call.platform, channelId: call.sessionId },
        postedAfter: call.createdAt,
        hasToken: (raw) => {
          const token = byHash.get(sha256(raw));
          if (!token) return false;
          if (token.questionIndex === call.currentIndex)
            recovered.set(token.kind === "custom" ? 0 : token.optionIndex!, raw);
          return true;
        },
      })) ?? Result.ok(null);
    if (found.isErr()) return Result.err(found.error);
    if (this.#isStopped) return Result.ok(true);
    const known =
      card.prompt?.ordinal === call.currentIndex + 1
        ? new Map([
            [0, card.prompt.customToken],
            ...card.prompt.options.map(({ index, token }): [number, string] => [index, token]),
          ])
        : new Map<number, string>();
    const issued = issuePrompt(call, new Map([...known, ...recovered]));
    const kept = this.input.store.restoreTokens(call, issued.tokens);
    if (kept.isErr()) return Result.err(kept.error);
    if (!kept.value) {
      void this.show(call.questionCallId);
      return Result.ok(true);
    }
    card.prompt = issued.prompt;
    if (found.value) {
      card.messageIds.add(found.value.messageId);
      const bound = this.input.store.bindMessage(call.questionCallId, found.value.messageId);
      if (bound.isErr()) return Result.err(bound.error);
      if (recovered.size === issued.tokens.length) {
        this.#completeWrite(call, card, startedAt);
        return Result.ok(true);
      }
    }
    if (card.messageIds.size > 0) return Result.ok(false);
    return (await this.#presentPending(port, call, card)).map(() => false);
  }

  async #presentPending(
    port: SurfaceQuestionPort<QuestionPlatform>,
    call: QuestionCall,
    card: Card,
  ): Promise<ResultType<void, SurfaceOperationError | QuestionStoreError>> {
    if (!card.prompt || this.#isStopped) return Result.ok(undefined);
    const latest = this.input.store.getById(call.questionCallId);
    if (latest.isErr()) return Result.err(latest.error);
    if (latest.value?.state !== "pending" || latest.value.currentIndex !== call.currentIndex) {
      void this.show(call.questionCallId);
      return Result.ok(undefined);
    }
    const presented = await port.present({
      sessionRef: { platform: call.platform, channelId: call.sessionId },
      requestId: call.requestId,
      questionCallId: call.questionCallId,
      userId: call.userId,
      mode: call.mode,
      prompt: card.prompt,
    });
    if (this.#isStopped) return Result.ok(undefined);
    if (presented.isErr()) return Result.err(presented.error);
    card.messageIds.add(presented.value.messageId);
    return this.input.store.bindMessage(call.questionCallId, presented.value.messageId);
  }

  /** A question can have ended before Core has heard which message is its card. */
  async #findCard(
    port: SurfaceQuestionPort<QuestionPlatform>,
    call: QuestionCall,
    card: Card,
  ): Promise<ResultType<void, SurfaceOperationError | QuestionStoreFailed>> {
    const { state, platform, sessionId, questionCallId } = call;
    if (card.messageIds.size > 0 || state === "pending" || state === "answered")
      return Result.ok(undefined);
    const sessionRef = { platform, channelId: sessionId };
    const isForgotten = isCardKeyForgotten(call.createdAt, Date.now());
    const unread: QuestionStoreFailed[] = [];
    const found: ResultType<MsgRef | null, SurfaceOperationError> = isForgotten
      ? ((await port.findCard?.({
          sessionRef,
          postedAfter: call.createdAt,
          hasToken: (token) =>
            this.input.store.hasToken(questionCallId, sha256(token)).match({
              ok: (isOwn) => isOwn,
              err: (error) => {
                unread.push(error);
                return false;
              },
            }),
        })) ?? Result.ok(null))
      : await port.presentEnd({
          sessionRef,
          questionCallId,
          state,
          presentedAt: call.createdAt,
        });
    return found.andThen((ref) => {
      if (ref) card.messageIds.add(ref.messageId);
      // One of the messages can be the card, so Core must not take it for lost.
      return !ref && unread[0] ? Result.err(unread[0]) : Result.ok(undefined);
    });
  }

  /** Returns the failure that keeps the card from being right, if there is one. */
  async #edit(
    port: SurfaceQuestionPort<QuestionPlatform>,
    call: QuestionCall,
    card: Card,
  ): Promise<SurfaceOperationError | null> {
    let temporary: SurfaceOperationError | null = null;
    let refusal: SurfaceOperationError | null = null;
    for (const messageId of card.messageIds) {
      const edited = await this.#editMessage(port, call, card, messageId);
      if (this.#isStopped) return null;
      const error = edited.match({ ok: () => null, err: (error) => error });
      if (!error) continue;
      if (isTemporary(error)) {
        temporary = error;
        continue;
      }
      refusal = error;
      card.messageIds.delete(messageId);
    }
    if (temporary) return temporary;
    return card.messageIds.size === 0 ? refusal : null;
  }

  async #editMessage(
    port: SurfaceQuestionPort<QuestionPlatform>,
    call: QuestionCall,
    card: Card,
    messageId: string,
  ): Promise<ResultType<void, SurfaceOperationError>> {
    const messageRef = { platform: call.platform, channelId: call.sessionId, messageId };
    if (call.state !== "pending" && call.state !== "answered")
      return await port.finish({ messageRef, state: call.state });
    const update = this.#updateOf(call, card);
    return update ? await port.update({ messageRef, update }) : Result.ok(undefined);
  }

  #updateOf(call: QuestionCall, { prompt }: Card): SurfaceQuestionInteractionUpdate | null {
    if (call.state === "answered") return { state: "answered", summary: questionSummary(call) };
    return prompt?.ordinal === call.currentIndex + 1 ? { state: "pending", prompt } : null;
  }

  #recoveryFailure(
    call: QuestionCall,
    card: Card,
    error: SurfaceOperationError | QuestionStoreError,
  ): void {
    if (error._tag === "QuestionStoreFailed" || error._tag === "QuestionStoreCorrupt") {
      this.#tryAgain(call.questionCallId, card, error);
      return;
    }
    this.#afterFailure(call, card, error);
  }

  #afterFailure(call: QuestionCall, card: Card, error: SurfaceOperationError): void {
    if (error._tag === "SurfaceUnavailable") card.isUnsure = true;
    if (isTemporary(error)) {
      this.#tryAgain(call.questionCallId, card, error);
      return;
    }
    this.#warn("The surface refuses to change a question card", call.questionCallId, error);
    this.#settle(call, card);
    if (call.state === "pending") this.input.onUnshowable(call.questionCallId, error);
  }

  #tryAgain(questionCallId: string, card: Card, error: Failure): void {
    if (card.failedWrites === 0)
      this.#warn("A question card waits for another attempt", questionCallId, error);
    const delay = Math.min(FIRST_RETRY_MS * 2 ** card.failedWrites, MAX_RETRY_MS);
    card.failedWrites += 1;
    this.#schedule(questionCallId, card, Math.max(delay, error.retryAfterMs ?? 0));
  }

  /** A write that waits already does the same. */
  #schedule(questionCallId: string, card: Card, delayMs: number): void {
    if (card.openWrites > 1) return;
    card.timer = setTimeout(() => {
      card.timer = null;
      void this.show(questionCallId);
    }, delayMs);
  }

  #settle(call: QuestionCall, card: Card): void {
    this.#store("mark-shown", call.questionCallId, this.input.store.markCardShown(call));
    if (call.state !== "pending" && card.openWrites <= 1) this.#cards.delete(call.questionCallId);
  }

  #isSlow(startedAt: number): boolean {
    const duration = Date.now() - startedAt;
    return duration < 0 || duration >= SLOW_WRITE_MS;
  }

  #cardOf(questionCallId: string): Card {
    const known = this.#cards.get(questionCallId);
    if (known) return known;
    const card: Card = {
      restoring: false,
      prompt: null,
      messageIds: new Set(),
      lastWrite: Promise.resolve(),
      openWrites: 0,
      failedWrites: 0,
      isUnsure: false,
      recheckAt: null,
      timer: null,
    };
    this.#cards.set(questionCallId, card);
    return card;
  }

  #store(operation: string, questionCallId: string, result: ResultType<void, Failure>): void {
    result.match({
      ok: () => undefined,
      err: (error) => this.#warn(`Question card ${operation} failed`, questionCallId, error),
    });
  }

  #warn(message: string, questionCallId: string | null, error: Failure): void {
    this.input.logger.warn(message, {
      ...(questionCallId === null ? {} : { questionCallId }),
      errorTag: error._tag,
      errorMessage: error.message,
    });
  }
}
