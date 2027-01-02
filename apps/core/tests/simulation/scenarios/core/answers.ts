import type { ChatMessage } from "../../models/chat";
import { namesIn } from "../../models/language-model";
import { isUnread } from "./losses";
import { isDropped } from "./reception";
import { expiredInput } from "./recovery-checks";
import { latestOutput, type Check, type CoreState, type Message, type Request } from "./state";

/** Core ends the answer of a cancelled request with this. */
const CANCELLED = /(?:^|\n\n)Cancelled\.$/u;

/** The relay ends an answer with this for each file that it could not get. */
const MISSING_FILE = /(?:^|\n\n?)Could not attach `([^`]+)`\.$/u;

/** The ID of a request for several messages. When its record is damaged, nothing names the channel. */
const NAMES_NOBODY = /^(?:queued:)*req:/u;
/** What Core says of a message that it could not take in. */
const INTAKE_FAILED = "I could not process your message.";

/** The text without what the relay says below it of files that are lost indeed. */
export function withoutLostFiles(state: CoreState, requestId: string, text: string): string {
  const [notice, file] = MISSING_FILE.exec(text) ?? [];
  if (notice === undefined || !state.hasLostFile(requestId, file!)) return text;
  return withoutLostFiles(state, requestId, text.slice(0, -notice.length));
}

/** Whether the finished answer of the request says that it could not get the file. */
export function isToldLost(state: CoreState, requestId: string, file: string): boolean {
  if (!state.hasLostFile(requestId, file)) return false;
  return state.chat.finishedFor(requestId).includes(`Could not attach \`${file}\`.`);
}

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
  if (isAnswered(state, name)) return false;
  return ![...state.requests.values()].some(
    ({ requestId, inputs }) => inputs.includes(name) && state.cancelled.has(requestId),
  );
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

/** The requests that have the message, also when more than one of its own came too late before that. */
function takersOf(requests: readonly Request[], name: string): readonly Request[] {
  const own = requests.filter(({ inputs }) => inputs.includes(name));
  return requests.filter(
    (request) => own.includes(request) || own.some((late) => hasTakenOver(request, late, name)),
  );
}

/** A request that Core gives up on without a run still has to say so in the chat. */
function untoldFailureOf(state: CoreState, request: Request) {
  const { id, requestId, inputs, outcome } = request;
  if (outcome!.code === "record-damaged" && NAMES_NOBODY.test(requestId)) return undefined;
  // Intake does not know the run of what it publishes.
  const told = state
    .outputsOf(requestId)
    .filter((output) => (output.id ?? id) === id && output.text.startsWith("Error: "));
  const shown = state.chat.finishedFor(requestId);
  if (expiredInput(state, request)) {
    const started = state.model.calls.some(({ deliveryId }) => deliveryId === id);
    const reason = started ? "interrupted" : "expired";
    if (!shown.includes(reason)) return `${inputs.join(" ")} ${reason} without telling the user`;
  }
  if (told.some(({ text }) => shown.includes(text))) return undefined;
  if (hasOwnNotice(state, request)) return undefined;
  return `${inputs.join(" ")} failed (${outcome!.code}), and nobody was told`;
}

/** The relay honors the user's cancel even if the runner no longer has the target. */
function isStoppedLate(state: CoreState, requestId: string): boolean {
  return state.cancelled.has(requestId) && CANCELLED.test(state.chat.finishedFor(requestId));
}

/** Core tells of a message in an answer of its own when its request has the ID of another one. */
function hasOwnNotice(state: CoreState, { id, inputs }: Request): boolean {
  const answers = [`req:${id}`, ...inputs.map((name) => `discord:${name.replace("/", ":")}`)];
  return answers.some(
    (requestId) =>
      state.chat.finishedFor(requestId).includes(INTAKE_FAILED) ||
      isStoppedLate(state, requestId) ||
      state.chat.harmed.has(requestId) ||
      isUnread(state, requestId),
  );
}

/** What a request that has ended still owes to its user. */
export function missingOf(state: CoreState, request: Request): string | undefined {
  const { id, requestId, inputs, outcome } = request;
  const subject = inputs.join(" ");
  if (outcome!.kind === "failed" && outcome!.code) return untoldFailureOf(state, request);
  if (outcome!.code) {
    const requests = [...state.requests.values()];
    const endsOf = (id: string): readonly (string | undefined)[] =>
      requests.filter((other) => other.requestId === id).map((other) => other.outcome?.kind);
    // The request that has taken what it asks for has failed, and tells of that itself.
    if (endsOf(requestId).includes("failed")) return undefined;
    // Whoever has the message last tells its user, also of a stored request that is damaged.
    const isTold = (taker: Request): boolean =>
      (taker.outcome?.code === "intake-failed" || taker.outcome?.code === "record-damaged") &&
      hasOwnNotice(state, taker);
    const isExcused = (taker: string): boolean =>
      isUnread(state, taker) ||
      state.damaged.has(taker) ||
      state.chat.harmed.has(taker) ||
      requests.some((other) => other.requestId === taker && state.mayFail(other)) ||
      state.cancelled.has(taker) ||
      endsOf(taker).some((end) => end === "cancelled" || end === "failed");
    const isOver = (name: string): boolean =>
      takersOf(requests, name).some((taker) => isTold(taker) || isExcused(taker.requestId));
    const isDeleted = (name: string): boolean =>
      state.chat.server.get(name.slice(name.indexOf("/") + 1))?.deleted === true;
    const unanswered = inputs.find(
      (name) =>
        !isAnswered(state, name) && !isOver(name) && !isDeleted(name) && !hasNotice(state, name),
    );
    if (unanswered === undefined || state.mayFail(request)) return undefined;
    return `${unanswered} has no complete answer`;
  }
  const output = latestOutput(state.outputsOf(requestId), id);
  if (!output) return `${subject} ended without a last text`;
  return isShown(output.text, state.chat.finishedFor(requestId), request)
    ? undefined
    : `${subject} has no complete answer`;
}

