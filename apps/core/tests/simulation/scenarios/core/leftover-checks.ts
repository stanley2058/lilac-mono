import { cancelButtonOf, isUnfinished } from "../../models/discord/view";
import { isUnread } from "./known-faults";
import type { CoreState, Request } from "./state";

const FROZEN = "as a preview";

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
  return isUnfinished(message) ? "unfinished" : FROZEN;
}

function isExcused(state: CoreState, id: string): boolean {
  const { chat } = state;
  const { requestId } = chat.answers.find((answer) => answer.id === id) ?? {};
  if (requestId === undefined) return false;
  // Discord has refused for good to change or to delete it.
  return chat.harmed.has(requestId) || isUnread(state, requestId);
}
