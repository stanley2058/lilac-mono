import { cancelButtonOf, isPreview, isUnfinished, saysRestIsLost } from "../../models/discord/view";
import { withoutLostFiles } from "./answers";
import { hasLostItsStorage, isUnread } from "./losses";
import type { CoreState, Request } from "./state";

/** The relay posts this when it cannot tell the end of an answer. */
const CUT_ANSWER = "This answer could not be posted in full. Ask me to send it again.";

/** What the chat has of a request whose agent has decided not to answer. */
type SilentMessage = {
  readonly id: string;
  readonly text: string;
  readonly complete: boolean;
  readonly files: readonly string[];
};

/** Once nothing runs, no message of the bot in a channel promises more, offers to cancel, or misses a rest that is there. */
export function leftovers(state: CoreState): readonly string[] {
  const { chat, parameters } = state;
  return Array.from({ length: Number(parameters.channels) }, (_, index) => `channel-${index + 1}`)
    .flatMap((channel) => chat.leftoversIn(channel))
    .concat(answersForNobody(state), falselyLost(state), falselyCut(state))
    .filter((id) => !isExcused(state, id))
    .map((id) => `${id} is left over ${lookOf(state, id)}`);
}

function falselyLost(state: CoreState): readonly string[] {
  const { chat } = state;
  return chat.answers
    .filter(({ requestId }) => requestId === undefined || !isUnread(state, requestId))
    .map(({ id }) => id)
    .filter((id) => saysRestIsLost(chat.server.get(id)!));
}

/** The notices of a cut answer in a channel whose answers all have their end, as far as the relay can know it. */
function falselyCut(state: CoreState): readonly string[] {
  const notices = state.chat.answers.filter(({ text }) => text === CUT_ANSWER);
  if (notices.length === 0 || hasLostItsStorage(state)) return [];
  const hasEnd = ({ requestId }: Request): boolean => {
    const end = state.outputsOf(requestId).at(-1)?.text;
    if (end === undefined || !state.hasTranscriptOf(requestId)) return false;
    return state.chat.finishedFor(requestId).includes(end);
  };
  const requests = [...state.requests.values()];
  return notices
    .filter(({ channel }) =>
      requests
        .filter(({ inputs }) => inputs.some((name) => name.startsWith(`${channel}/`)))
        .every(hasEnd),
    )
    .map(({ id }) => id);
}

/** Whether the agent of a request has decided not to answer. The messages that joined its run have the same request. */
function isSilent(state: CoreState, requestId: string): boolean {
  const joined = [...state.requests.values()].filter((other) => other.requestId === requestId);
  if (!joined.every(({ outcome }) => outcome?.kind === "completed")) return false;
  // An earlier run can have answered one of several.
  const isForNone = joined.every(({ inputs }) =>
    inputs.every((name) => state.unanswered.has(name)),
  );
  return (joined.length === 1 || isForNone) && state.outputsOf(requestId).at(-1)?.text === "";
}

/**
 * The messages that nobody has asked for. A tool has told the agent that the reply will have its file, so the file comes
 * without a text, and once.
 */
export function unaskedOf(
  messages: readonly SilentMessage[],
  sentFiles: readonly string[],
): readonly string[] {
  const owed = [...sentFiles];
  const isOwed = (file: string): boolean => {
    const at = owed.indexOf(file);
    if (at >= 0) owed.splice(at, 1);
    return at >= 0;
  };
  return messages
    .filter(({ text, complete, files }) => {
      if (!complete || text !== "") return true;
      return !files.every(isOwed);
    })
    .map(({ id }) => id);
}

function answersForNobody(state: CoreState): readonly string[] {
  const { chat } = state;
  if (state.unanswered.size === 0) return [];
  return [...new Set([...state.requests.values()].map(({ requestId }) => requestId))]
    .filter((requestId) => isSilent(state, requestId))
    .flatMap((requestId) => {
      const messages = chat.answers
        .filter((answer) => answer.requestId === requestId)
        .map(({ id, text, complete }) => ({
          id,
          text: withoutLostFiles(state, requestId, text),
          complete,
          files: chat.server.get(id)!.payload.attachments.map(({ filename }) => filename),
        }));
      return unaskedOf(messages, state.filesOf(requestId));
    });
}

function lookOf({ chat }: CoreState, id: string): string {
  const message = chat.server.get(id)!;
  if (cancelButtonOf(message)) return "with a Cancel button";
  if (isUnfinished(message)) return "unfinished";
  if (saysRestIsLost(message)) return "with a note that its rest is lost";
  if (message.payload.content === CUT_ANSWER) return "though the answer above it is whole";
  return isPreview(message) ? "as a preview" : "though its agent has decided not to answer";
}

function isExcused(state: CoreState, id: string): boolean {
  const { chat } = state;
  const { requestId } = chat.answers.find((answer) => answer.id === id) ?? {};
  if (requestId === undefined) return false;
  // Discord has refused for good to change or to delete it.
  return chat.harmed.has(requestId);
}
