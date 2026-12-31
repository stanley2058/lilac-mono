import type { ChatAnswer } from "../../models/chat";
import type { Check, CoreState } from "./state";

function haveAll(answers: readonly ChatAnswer[], text: string): boolean {
  const shown = answers.map((answer) => answer.text).join("");
  return text.split("\n\n").every((paragraph) => shown.includes(paragraph));
}

/** Whether the model has decided that the request needs no answer, also when an earlier run has given one. */
function isSilent({ requests, unanswered }: CoreState, requestId: string): boolean {
  return [...requests.values()]
    .filter((request) => request.requestId === requestId)
    .every(({ inputs }) => inputs.every((name) => unanswered.has(name)));
}

/** Core deletes a message of a whole answer only when the chat has a whole answer without it. */
export function keepChecks(state: CoreState): Check {
  const { chat, simulation } = state;
  let checked = 0;

  const isLoss = (deleted: ChatAnswer): boolean => {
    const { requestId, complete } = deleted;
    if (!requestId || !complete || state.damaged.has(requestId)) return false;
    if (isSilent(state, requestId)) return false;
    const texts = state.outputsOf(requestId).map(({ text }) => text);
    if (texts.at(-1) === "") return false;
    const isWhole = (answers: readonly ChatAnswer[]): boolean =>
      texts.some((text) => text !== "" && haveAll(answers, text));
    const others = chat.answers.filter((answer) => answer.requestId === requestId);
    // A cancelled answer ends with what its preview has.
    const left = others.filter(({ preview }) => !preview || state.cancelled.has(requestId));
    return isWhole([...others.filter((other) => other.complete), deleted]) && !isWhole(left);
  };

  return {
    check() {
      for (const id of chat.rest.deleted.slice(checked)) {
        checked += 1;
        const deleted = chat.saidBy(id);
        if (!deleted || !isLoss(deleted)) continue;
        simulation.violation({
          invariant: "core-keeps-the-answer",
          operation: "chat",
          detail: `Core has deleted ${id}, and with it the last whole answer of ${deleted.requestId}`,
        });
      }
    },
  };
}
