import { namesIn } from "../../models/language-model";
import {
  CUT,
  KNOWN_FAULTS,
  endsEmpty,
  endsWithEarlierText,
  hasLateText,
  isCancelledEarly,
  isDatedTooEarly,
  isInUnmadeRequest,
  isOutdated,
  isTakenButCutOff,
  isUnannounced,
  isUnread,
  losesItsLastEdit,
  losesItsStart,
  ranAgain,
  waitsForOrphans,
} from "./known-faults";
import { hasRetriedText } from "./model-faults";
import { isDropped } from "./reception";
import type { Check, CoreState, Request } from "./state";

/** Core ends the answer of a cancelled request with this. */
const CANCELLED = /(?:^|\n\n)Cancelled\.$/u;

/** Whether the message has its answer, or a model has decided that it needs none. */
export function isAnswered(state: CoreState, name: string): boolean {
  if (state.unanswered.has(name)) return true;
  const [channel] = name.split("/");
  return state.chat.answers.some(
    (answer) =>
      answer.complete &&
      answer.channel === channel &&
      answer.text.includes(name) &&
      namesIn(answer.text).includes(name),
  );
}

/** Whether a message still has to get its answer. A user who regrets another one can press the button of its answer. */
export function isOwed(state: CoreState, name: string): boolean {
  if (isAnswered(state, name) || state.failedAgain.has(name)) return false;
  return ![...state.requests.values()].some(
    ({ requestId, inputs }) =>
      inputs.includes(name) &&
      (state.cancelled.has(requestId) || isDatedTooEarly(state, requestId)),
  );
}

/** What the finished answers of a request say together. A steer ends one answer and begins the next. */
function shownFor(state: CoreState, requestId: string): string {
  return state.chat.answers
    .filter((message) => message.requestId === requestId && message.complete)
    .map(({ text }) => text)
    .join("");
}

/**
 * PROJECT.md accepts that a crash loses an answer that Core has begun to write to the chat. A shutdown that Core
 * finishes in time loses none.
 */
export function isLostWithCore(state: CoreState, { writer }: Request): boolean {
  return writer !== undefined && !writer.alive && !state.drained.has(writer);
}

/** The same for an answer that a later life of Core has begun to post for the runner of an earlier one. */
function isPostedByLost(
  { chat, posters, relayed, drained }: CoreState,
  requestId: string,
): boolean {
  const relay = relayed.get(requestId);
  if (relay && !relay.alive && !drained.has(relay)) return true;
  return chat.answers.some((answer) => {
    const poster = posters.get(answer.id);
    // A life that ends before it hears that Discord has the message leaves only the Cancel button to tell whose it is.
    const owner = answer.requestId ?? answer.cancels;
    if (owner !== requestId || answer.complete || !poster) return false;
    return !poster.alive && !drained.has(poster);
  });
}

/** What {@link isShown} has found last, because a long answer takes long to look for, and is asked for after every event. */
const looked = new WeakMap<Request, { text: string; shown: string; isShown: boolean }>();

function isShown(text: string, shown: string, request: Request): boolean {
  const last = looked.get(request);
  if (last?.text === text && last.shown === shown) return last.isShown;
  const isShown = text.split("\n\n").every((paragraph) => shown.includes(paragraph));
  looked.set(request, { text, shown, isShown });
  return isShown;
}

/**
 * Whether the prompt has a message whose own request came too late, among what the channel says. The router then makes
 * no other request of the message, so it shares the fate of this one.
 */
function hasTakenOver({ queue, names, recordedAt }: Request, late: Request, name: string): boolean {
  if (late.outcome?.code !== "target-ended" || queue !== "prompt" || !names.has(name)) return false;
  return recordedAt >= late.recordedAt && recordedAt <= late.endedAt!;
}

/** Whether a steer has moved the answer, and left a part of it in a message that Core does not finish. */
function isUnfinished(state: CoreState, requestId: string): boolean {
  return (
    endsEmpty(state, requestId) ||
    losesItsStart(state, requestId) ||
    losesItsLastEdit(state, requestId)
  );
}

/** What a request that has ended still owes to its user. */
function missingOf(state: CoreState, request: Request): string | undefined {
  const { id, requestId, inputs, outcome } = request;
  const subject = inputs.join(" ");
  if (outcome!.code) {
    const requests = [...state.requests.values()];
    const endsOf = (id: string): readonly (string | undefined)[] =>
      requests.filter((other) => other.requestId === id).map((other) => other.outcome?.kind);
    // Another request has taken what it asks for, and can fail with it.
    if (endsOf(requestId).includes("failed")) return undefined;
    const isOver = (name: string): boolean =>
      requests
        .filter((other) => other.inputs.includes(name) || hasTakenOver(other, request, name))
        .some(
          ({ requestId: taker }) =>
            isUnread(state, taker) ||
            isUnfinished(state, taker) ||
            requests.some((other) => other.requestId === taker && state.mayFail(other)) ||
            state.cancelled.has(taker) ||
            endsOf(taker).some((end) => end === "cancelled" || end === "failed"),
        );
    const isDeleted = (name: string): boolean =>
      state.chat.server.get(name.slice(name.indexOf("/") + 1))?.deleted === true;
    const unanswered = inputs.find(
      (name) =>
        !isAnswered(state, name) &&
        !isOver(name) &&
        !isDeleted(name) &&
        !isTakenButCutOff(state, name),
    );
    if (unanswered === undefined || state.mayFail(request)) return undefined;
    return `${unanswered} has no complete answer`;
  }
  const output = state.outputsOf(requestId).findLast((candidate) => candidate.id === id);
  if (!output) return `${subject} ended without a last text`;
  return isShown(output.text, shownFor(state, requestId), request)
    ? undefined
    : `${subject} has no complete answer`;
}

