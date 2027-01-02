import type { ChatAnswer } from "../../models/chat";
import { saysRestIsLost } from "../../models/discord/view";
import { latestOutput, type Check, type CoreState } from "./state";

export const ANSWER_REPAIR_MS = 24 * 60 * 60_000;

type Visible = {
  readonly answer: ChatAnswer;
  readonly files: readonly string[];
  readonly at: number;
};

function lossOf(
  { answer: was, files }: Visible,
  current: ChatAnswer,
  { chat }: CoreState,
): string | undefined {
  if (current.requestId !== was.requestId || current.replyTo !== was.replyTo)
    return "lost its reply link";
  const message = chat.server.get(current.id)!;
  if (saysRestIsLost(message)) return "falsely claims the rest was lost";
  if (!current.complete) return "is unfinished again";
  if (!current.text.includes(was.text)) return "lost its text";
  if (files.some((file) => !message.payload.attachments.some(({ id }) => id === file)))
    return "lost a file";
  return undefined;
}

/** A late edit may arrive even after Core and Redis have forgotten the answer. */
function watchFinished(state: CoreState): (deleted: readonly string[]) => void {
  const { chat, simulation } = state;
  const visible = new Map<string, Visible>();
  let last: readonly ChatAnswer[] | undefined;
  const fail = ({ answer }: Visible, loss: string): never =>
    simulation.violation({
      invariant: "core-keeps-the-answer",
      operation: "late edit",
      detail: `${answer.id} of ${answer.requestId} ${loss} after downtime`,
    });

  return (deleted) => {
    if (last === chat.answers) return;
    for (const id of deleted) {
      const before = visible.get(id);
      if (before && simulation.wallNow - before.at >= ANSWER_REPAIR_MS) fail(before, "was deleted");
    }
    last = chat.answers;
    for (const answer of last) {
      const { id, requestId, complete } = answer;
      const before = visible.get(id);
      if (!before && (!requestId || !complete)) continue;
      if (before && simulation.wallNow - before.at >= ANSWER_REPAIR_MS) {
        const loss = lossOf(before, answer, state);
        if (loss) fail(before, loss);
        continue;
      }
      const message = chat.server.get(id)!;
      if (!before && saysRestIsLost(message)) continue;
      const files = message.payload.attachments.map(({ id }) => id);
      if (complete) visible.set(id, { answer, files, at: before?.at ?? simulation.wallNow });
      else visible.delete(id);
    }
  };
}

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
  const checkFinished = watchFinished(state);
  let checked = 0;

  const isLoss = (deleted: ChatAnswer): boolean => {
    const { requestId, complete } = deleted;
    if (!requestId || !complete || state.damaged.has(requestId)) return false;
    if (isSilent(state, requestId)) return false;
    const outputs = state.outputsOf(requestId);
    if (latestOutput(outputs)?.text === "") return false;
    const texts = outputs.map(({ text }) => text);
    const isWhole = (answers: readonly ChatAnswer[]): boolean =>
      texts.some((text) => text !== "" && haveAll(answers, text));
    const others = chat.answers.filter((answer) => answer.requestId === requestId);
    // A cancelled answer ends with what its preview has.
    const left = others.filter(({ preview }) => !preview || state.cancelled.has(requestId));
    return isWhole([...others.filter((other) => other.complete), deleted]) && !isWhole(left);
  };

  return {
    check() {
      const removed = chat.rest.deleted.slice(checked);
      checkFinished(removed);
      for (const id of removed) {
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
