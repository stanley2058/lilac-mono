import { createStore } from "zustand/vanilla";
import type { NativeThreadStore } from "@stanley2058/lilac-client";
import {
  isPendingSecretRequest,
  type NativeQuestion,
  type PendingSecretRequest,
  type TurnSlot,
} from "@stanley2058/lilac-client-protocol";

export type QuestionPrompt = Extract<NativeQuestion["view"], { state: "pending" }>["prompt"];
export type QuestionReplyTarget = { messageId: string; token: string };

/** One composer reply answers every prompt. Settled calls keep theirs. */
export function questionPrompts(question: NativeQuestion): QuestionPrompt[] {
  if (question.prompts?.length) return question.prompts;
  return question.view.state === "pending" ? [question.view.prompt] : [];
}

export function questionTitle(prompts: readonly QuestionPrompt[]): string | undefined {
  return prompts.length > 1 ? `${prompts.length} questions` : prompts[0]?.header;
}

export function questionReplyTarget(question: NativeQuestion): QuestionReplyTarget | undefined {
  if (question.view.state !== "pending") return undefined;
  const first = questionPrompts(question)[0];
  return first ? { messageId: question.questionCallId, token: first.customToken } : undefined;
}

/** Every question draft key of a conversation starts with this. */
export function questionDraftPrefix(threadId: string) {
  return `${threadId}:question:`;
}
/** The conversation of a draft, which is either its own or that of one of its questions. */
export function draftThreadId(draftId: string): string {
  return draftId.split(":question:", 1)[0]!;
}
export function questionDraftKey(threadId: string, messageId: string, ordinal: number) {
  return `${questionDraftPrefix(threadId)}${messageId}:${ordinal}`;
}

/** Typed text wins over the chosen option. */
export type PromptAnswer = { option?: number; text: string; attachments: number };

export function promptAnswered(answer: PromptAnswer): boolean {
  return !!answer.text.trim() || answer.option !== undefined || answer.attachments > 0;
}

export function replyText(
  prompts: readonly QuestionPrompt[],
  answers: ReadonlyMap<number, PromptAnswer>,
): string {
  return prompts
    .map((prompt) => {
      const answer = answers.get(prompt.ordinal);
      const typed = answer?.text.trim() ?? "";
      const value =
        typed || prompt.options.find((option) => option.index === answer?.option)?.label || "";
      if (prompts.length === 1) return value;
      return value.includes("\n") ? `${prompt.header}:\n${value}` : `${prompt.header}: ${value}`;
    })
    .join("\n\n");
}

export function answerLabel(last: boolean, promptCount: number): string {
  if (!last) return "Continue";
  return promptCount > 1 ? "Submit answers" : "Submit answer";
}

export function answerPlaceholder(chosen: boolean): string {
  return chosen ? "Type a different answer…" : "Or type your own answer…";
}

export function nextPromptStep(answered: readonly boolean[], current: number): number | "submit" {
  for (let offset = 1; offset <= answered.length; offset++) {
    const step = (current + offset) % answered.length;
    if (!answered[step]) return step;
  }
  return "submit";
}

/** Oldest first. */
export function answerableQuestions(
  questions: readonly NativeQuestion[] | undefined,
  viewerId: string | undefined,
) {
  return (questions ?? []).filter(
    (question) => question.view.state === "pending" && question.respondentId === viewerId,
  );
}

type ReplyChoice = { messageId: string; replying: boolean };
/** Options are keyed by prompt ordinal. */
export type ReplyProgress = { step: number; options: Readonly<Record<number, number>> };
type ReplyState = {
  choices: ReadonlyMap<string, ReplyChoice>;
  progress: ReadonlyMap<string, ReplyProgress>;
  choose: (threadId: string, choice: ReplyChoice) => void;
  update: (key: string, change: ProgressChange) => void;
};

export function replyProgressKey(threadId: string, messageId: string) {
  return `${threadId}:${messageId}`;
}
export const emptyProgress: ReplyProgress = { step: 0, options: {} };
/** Returning undefined forgets the call. */
export type ProgressChange = (current: ReplyProgress) => ReplyProgress | undefined;

