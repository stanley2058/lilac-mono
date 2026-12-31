import type { Generation } from "../../engine/simulation";
import { eventsIn, JOB_DB } from "../../models/jobs";
import { namesIn, type ModelCall } from "../../models/language-model";
import type { StoredInput } from "../../models/native-history";
import { compareStreamIds, parseStreamId } from "../../models/redis-streams";
import { KNOWN_FAULTS as CORE_FAULTS } from "../core/known-faults";
import type { NativeState, Request } from "./state";

/**
 * Faults of the runner and of the native surface together that are not fixed. They end so many cases that they would
 * hide others, so a case excuses them. Remove one here with its fix.
 */
export const KNOWN_FAULTS: ReadonlySet<string> = new Set([
  // Redis loses the writes of about its last second when it is killed. What the runner had published of an answer and
  // the native surface had not read yet is gone. The runner has stored the whole answer, but takes it for published,
  // so the turn ends without it, and nobody tells its user. When the end is among what is lost, the turn never ends.
  "web-output-lost-by-redis-is-missed",
  // When Redis gives Core the messages for a run before the message that the run began with, the agent gets them in that
  // order and answers all. The stored turn starts at its first message, so later prompts lack those before it.
  "steer-before-its-prompt-is-forgotten",
  // The oldest message of a conversation is looked for by its time. When the clock was set back, a later message is the
  // oldest, and the model gets nothing of what came before that any more.
  "clock-set-back-cuts-the-history",
  // A Core that stops in the middle of an answer keeps the text that it had. The next one tells the model that the user
  // sees that text already and that it has to go on from there, but does not show the text to the model. The model
  // begins again, and the answer has the same text twice.
  "interrupted-text-is-not-in-the-prompt",
  // A starting Core sends what waits before its runner subscribes. When Redis has lost the subscription of the earlier
  // Core, the new one begins after that request. Nobody ever hears of it, and its conversation waits for its end.
  "request-before-the-subscription-is-missed",
  // A user stops a run, and Core ends before the runner has. The next Core rejects the request that the run began with,
  // but not the steers that the run had read. Their deliveries and the journal of the run stay open until another start.
  "steers-of-a-stopped-run-stay-open",
  // A message comes too late for the run that it was to join, and waits as a message of its own. When Redis has lost
  // that Core was done with the first request, that comes again, and after five times Core gives up on it. It finds the
  // message by its ID and ends it as failed, although its second request was still to come. No agent ever reads it.
  "old-delivery-fails-a-requeued-steer",
  // A starting Core cannot read the database of the transcripts at once, for example while the disk has an error. It
  // waits for a later start when the native database is what it cannot read, but takes this for a request that is no
  // longer allowed. So it cancels the message of the user, and nobody works on that any more. To end the run it has to
  // read the transcripts again. When that fails too, the conversation keeps the run, and later messages wait for good.
  "unread-transcript-cancels-a-message",
  // A run goes on after a restart, but Core cannot read its messages, and fails the request. It publishes no end for the
  // turn, and because the run has stored something already, it only marks the message as completed. The turn of the
  // failed message runs for good.
  "unread-message-leaves-its-turn-running",
  // A rewind cannot store that nobody wants to hear of its jobs any more, for example because the disk is full. Only a
  // log line tells of it, and the rewind counts as done. The conversation then hears of a job that it no longer has.
  "job-is-heard-of-after-a-refused-rewind",
  // Redis refuses the text of an error once. Core publishes the end of a finished answer again, but not that of a run that
  // has failed. The turn shows the error, but its request stays open until the next start, and later messages wait.
  "refused-error-waits-for-a-start",
  // Core ends while a run works on what a second steer has told it. Another steer waits, and the next Core takes that
  // before the message of the run. The run begins again with these two. What the agent had read before counts as
  // answered with the run, but no prompt has it any more, and nobody tells its user.
  "steer-is-lost-when-its-run-begins-again",
  // A starting Core cannot read the message of a run, and leaves it to a later start. A steer of that run begins one
  // under the same ID meanwhile, and is answered. The later start then runs the message, and what that stores under
  // the ID replaces the steer and its answer.
  "late-run-replaces-that-of-its-steer",
  // The history of a conversation is put together in the order of its messages. A steer that missed its run keeps its
  // place when it gets a run of its own, also behind that of a later message. When its run compacts the history, the
  // later message is a part of what it stores, and stands behind that once more. When that has a tool, Core refuses to
  // store any later run, so every message to the conversation fails from then on.
  "requeued-message-repeats-a-later-one",
  // A rewind looks for its jobs by the time of the oldest message that it takes away. When the clock was set back
  // between the two, the job is older than that. It goes on, and the conversation hears of it.
  "clock-set-back-keeps-discarded-jobs",
  // Core can end when an answer is out, but not in the checkpoint of its run yet. The next one repeats the run. When
  // Redis then refuses an event of it, the run fails, and the transcript has no answer. The user still sees the whole
  // one, but no later prompt has it.
  "failed-repetition-forgets-the-answer",
]);

