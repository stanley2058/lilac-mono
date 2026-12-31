import type { ModelCall } from "../../models/language-model";
import type { Exchange } from "../../models/model-stream";
import { isInFull, textTokens } from "../../models/model-summaries";
import { KNOWN_FAULTS } from "./known-faults";
import type { CoreState } from "./state";

/** Whether Core keeps what it has received of a try that broke off. */
export function staysAfterARetry({ trouble, heard }: Exchange): boolean {
  return KNOWN_FAULTS.has("retried-text-stays") && trouble !== undefined && heard !== "";
}

/** Whether each life has added a beginning of what it heard. A restart goes on from what the life before had written. */
function isWrittenByLives(text: string, lives: readonly string[]): boolean {
  let ends = new Set([0]);
  for (const heard of lives) {
    const next = new Set(ends);
    for (const start of ends) {
      let length = 0;
      while (start + length < text.length && text[start + length] === heard[length])
        next.add(start + (length += 1));
    }
    ends = next;
  }
  return ends.has(text.length);
}

/** Whether the text is what the chat got of all tries of a model together, of which one broke off. */
export function hasRetriedText(state: CoreState, requestId: string, text: string): boolean {
  const tries = state.model.exchanges.filter(
    ({ deliveryId }) => state.requests.get(deliveryId)?.requestId === requestId,
  );
  if (!tries.some(staysAfterARetry)) return false;
  const squeeze = (value: string): string => value.replaceAll(/\s+/gu, "");
  const streamOf = (some: readonly Exchange[]): string =>
    squeeze(some.map(({ heard }) => heard).join(""));
  const lives = [...Map.groupBy(tries, ({ generation }) => generation).values()].map(streamOf);
  const isOfTheTries = (part: string): boolean =>
    streamOf(tries).includes(part) || isWrittenByLives(part, lives);
  // A run that fails says at the end how.
  const ends = state.outputsOf(requestId).map((output) => output.text.split("\n\n").at(-1)!);
  return ["", ...ends]
    .filter((end) => text.endsWith(end))
    .some((end) => isOfTheTries(squeeze(text.slice(0, text.length - end.length))));
}

/** Whether a compaction has kept the message with its file. */
export function isKeptWithFile({ chat, model }: CoreState, name: string): boolean {
  if (!KNOWN_FAULTS.has("compacted-file-is-repeated")) return false;
  const message = chat.server.get(name.slice(name.indexOf("/") + 1));
  if (!message || message.payload.attachments.length === 0) return false;
  return model.calls.some(({ isCompacted, texts }) => isCompacted && isInFull(texts, name));
}

/** Whether a prompt is too long only by the answer that the same run has given just before. */
export function isTooLongByAnAnswer(
  { tokens }: ModelCall,
  before: ModelCall | undefined,
  context: number,
): boolean {
  if (!KNOWN_FAULTS.has("last-answer-is-not-counted") || !before?.complete) return false;
  return tokens - textTokens(before.answer ?? "") <= context;
}