/** Whether the request has ended, and nothing explains it when the chat does not have its answer. */
export function owesAnswer(state: CoreState, request: Request): boolean {
  const { requestId, inputs, outcome } = request;
  if (inputs.length === 0 || !outcome || outcome.kind === "cancelled") return false;
  if (state.cancelled.has(requestId) || state.chat.harmed.has(requestId)) return false;
  if (isUnread(state, requestId) || state.damaged.has(requestId)) return false;
  return !inputs.every((name) => state.unanswered.has(name));
}

export function missingReplies(state: CoreState): readonly string[] {
  return [...state.requests.values()].flatMap((request) => {
    // Few answers are missing, so the reasons for that are looked at last.
    const missing = request.outcome && missingOf(state, request);
    return missing && owesAnswer(state, request) ? [missing] : [];
  });
}

/** Core reports a batch that it cannot start once to each user, at the newest message. */
function isReported(state: CoreState, message: Message): boolean {
  const { chat, messages } = state;
  if (chat.repliesTo(message.id).length > 0 || state.isUntold(message.id)) return true;
  return [...messages.values()]
    .filter(({ channel, user }) => channel === message.channel && user === message.user)
    .filter(({ writtenAt }) => writtenAt >= message.writtenAt)
    .some(({ id }) => state.isUntold(id) || chat.repliesTo(id).some(isUnansweredNotice));
}

/** Whether Core has asked the user to send the message again. */
function hasNotice(state: CoreState, name: string): boolean {
  return state.chat.repliesTo(name.slice(name.indexOf("/") + 1)).some(isUnansweredNotice);
}

function isUnansweredNotice({ text }: ChatMessage): boolean {
  return text.startsWith("I could not start on this message.");
}

/**
 * The record of a request names each message for the bot that it answers. Otherwise its user is told that none does, or
 * a user has cancelled or deleted it before.
 */
export function unrouted(state: CoreState): readonly string[] {
  const { messages, recorded, refused, consumed, cancelledEarly, deletedEarly } = state;
  return [...messages.values()]
    .filter(({ addressed }) => addressed)
    .filter(({ name }) => !refused.has(name) && !consumed.has(name))
    .filter(({ name }) => !deletedEarly.has(name))
    .filter(({ name }) => !cancelledEarly.has(`discord:${name.replace("/", ":")}`))
    .filter((message) => !recorded.has(message.name) && !isReported(state, message))
    .filter((message) => !isDropped(state, message))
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

/** The answers that stand in the chat twice. */
export function doubledAnswers({ chat }: CoreState): readonly string[] {
  const seen = new Set<string>();
  return chat.answers.flatMap(({ id, requestId, complete, text }) => {
    if (!requestId || !complete || text === "") return [];
    const answer = `${requestId} ${text}`;
    if (seen.has(answer)) return [`${id} has the whole answer of ${requestId} once more`];
    seen.add(answer);
    return [];
  });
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
        // A steer can end one that has nothing yet.
        if (!requestId || !complete || text === "") continue;
        if (checked.get(id) === text) continue;
        // A steer also ends one whose run goes on, and which the runner has not published yet.
        if (isRunning(state, requestId)) continue;
        checked.set(id, text);
        const outputs = state.outputsOf(requestId).map((output) => output.text);
        requireOnce(id, requestId, text);
        // A steer ends an answer with what was there until then, and begins the next one with the rest.
        const isCancelled = state.cancelled.has(requestId);
        const whole = withoutLostFiles(state, requestId, text);
        const said = isCancelled ? whole.replace(CANCELLED, "") : whole;
        if (isCancelled && isFromModel(state, said)) continue;
        if (said === "" || outputs.some((output) => output.includes(said))) continue;
        if (outputs.some((output) => isKeptWithEnd(state, whole, output))) continue;
        // After a crash the run begins again and can say something else than what is already there.
        if (chat.rest.writers.get(id)?.alive === false && isFromModel(state, said.trimEnd()))
          continue;
        // The end of a long one is in the next message.
        if (hasFailed(state, requestId) && isFromModel(state, said)) continue;
        simulation.violation({
          invariant: "answer-is-exact",
          operation: "chat",
          detail: `${id} says ${JSON.stringify(text)}, but the runner has published ${JSON.stringify(outputs)}`,
        });
      }
    },
  };
}