/** Whether the request has ended, and nothing explains it when the chat does not have its answer. */
export function owesAnswer(state: CoreState, request: Request): boolean {
  const { requestId, inputs, outcome } = request;
  if (inputs.length === 0 || !outcome || outcome.kind === "cancelled") return false;
  if (state.cancelled.has(requestId) || state.chat.harmed.has(requestId)) return false;
  if (isUnread(state, requestId) || isOutdated(state, requestId)) return false;
  if (isCancelledEarly(state, requestId) || isUnannounced(state, request)) return false;
  if (isUnfinished(state, requestId)) return false;
  if (isLostWithCore(state, request) || ranAgain(state, request)) return false;
  if (isInUnmadeRequest(state, request)) return false;
  if (isPostedByLost(state, requestId) || isDatedTooEarly(state, requestId)) return false;
  if (state.damaged.has(requestId) || endsWithEarlierText(state, requestId)) return false;
  if (inputs.every((name) => state.unanswered.has(name))) return false;
  if (waitsForOrphans(state, requestId)) return false;
  return !inputs.some((name) => state.failedAgain.has(name));
}

export function missingReplies(state: CoreState): readonly string[] {
  return [...state.requests.values()].flatMap((request) => {
    // Few answers are missing, so the reasons for that are looked at last.
    const missing = request.outcome && missingOf(state, request);
    return missing && owesAnswer(state, request) ? [missing] : [];
  });
}

/** A message for the bot is in a request, or its user is told that it is not. */
export function unrouted(state: CoreState): readonly string[] {
  const { messages, routed, refused, consumed, chat } = state;
  return [...messages.values()]
    .filter(({ addressed }) => addressed)
    .filter(({ name }) => !refused.has(name) && !consumed.has(name))
    .filter(({ name, id }) => !routed.has(name) && chat.repliesTo(id).length === 0)
    .filter((message) => !isDropped(state, message) && !state.isUntold(message.id))
    .map(({ name }) => `${name} is in no request`);
}

function isFromModel({ model }: CoreState, text: string): boolean {
  return text
    .split("\n\n")
    .every((part) => model.calls.some(({ answer, aside }) => (answer ?? aside)?.includes(part)));
}

/** A run that fails leaves in the chat what its model had said, and says below it how it ended. */
function isKeptWithEnd(state: CoreState, text: string, end: string): boolean {
  return text.endsWith(`\n\n${end}`) && isFromModel(state, text.slice(0, -end.length - 2));
}

function isRunning({ requests }: CoreState, requestId: string): boolean {
  return [...requests.values()].some((other) => other.requestId === requestId && !other.outcome);
}

function hasFailed({ requests }: CoreState, requestId: string): boolean {
  return [...requests.values()].some(
    (other) => other.requestId === requestId && other.outcome?.kind === "failed",
  );
}

/** A finished answer says what the runner has published last, once. */
export function answerChecks(state: CoreState): Check {
  const { simulation, chat } = state;
  const checked = new Map<string, string>();

  const requireOnce = (id: string, requestId: string, text: string): void => {
    const other = chat.answers.find(
      (answer) =>
        answer.id !== id &&
        answer.requestId === requestId &&
        answer.complete &&
        answer.text === text,
    );
    if (!other) return;
    simulation.violation({
      invariant: "answer-comes-once",
      operation: "chat",
      detail: `${other.id} and ${id} both have the whole answer of ${requestId}`,
    });
  };

  return {
    check() {
      for (const { id, requestId, complete, text } of chat.answers) {
        if (state.core && !state.posters.has(id)) state.posters.set(id, state.core);
        // A steer can end one that has nothing yet.
        if (!requestId || !complete || text === "") continue;
        if (checked.get(id) === text) continue;
        // A steer also ends one whose run goes on, and which the runner has not published yet.
        if (isRunning(state, requestId)) continue;
        checked.set(id, text);
        const outputs = state.outputsOf(requestId).map((output) => output.text);
        if (!KNOWN_FAULTS.has("late-event-doubles-answer")) requireOnce(id, requestId, text);
        // A steer ends an answer with what was there until then, and begins the next one with the rest.
        const shown = text.replace(CUT, "");
        const isCancelled = state.cancelled.has(requestId);
        const said = isCancelled ? shown.replace(CANCELLED, "") : shown;
        if (isCancelled && isFromModel(state, said)) continue;
        if (said === "" || outputs.some((output) => output.includes(said))) continue;
        if (outputs.some((output) => isKeptWithEnd(state, shown, output))) continue;
        // After a crash the run begins again and can say something else than what is already there.
        if (chat.rest.writers.get(id)?.alive === false && isFromModel(state, said.trimEnd()))
          continue;
        // The end of a long one is in the next message.
        if (hasFailed(state, requestId) && isFromModel(state, said)) continue;
        if (hasLateText(state, requestId) || hasRetriedText(state, requestId, said)) continue;
        simulation.violation({
          invariant: "answer-is-exact",
          operation: "chat",
          detail: `${id} says ${JSON.stringify(text)}, but the runner has published ${JSON.stringify(outputs)}`,
        });
      }
    },
  };
}