/** Whether a later Core has repeated this run and failed. */
export function hasFailedAgain(state: NativeState, requestId: string): boolean {
  if (!KNOWN_FAULTS.has("failed-repetition-forgets-the-answer")) return false;
  const owner = state.ownerOf(requestId);
  return owner?.outcome?.kind === "failed" && owner.recorder !== owner.endedBy;
}

/** Whether Redis has lost something that the runner had published for this run. */
export function hasLostOutput(state: NativeState, requestId: string): boolean {
  return KNOWN_FAULTS.has("web-output-lost-by-redis-is-missed") && state.lostOutputs.has(requestId);
}

/** Whether the runner has begun to listen after this request had come. */
function isMissed({ redis }: NativeState, { state, streamId }: Request): boolean {
  if (state !== "prepared" || streamId === null) return false;
  const stream = redis.keyspace.stream(redis.streamKey("cmd.request"));
  if (!stream?.entries.some(({ id }) => id === streamId)) return false;
  return [...stream.groups.values()].some(
    ({ lastDelivered, pending }) =>
      compareStreamIds(parseStreamId(streamId), lastDelivered) <= 0 &&
      pending.every(({ id }) => id !== streamId),
  );
}

/** Whether this has joined a run that its user has stopped, and that a later Core has rejected. */
export function isLeftByItsRun(state: NativeState, request: Request): boolean {
  if (!KNOWN_FAULTS.has("steers-of-a-stopped-run-stay-open") || request.queue !== "steer")
    return false;
  const owner = state.ownerOf(request.requestId);
  return (
    owner?.outcome?.code === "native-admission-rejected" &&
    state.inputOf(request)?.state === "canceled" &&
    state.model.calls.some(({ inputs }) => request.inputs.every((name) => inputs.includes(name)))
  );
}

/** Whether a Core that could not read the transcripts has refused this request. */
export function isRefusedUnread({ outcome, endedBy }: Request): boolean {
  return (
    KNOWN_FAULTS.has("unread-transcript-cancels-a-message") &&
    outcome?.code === "native-admission-rejected" &&
    (endedBy?.failedStatements.some((label) => label.startsWith("transcripts.db")) ?? false)
  );
}

/** Whether the run that a message has joined began again with a later one, and without it. */
export function isLostSteer(state: NativeState, name: string): boolean {
  if (!KNOWN_FAULTS.has("steer-is-lost-when-its-run-begins-again")) return false;
  return [...state.requests.values()].some(
    ({ inputs, requestId, outcome }) =>
      inputs.includes(name) &&
      outcome?.code === "active-input-applied" &&
      state.ownerOf(requestId)?.outcome?.code === JOINED &&
      !state.model.calls.some(({ inputs: read, complete }) => complete && read.includes(name)),
  );
}

/** Whether a message that was to join a run had one of its own under the same ID, and that run came later. */
export function isReplacedSteer(state: NativeState, name: string): boolean {
  if (!KNOWN_FAULTS.has("late-run-replaces-that-of-its-steer")) return false;
  return [...state.requests.values()].some(({ inputs, queue, requestId, outcome, endedAt }) => {
    if (queue !== "steer" || !inputs.includes(name)) return false;
    if (outcome?.kind !== "completed" || outcome.code) return false;
    const owner = state.ownerOf(requestId);
    return owner?.outcome?.code === undefined && (owner?.endedAt ?? 0) > endedAt!;
  });
}

