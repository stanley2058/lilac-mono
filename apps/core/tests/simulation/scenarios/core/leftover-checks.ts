import { cancelButtonOf, isPreview, isUnfinished, saysRestIsLost } from "../../models/discord/view";
import { withoutLostFiles } from "./answers";
import { ANSWER_REPAIR_MS, answerDelivery } from "./keep-checks";
import { hasLostItsStorage, isUnread } from "./losses";
import { latestOutput, type CoreState } from "./state";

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

/** Only a notice with no known owner needs evidence about the other answers in the channel. */
function falselyCut(state: CoreState): readonly string[] {
  const notices = state.chat.answers.filter(({ text }) => text === CUT_ANSWER);
  if (notices.length === 0) return [];
  const hasEnd = (requestId: string): boolean => {
    const end = latestOutput(state.outputsOf(requestId))?.text;
    if (end === undefined) return false;
    const terminalAt = answerDelivery(state, requestId)?.terminalAt;
    const expired =
      terminalAt !== undefined && state.simulation.wallOf("core") - terminalAt >= ANSWER_REPAIR_MS;
    if (!expired && !state.hasTranscriptOf(requestId)) return false;
    return state.chat.finishedFor(requestId).includes(end);
  };
  return notices
    .filter(({ id, requestId, channel }) => {
      const owner = requestId ?? state.requestOfCutNotice(id);
      if (owner) return hasEnd(owner);
      if (hasLostItsStorage(state)) return false;
      const candidates = [...state.requests.values()].filter(({ inputs }) =>
        inputs.some((name) => name.startsWith(`${channel}/`)),
      );
      return candidates.length > 0 && candidates.every((request) => hasEnd(request.requestId));
    })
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
  return (
    (joined.length === 1 || isForNone) && latestOutput(state.outputsOf(requestId))?.text === ""
  );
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
      let owesStop = state.cancelled.has(requestId);
      const messages = chat.answers
        .filter((answer) => answer.requestId === requestId)
        .map(({ id, text, complete }) => {
          const message = chat.server.get(id)!;
          const said = withoutLostFiles(state, requestId, text);
          // A stopped preview keeps the quiet flag even after it has its final notice.
          const stopped =
            said === "Cancelled." && owesStop && !isUnfinished(message) && !cancelButtonOf(message);
          if (stopped) owesStop = false;
          return {
            id,
            text: stopped ? "" : said,
            complete: complete || stopped,
            files: message.payload.attachments.map(({ filename }) => filename),
          };
        });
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