/** Outlives Chat so navigating away keeps choices and progress. */
export const questionReplyStore = createStore<ReplyState>((set) => ({
  choices: new Map(),
  progress: new Map(),
  update(key, change) {
    set((state) => {
      const next = change(state.progress.get(key) ?? emptyProgress);
      const progress = new Map(state.progress);
      if (next) progress.set(key, next);
      else progress.delete(key);
      return { progress };
    });
  },
  choose(threadId, choice) {
    set((state) => {
      const current = state.choices.get(threadId);
      if (current?.messageId === choice.messageId && current.replying === choice.replying)
        return state;
      return { choices: new Map(state.choices).set(threadId, choice) };
    });
  },
}));

export function activeReplyQuestion(
  pending: readonly NativeQuestion[],
  choice: ReplyChoice | undefined,
): NativeQuestion | undefined {
  if (!choice?.replying) return undefined;
  return pending.find((item) => item.questionCallId === choice.messageId);
}

/** A new request never takes over a message being written. */
export function autoReplyTarget(
  pending: readonly string[],
  choice: ReplyChoice | undefined,
  regularDraftEmpty: boolean,
): string | undefined {
  if (!regularDraftEmpty) return undefined;
  if (choice && pending.includes(choice.messageId)) return undefined;
  return pending[0];
}

/** The chosen secret the viewer can still provide, or else the oldest. */
export function pendingSecretRequest(
  slotIds: readonly string[],
  get: (slotId: string) => TurnSlot | undefined,
  viewerId: string | undefined,
  chosenId?: string,
): PendingSecretRequest | undefined {
  let oldest: PendingSecretRequest | undefined;
  for (const id of slotIds) {
    const slot = get(id);
    if (slot?.kind !== "ready") continue;
    // Only an unfinished turn waits for a secret, so long histories are not searched.
    if (slot.state !== "pending" && slot.state !== "running") continue;
    for (const message of slot.messages)
      for (const part of message.parts) {
        if (part.type !== "data-secret-request" || part.data.respondentId !== viewerId) continue;
        if (!isPendingSecretRequest(part.data)) continue;
        if (part.data.secretRequestId === chosenId) return part.data;
        oldest ??= part.data;
      }
  }
  return oldest;
}

type ReplyDraft<Attachment> = { text: string; skillIds: string[]; attachments: Attachment[] };

export function mergeClosedReply<Attachment, Draft extends ReplyDraft<Attachment>>(
  regular: Draft,
  leftover: ReplyDraft<Attachment>,
): Draft {
  return {
    ...regular,
    text: [regular.text, leftover.text].filter((text) => text.trim()).join("\n\n"),
    // The composer keeps at most 32 skill references per draft.
    skillIds: [...new Set([...regular.skillIds, ...leftover.skillIds])].slice(0, 32),
    attachments: [...regular.attachments, ...leftover.attachments],
  };
}

export function watchQuestionSlots(
  store: NativeThreadStore,
  refresh: (slotIds: readonly string[]) => void,
) {
  const seen = new Map(store.slotIds.map((id) => [id, questionSignature(store.get(id))]));
  let checkpoint = store.checkpoint;
  return store.subscribe(({ slotIds, patch }) => {
    // A replay can change a question in unloaded history. Paging that same history cannot.
    const replayed = checkpoint !== store.checkpoint || patch?.replace === true;
    checkpoint = store.checkpoint;
    let changed = false;
    for (const id of slotIds) {
      const slot = store.get(id);
      if (slot && slot.kind !== "ready") {
        if (replayed) changed = true;
        continue;
      }
      const signature = questionSignature(slot);
      if ((seen.get(id) ?? "") === signature) continue;
      if (signature) seen.set(id, signature);
      else seen.delete(id);
      changed = true;
    }
    if (changed) refresh(slotIds);
  });
}

function questionSignature(slot: TurnSlot | undefined): string {
  if (slot?.kind !== "ready") return "";
  let signature = "";
  for (const message of slot.messages)
    for (const part of message.parts) {
      if (part.type !== "data-question") continue;
      const view = part.data.view;
      signature += `${part.data.questionCallId}:${view.state}:${view.state === "pending" ? view.prompt.customToken : ""};`;
    }
  return signature;
}