/** Whether a run has heard of a job at last, and has then ended in a later Core that went on from before that. */
export function hasForgottenNews(
  state: NativeState,
  requestId: string,
  calls: readonly ModelCall[],
): boolean {
  if (!CORE_FAULTS.has("told-job-news-is-lost-by-a-restart")) return false;
  const [before, last] = calls.slice(-2);
  const endedBy = state.ownerOf(requestId)?.endedBy;
  if (!before || !last || endedBy === undefined || endedBy === last.generation) return false;
  return last.texts.flatMap(eventsIn).length > before.texts.flatMap(eventsIn).length;
}

/** Whether a run went on in a later life after its whole answer had been published. */
export function hasSaidMoreInALaterLife(calls: readonly ModelCall[]): boolean {
  if (!CORE_FAULTS.has("earlier-text-ends-answer")) return false;
  const [before, last] = calls.slice(-2);
  if (!before?.complete || before.answer === undefined || !last) return false;
  if (before.generation === last.generation) return false;
  return last.texts.flatMap(eventsIn).length > before.texts.flatMap(eventsIn).length;
}

/** Whether a compaction for an earlier message, of which the run came later, has kept this one. */
export function isRepeatedByOrder(state: NativeState, name: string): boolean {
  if (!KNOWN_FAULTS.has("requeued-message-repeats-a-later-one")) return false;
  const { turnId, threadId } = inputNamed(state, name) ?? {};
  if (turnId === undefined || threadId === undefined) return false;
  // The place of a steer is that of the message whose run it has joined.
  const first = state.history.inputs.find((one) => one.turnId === turnId && one.mode !== "steer");
  if (!first) return false;
  const { turns } = state.history.latest(threadId);
  const placeOf = (id: string | undefined): number => turns.findIndex((turn) => turn.id === id);
  return state.model.calls.some(({ isCompacted, inputs, deliveryId }) => {
    if (!isCompacted || !inputs.includes(name)) return false;
    const request = state.requests.get(deliveryId);
    const other = request && state.inputOf(request);
    if (other?.threadId !== threadId || other.position >= first.position) return false;
    return placeOf(turnId) >= 0 && placeOf(other.turnId) > placeOf(turnId);
  });
}

/** Whether a prompt of the run has the same tool twice, so that Core cannot store what the run has done. */
export function hasRepeatedTool(state: NativeState, calls: readonly ModelCall[]): boolean {
  return calls.some(({ results }) =>
    results.some(
      (id, index) => results.indexOf(id) !== index && isRepeatedByOrder(state, id.split("/")[0]!),
    ),
  );
}

/** Whether a run has failed for its user, and its request has not. */
export function keepsAnError(state: NativeState): boolean {
  if (!KNOWN_FAULTS.has("refused-error-waits-for-a-start")) return false;
  return state.waiting.some((request) => {
    const input = state.inputOf(request);
    if (!input?.turnId) return false;
    const { turns } = state.history.latest(input.threadId);
    return turns.find(({ id }) => id === input.turnId)?.state === "failed";
  });
}

/** Whether a job seems older than all that a rewind has taken away with it. */
export function isBeforeItsRewind(
  { history }: NativeState,
  { turnId, threadId }: StoredInput,
  createdAt: number,
): boolean {
  if (!KNOWN_FAULTS.has("clock-set-back-keeps-discarded-jobs")) return false;
  const discardedIn = history.discarded.get(turnId ?? "");
  const [first] = history.inputs
    .filter((one) => one.threadId === threadId && one.mode !== "steer")
    .filter((one) => history.discarded.get(one.turnId ?? "") === discardedIn)
    .toSorted((one, other) => one.position - other.position);
  return discardedIn !== undefined && first !== undefined && createdAt < first.createdAt;
}

/** Whether this Core could not store something about a job, after what it had failed to store before. */
export function hasRefusedJobs(core: Generation | undefined, before: number): boolean {
  if (!KNOWN_FAULTS.has("job-is-heard-of-after-a-refused-rewind")) return false;
  return core?.failedStatements.slice(before).some((label) => label.startsWith(JOB_DB)) ?? false;
}

/** Whether the request came again that this message had before it became one of its own. */
export function isFailedByOldDelivery(state: NativeState, deliveryId: string): boolean {
  if (!KNOWN_FAULTS.has("old-delivery-fails-a-requeued-steer")) return false;
  const input = state.history.inputs.find((candidate) => candidate.deliveryId === deliveryId);
  return [...state.requests.values()].some(
    (request) =>
      request.inputId === input?.id &&
      request.id !== deliveryId &&
      request.outcome?.kind === "abandoned" &&
      state.returned.has(request.streamId ?? ""),
  );
}

