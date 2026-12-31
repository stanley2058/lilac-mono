import type { Generation } from "../../engine/simulation";
import type { Message } from "../../models/discord/server";
import { cancelButtonOf, isUnfinished } from "../../models/discord/view";
import { isLostWithCore } from "./answers";
import {
  endsEmpty,
  isCancelledInTheQueue,
  isLeftByCancel,
  isOutdated,
  isUnannounced,
  isUnread,
  KNOWN_FAULTS,
  losesItsStart,
} from "./known-faults";
import type { CoreState, Request } from "./state";

const FROZEN = "as a preview";
/** Stands for an answer that had no text yet when a message joined its request. */
const STEERED = "*Steering...*";

/** Once nothing runs, no message of the bot in a channel promises more or offers to cancel. */
export function leftovers(state: CoreState): readonly string[] {
  const { chat, parameters } = state;
  return Array.from({ length: Number(parameters.channels) }, (_, index) => `channel-${index + 1}`)
    .flatMap((channel) => chat.leftoversIn(channel))
    .concat(answersForNobody(state))
    .filter((id) => !isExcused(state, id))
    .map((id) => `${id} is left over ${lookOf(state, id)}`);
}

/** The run of a request whose agent has decided not to answer. */
function silentRunOf(state: CoreState, requestId: string): Request | undefined {
  const requests = [...state.requests.values()].filter((other) => other.requestId === requestId);
  if (requests.length !== 1 || requests[0]!.outcome?.kind !== "completed") return undefined;
  return state.outputsOf(requestId).at(-1)?.text === "" ? requests[0] : undefined;
}

/** What the chat has of requests whose agent has decided not to answer. */
function answersForNobody(state: CoreState): readonly string[] {
  if (state.unanswered.size === 0) return [];
  return state.chat.answers
    .filter(({ requestId }) => requestId !== undefined && silentRunOf(state, requestId))
    .map(({ id }) => id);
}

function lookOf({ chat }: CoreState, id: string): string {
  const message = chat.server.get(id)!;
  if (cancelButtonOf(message)) return "with a Cancel button";
  if (isSteeredAway(message)) return FROZEN;
  return isUnfinished(message) ? "unfinished" : FROZEN;
}

function isSteeredAway({ payload }: Message): boolean {
  const texts = [payload.content, ...payload.embeds.map(({ description = "" }) => description)];
  return texts.some((text) => text.trim() === STEERED);
}

function isExcused(state: CoreState, id: string): boolean {
  const { chat } = state;
  const writer = chat.rest.writers.get(id);
  const isOrphan = writer !== undefined && !writer.alive;
  if (!isOrphan && !chat.server.get(id)!.isKnown) return KNOWN_FAULTS.has("unheard-message-stays");
  const { requestId } = chat.answers.find((answer) => answer.id === id) ?? {};
  if (requestId === undefined) return isOrphan && KNOWN_FAULTS.has("message-of-ended-core-stays");
  // A message that joins a request gets the rest of the answer below it. What stands above stays as it was.
  if (isSteeredAway(chat.server.get(id)!)) return true;
  if (lookOf(state, id) === FROZEN && isSteered(state, requestId)) return true;
  // Discord has refused for good to change or to delete it.
  if (chat.harmed.has(requestId)) return true;
  if (isUnread(state, requestId) || isOutdated(state, requestId)) return true;
  if (endsEmpty(state, requestId) || losesItsStart(state, requestId)) return true;
  if (isLeftBehind(state, id, requestId) || hasMovedAway(state, id, requestId)) return true;
  if (lookOf(state, id) === "unfinished" && isLeftByCancel(state, requestId)) return true;
  if (lookOf(state, id) === FROZEN && chat.rest.unchanged.has(id))
    return KNOWN_FAULTS.has("ended-preview-stays");
  if (isOrphan && hasFailedUnannounced(state, requestId)) return true;
  if (isOrphan && isPassedOver(state, id, requestId)) return true;
  if (isOrphan && isCancelledInTheQueue(state, requestId)) return true;
  if (!KNOWN_FAULTS.has("answer-of-ended-core-stays-open")) return false;
  if (isOrphan && isBegunTooLate(state, requestId, state.relayed.get(requestId))) return true;
  return isCutOff(state, requestId) || isBegunTooLate(state, requestId, writer);
}

function hasFailedUnannounced(state: CoreState, requestId: string): boolean {
  return [...state.requests.values()].some(
    (request) => request.requestId === requestId && isUnannounced(state, request),
  );
}

/** Whether a message has joined the request, or has at least moved its answer. */
function isSteered({ requests, moved }: CoreState, requestId: string): boolean {
  if (moved.has(requestId)) return true;
  return [...requests.values()].some(
    (request) => request.requestId === requestId && request.queue !== "prompt",
  );
}

/** Whether the answer went on below, and this message only shows what the agent did at that time. */
function hasMovedAway(state: CoreState, id: string, requestId: string): boolean {
  if (!KNOWN_FAULTS.has("moved-status-stays") || !isSteered(state, requestId)) return false;
  if (lookOf(state, id) !== "unfinished") return false;
  return !isLastPart(state, id, requestId);
}

function isLastPart({ chat }: CoreState, id: string, requestId: string): boolean {
  return chat.answers.findLast((answer) => answer.requestId === requestId)?.id === id;
}

/** Whether the answer was cancelled or has moved below another message, and Discord did not take the last edit of this one. */
function isLeftBehind(state: CoreState, id: string, requestId: string): boolean {
  const { chat, requests } = state;
  if (!KNOWN_FAULTS.has("moved-answer-keeps-its-button") || !chat.rest.unchanged.has(id))
    return false;
  const isCancelled = [...requests.values()].some(
    (request) => request.requestId === requestId && request.outcome?.kind === "cancelled",
  );
  if (isCancelled || state.cancelled.has(requestId)) return true;
  if (!isSteered(state, requestId)) return false;
  return !isLastPart(state, id, requestId);
}

/** Whether the answer went on in another message, in this life of Core or in a later one. */
function isPassedOver(state: CoreState, id: string, requestId: string): boolean {
  if (!KNOWN_FAULTS.has("first-message-keeps-its-button")) return false;
  const { chat } = state;
  const { writers } = chat.rest;
  // A later life that has nothing to say has deleted its own message again.
  const isSilent = state.outputsOf(requestId).at(-1)?.text === "";
  const isEndedLater = [...state.requests.values()].some(
    ({ requestId: other, writer, outcome }) =>
      other === requestId && outcome?.kind === "completed" && writer && writer !== writers.get(id),
  );
  if (isSilent && isEndedLater) return true;
  const parts = chat.answers.filter((answer) => answer.requestId === requestId);
  const later = parts.slice(parts.findIndex((part) => part.id === id) + 1);
  return later.some((part) => part.complete || writers.get(part.id) !== writers.get(id));
}

/** Whether this life of Core has begun the answer of a request that had ended before it started, and crashed as well. */
function isBegunTooLate(
  { requests, drained }: CoreState,
  requestId: string,
  writer: Generation | undefined,
): boolean {
  if (!writer || writer.alive || drained.has(writer)) return false;
  const runs = [...requests.values()].filter((request) => request.requestId === requestId);
  return (
    runs.length > 0 &&
    runs.every(({ endedAt }) => endedAt !== undefined && endedAt < writer.startedAt)
  );
}

function isCutOff(state: CoreState, requestId: string): boolean {
  return [...state.requests.values()].some(
    (request) => request.requestId === requestId && isLostWithCore(state, request),
  );
}
