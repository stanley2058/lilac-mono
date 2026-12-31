import type { Generation } from "../../engine/simulation";
import type { ModelCall } from "../../models/language-model";
import type { Exchange } from "../../models/model-stream";
import { CONTINUE, NO_REPLY } from "../../models/model-speech";
import { isInFull, textTokens } from "../../models/model-summaries";
import { KNOWN_FAULTS } from "./known-faults";
import type { CoreState, Message, RunState } from "./state";

/** What the agent says of a message that has joined its run, and that it does not count as read. */
const UNCOUNTED = [
  "Completed execution has uncommitted inputs",
  "Canonical commit skips an earlier input with the same intent",
];

/** How the request of a message ends that a run has taken in, the second one after a crash. */
const JOINED: ReadonlySet<string> = new Set([
  "active-input-applied",
  "active-control-projection-recovered",
]);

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

/** Whether the run has failed because the agent does not count a message as read that has joined it. */
export function failsWithWhatJoined(calls: readonly ModelCall[], error: string): boolean {
  if (!KNOWN_FAULTS.has("steer-after-a-silent-turn-fails-its-run")) return false;
  const hasJoined = calls.some(({ inputs }, index) =>
    calls[index + 1]?.inputs.some((name) => !inputs.includes(name)),
  );
  return hasJoined && UNCOUNTED.some((reason) => error.endsWith(reason));
}

/** Whether a message has joined this run after a turn in which the model had nothing to say. */
export function isSteeredFromSilence(calls: readonly ModelCall[]): boolean {
  if (!KNOWN_FAULTS.has("steer-after-a-silent-turn-fails-its-run")) return false;
  return calls.some(
    ({ answer, complete, inputs }, index) =>
      complete &&
      answer === NO_REPLY &&
      (calls[index + 1]?.inputs.some((name) => !inputs.includes(name)) ?? false),
  );
}

/** Whether a run, or the one of this request, waits for a tool that Core has told to stop, and that has not heard it. */
export function isHeldUpByTool(
  { model, requests }: RunState,
  core: Generation,
  requestId?: string,
): boolean {
  if (!KNOWN_FAULTS.has("deaf-tool-blocks-its-session")) return false;
  return model.streams.silences.some(({ isDeaf, stoppedAt, generation, deliveryId }) => {
    const request = requests.get(deliveryId);
    if (requestId !== undefined && request?.requestId !== requestId) return false;
    const isStopped = isDeaf && stoppedAt !== undefined;
    return isStopped && generation === core && request !== undefined && !request.outcome;
  });
}

/** Whether the message had joined a run that ended without it, before it got a request of its own. */
export function isKeptByEarlierRun({ requests }: CoreState, name: string): boolean {
  if (!KNOWN_FAULTS.has("failed-run-keeps-its-joined-message")) return false;
  return [...requests.values()].some(
    ({ inputs, outcome }) => inputs.includes(name) && outcome?.code === "target-ended",
  );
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

/** Whether Core has told the model of a restart, behind the messages of users. */
export function isBehindANotice({ texts }: ModelCall): boolean {
  if (!KNOWN_FAULTS.has("restart-notice-hides-newest-message")) return false;
  return texts.some((text) => text.startsWith(RESTART_NOTICE));
}

/** Whether the model has only the first words of the summary that stands for its history. */
export function hasCutHistory({ isCut }: ModelCall): boolean {
  return KNOWN_FAULTS.has("handoff-cuts-the-summary") && isCut;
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

/** Whether the workflow engine has lost its wakes, which it neither reports nor reads again. */
export function isUnheardByItsEngine(topic: string, reader: string | undefined): boolean {
  return (
    KNOWN_FAULTS.has("engine-ignores-its-lost-wakes") &&
    topic === "evt.workflow" &&
    reader === "engine"
  );
}

/**
 * Whether the message joined a run whose answer came into the chat after that of a compacted run, which has the message
 * too.
 */
export function comesWithALateAnswer(
  { chat, model, requests }: CoreState,
  name: string,
  { isCompacted, isShortened }: ModelCall,
): boolean {
  if (!KNOWN_FAULTS.has("late-answer-repeats-what-joined")) return false;
  if (!isCompacted && !isShortened) return false;
  const answerOf = (requestId: string | undefined): number =>
    requestId === undefined
      ? -1
      : chat.answers.findIndex((answer) => answer.requestId === requestId);
  const late = [...requests.values()]
    .filter(({ inputs, outcome }) => inputs.includes(name) && JOINED.has(outcome?.code ?? ""))
    .map(({ requestId }) => answerOf(requestId));
  return model.calls.some((earlier) => {
    if (!(earlier.isCompacted || earlier.isCut) || !earlier.inputs.includes(name)) return false;
    const answered = answerOf(requests.get(earlier.deliveryId)?.requestId);
    return answered >= 0 && late.some((position) => position > answered);
  });
}

/** Whether an answer of a compacted run, which did not have the message, stands between it and the one of the prompt. */
export function isHiddenByACompaction(
  { chat, model, requests }: CoreState,
  message: Message,
  newest: Message,
): boolean {
  if (!KNOWN_FAULTS.has("compacted-answer-hides-older-messages")) return false;
  const shown = chat.list(message.channel).map(({ id }) => id);
  const between = shown.slice(shown.indexOf(message.id) + 1, shown.indexOf(newest.id));
  const owners = new Set(
    chat.answers.flatMap(({ id, requestId }) =>
      requestId && between.includes(id) ? [requestId] : [],
    ),
  );
  return [...owners].some((requestId) => {
    const calls = model.calls.filter(
      ({ deliveryId }) => requests.get(deliveryId)?.requestId === requestId,
    );
    return (
      calls.some(({ isCompacted, isCut }) => isCompacted || isCut) &&
      !calls.some(({ inputs }) => inputs.includes(message.name))
    );
  });
}