/** Notes what will never end, so that nobody waits for it. */
export function noteEndless(state: NativeState): void {
  const { history, open } = state;
  // A later start of Core can send the request again.
  history.blocked.clear();
  if (KNOWN_FAULTS.has("request-before-the-subscription-is-missed"))
    for (const request of open) {
      const input = isMissed(state, request) && state.inputOf(request);
      if (input) history.blocked.add(input.threadId);
    }
  if (KNOWN_FAULTS.has("unread-message-leaves-its-turn-running"))
    for (const { requestId, turnId, completedAt } of history.inputs) {
      const code = state.ownerOf(requestId)?.outcome?.code;
      if (code !== "stored-message-materialization-failed" || completedAt === undefined) continue;
      if (turnId) history.endless.add(turnId);
    }
  for (const { isCompacted, inputs, deliveryId } of state.model.calls) {
    if (!isCompacted || !inputs.some((name) => isRepeatedByOrder(state, name))) continue;
    const request = state.requests.get(deliveryId);
    const input = request && state.inputOf(request);
    if (input) history.broken.add(input.threadId);
  }
  for (const { id, activeRunId } of history.threads.values()) {
    const owner = activeRunId === undefined ? undefined : state.ownerOf(activeRunId);
    if (owner && isRefusedUnread(owner)) history.blocked.add(id);
  }
  for (const requestId of state.lostOutputs) {
    const owner = state.ownerOf(requestId);
    if (!owner?.outcome || !hasLostOutput(state, requestId)) continue;
    const turnId = state.inputOf(owner)?.turnId;
    if (turnId) history.endless.add(turnId);
  }
}

/** The outcome of a message whose run has begun with a steer. */
export const JOINED = "coalesced-into-active-run";
const SEEN_ALREADY = "The user already sees what you wrote before the restart.";

function sharedLength(text: string, other: string): number {
  let length = 0;
  while (length < text.length && text[length] === other[length]) length += 1;
  return length;
}

/** An answer, and the same without beginnings that a restart has interrupted, if the model after it lacked them. */
export function withoutUnshownText(
  calls: readonly ModelCall[],
  textBefore: (call: ModelCall) => string,
  answer: string,
): readonly string[] {
  if (!KNOWN_FAULTS.has("interrupted-text-is-not-in-the-prompt")) return [answer];
  if (!calls.some(({ texts }) => texts.some((text) => text.includes(SEEN_ALREADY))))
    return [answer];
  const versions = new Set([answer]);
  calls.forEach((call, index) => {
    const next = calls[index + 1];
    if (call.complete || !next || next.generation === call.generation) return;
    const before = textBefore(call);
    for (const version of [...versions]) {
      if (!version.startsWith(before)) continue;
      const rest = version.slice(before.length);
      versions.add(before + rest.slice(sharedLength(rest, call.heard)));
    }
  });
  return [...versions];
}

function inputNamed({ history }: NativeState, name: string): StoredInput | undefined {
  return history.inputs.find(({ text }) => namesIn(text).includes(name));
}

/** Whether a run got this message before the one that it began with. */
export function isForgottenSteer(state: NativeState, name: string): boolean {
  if (!KNOWN_FAULTS.has("steer-before-its-prompt-is-forgotten")) return false;
  const steer = inputNamed(state, name);
  if (steer?.mode !== "steer") return false;
  const first = state.history.inputs.find(
    ({ turnId, mode }) => turnId === steer.turnId && mode !== "steer",
  );
  const [firstName = ""] = namesIn(first?.text ?? "");
  return state.model.calls.some(
    ({ inputs }) => inputs.includes(name) && inputs.indexOf(name) < inputs.indexOf(firstName),
  );
}

/** Whether a message that came after this one, or after the one that its run began with, has an earlier time. */
export function isBeforeSetClock(state: NativeState, name: string): boolean {
  if (!KNOWN_FAULTS.has("clock-set-back-cuts-the-history")) return false;
  const { inputs } = state.history;
  const input = inputNamed(state, name);
  const first = inputs.find(({ turnId, mode }) => turnId === input?.turnId && mode !== "steer");
  return [input, first].some(
    (one) =>
      one &&
      inputs.some(
        ({ threadId, position, createdAt }) =>
          threadId === one.threadId && position > one.position && createdAt < one.createdAt,
      ),
  );
}
