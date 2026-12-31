import type { ModelCall } from "../../models/language-model";
import type { Exchange } from "../../models/model-stream";
import { CONTINUE } from "../../models/model-speech";
import { isInFull, textTokens } from "../../models/model-summaries";
import { KNOWN_FAULTS } from "./known-faults";
import type { CoreState, RunState } from "./state";

/** `buildResumePrompt` in bus-agent-runner.ts */
const RESTART_NOTICE = "System notice: the server restarted";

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

/** Whether the history of the session has had a message of Core that a later run drops, but counts. */
export function hasMiscountedHistory(
  state: RunState,
  { deliveryId }: Pick<ModelCall, "deliveryId">,
): boolean {
  if (!KNOWN_FAULTS.has("continue-message-cuts-the-next-run")) return false;
  const { requests, model } = state;
  const channel = requests.get(deliveryId)?.channel;
  const has = (texts: readonly string[]): boolean =>
    texts.some((text) => text.startsWith(CONTINUE));
  return (
    [...requests.values()].some((request) => request.channel === channel && has(request.texts)) ||
    model.calls.some(
      (call) =>
        requests.get(call.deliveryId)?.channel === channel &&
        has(call.texts) &&
        wentOnLater(state, call),
    )
  );
}

/** Whether an earlier run of the session began again after a tool, with a message of Core that no later run has. */
function followsARestartedTool({ requests, model }: RunState, deliveryId: string): boolean {
  const channel = requests.get(deliveryId)?.channel;
  return model.calls.some(
    (call) =>
      call.deliveryId !== deliveryId &&
      requests.get(call.deliveryId)?.channel === channel &&
      call.results.length > 0 &&
      call.texts.some((text) => text.startsWith(RESTART_NOTICE)),
  );
}

/** Whether another life of Core has taken over the run after this call. */
function wentOnLater({ model }: RunState, { deliveryId, generation }: ModelCall): boolean {
  return model.calls.some(
    (later) => later.deliveryId === deliveryId && later.generation.number > generation.number,
  );
}

/** Whether a restarted Core went on with the run only up to a result without its call in the history before it. */
export function isCutAtALoneResult(
  state: RunState,
  { deliveryId, generation }: Pick<ModelCall, "deliveryId" | "generation">,
): boolean {
  if (!KNOWN_FAULTS.has("continue-message-cuts-the-next-run")) return false;
  const isRestarted = state.model.calls.some(
    (earlier) => earlier.deliveryId === deliveryId && earlier.generation !== generation,
  );
  if (!isRestarted) return false;
  return hasMiscountedHistory(state, { deliveryId }) || followsARestartedTool(state, deliveryId);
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
