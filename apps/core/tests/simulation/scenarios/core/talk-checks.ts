import { MODELS } from "../../models/core-settings";
import { isInFull } from "../../models/model-summaries";
import type { ModelCall } from "../../models/language-model";
import { owesAnswer } from "./answers";
import {
  isAttachedAgain,
  isDoubled,
  isDroppedBySilence,
  isDroppedByWait,
  isInUnknownMessage,
  KNOWN_FAULTS,
} from "./known-faults";
import type { Check, CoreState, Request } from "./state";
import type { Talk } from "./talk";

const [, OTHER_MODEL] = MODELS;
/** Core replaces an old conversation with a summary, which has no files. */
const HANDOFF = "[Conversation handoff]";

/** What people asked for, besides an answer: another model, a file of theirs that is read, and an end. */
export function talkChecks(state: CoreState, talk: Talk): Check {
  const { simulation, model, requests, chat } = state;
  let calls = 0;
  const seen = new Set<string>();
  /** The files that a run had to begin without. It keeps its first prompt, also after a crash. */
  const missed = new Set<string>();

  const complain = (invariant: string, operation: string, detail: string): never =>
    simulation.violation({ invariant, operation, detail });

  /** All that belongs to one run, with what joined it. */
  const runOf = (call: ModelCall): readonly Request[] => {
    const own = requests.get(call.deliveryId)?.requestId;
    return [...requests.values()].filter(({ requestId }) => requestId === own);
  };

  /** A run has the model that one of its messages asks for, and otherwise the one of the configuration. */
  const requireModel = (call: ModelCall): void => {
    const asked = runOf(call).flatMap(({ inputs }) => inputs);
    if (call.model === OTHER_MODEL && !asked.some((name) => talk.overrides.has(name)))
      complain(
        "model-is-as-asked",
        "other",
        `Nobody asked ${OTHER_MODEL} to answer ${asked.join(" ")}`,
      );
    const { queue, inputs = [] } = requests.get(call.deliveryId) ?? {};
    if (queue !== "prompt" || !talk.overrides.has(inputs.at(-1) ?? "")) return;
    if (call.model !== OTHER_MODEL)
      complain(
        "model-is-as-asked",
        "main",
        `${inputs.at(-1)} asked for ${OTHER_MODEL}, but ${call.model} answers`,
      );
  };

  /** A prompt has the content of a file, or says why it does not. */
  const requireFiles = (call: ModelCall): void => {
    if (call.texts.some((text) => text.includes(HANDOFF))) return;
    for (const name of call.inputs) {
      const file = talk.files.get(name);
      if (file === undefined || call.files.includes(file)) continue;
      if (call.isCompacted && !isInFull(call.texts, name)) continue;
      const marker = call.texts.findIndex((text) =>
        text.includes(`filename="${file.replaceAll("/", "-")}.pdf"`),
      );
      if (marker < 0)
        complain(
          "file-reaches-the-model",
          "marker",
          `A prompt has ${name} without a word on its file`,
        );
      const id = name.split("/")[1]!;
      const isGone = chat.cdn.failed.has(file) || chat.server.get(id)?.deleted;
      const isSteady = simulation.disturbedUntil < simulation.now && chat.server.unsteadyAt < 0;
      const place = `${call.deliveryId} ${file}`;
      if (!isGone && isSteady && !missed.has(place))
        complain("file-reaches-the-model", "content", `A prompt does not have ${file}`);
      missed.add(place);
      if (!call.texts.some((text) => text.includes("resource_inline_error")))
        complain("file-reaches-the-model", "reason", `A prompt does not say why it lacks ${file}`);
    }
  };

  /** The user was told that the request of this message is cancelled, before there was one. */
  const requireNoRequest = (request: Request): void => {
    const cancel = talk.cancels.find(
      ({ channel, message, isWaiting, at }) =>
        isWaiting && request.inputs.includes(`${channel}/${message}`) && at < request.recordedAt,
    );
    if (!cancel || !cancel.core.alive || simulation.disturbedUntil >= cancel.at) return;
    if (KNOWN_FAULTS.has("cancel-misses-waiting-message")) return;
    complain(
      "cancelled-message-gets-no-request",
      request.queue,
      `${cancel.message} gets a request after its cancel`,
    );
  };

  return {
    check() {
      for (const request of requests.values()) {
        if (seen.has(request.id)) continue;
        seen.add(request.id);
        requireNoRequest(request);
      }
      for (const call of model.calls.slice(calls)) {
        calls += 1;
        requireModel(call);
        requireFiles(call);
      }
    },
  };
}

/** How often Core has sent the file to the channel. A prompt for a later message can have the one that wants it too. */
function sentTo(state: CoreState, channel: string, file: string): number {
  const requests = [...state.requests.values()].filter((request) => request.channel === channel);
  const ids = new Set(requests.map(({ requestId }) => requestId));
  return [...ids].reduce((total, id) => total + state.sentCount(id, file), 0);
}

/** Whether an agent has sent the file in a reply that it then put off or took back. */
function isSentInVain(state: CoreState, channel: string, file: string): boolean {
  return [...state.requests.values()].some(
    (request) =>
      request.channel === channel &&
      (isDroppedByWait(state, request.requestId) ||
        isDroppedBySilence(state, request.requestId, file)) &&
      state.sentCount(request.requestId, file) > 0,
  );
}

/** The files that a request has sent and that its answer does not have, or has too often. */
export function missingFiles(state: CoreState, talk: Talk): readonly string[] {
  const { requests, model } = state;
  return [...requests.values()].flatMap((request) => {
    if (!request.inputs.some((name) => talk.wanted.has(name))) return [];
    if (!owesAnswer(state, request) || request.outcome!.code) return [];
    return request.inputs.flatMap((name) => {
      const file = talk.wanted.get(name);
      if (file === undefined || isSentInVain(state, request.channel, file)) return [];
      const times = model.sentFiles.filter((other) => other === file).length;
      return faultOfFile({ state, channel: request.channel, file, times }).map(
        (fault) => `${name} ${fault}`,
      );
    });
  });
}

/** What is wrong with a file that the agent has sent to the channel so many times. */
export function faultOfFile({
  state,
  channel,
  file,
  times,
}: {
  readonly state: CoreState;
  readonly channel: string;
  readonly file: string;
  readonly times: number;
}): readonly string[] {
  const { chat } = state;
  const sent = KNOWN_FAULTS.has("file-is-sent-twice") ? sentTo(state, channel, file) : times;
  const count = chat.lastFilesIn(channel).filter((other) => other === file).length;
  if (sent > 0 && !chat.filesIn(channel).includes(file)) return ["has no file in its answer"];
  const isPostedTwice = chat
    .answersIn(channel)
    .some(({ requestId }) => requestId !== undefined && isDoubled(state, requestId));
  const isKeptByACrash =
    isAttachedAgain(state, channel, file) || isInUnknownMessage(state, channel, file);
  return count > sent && !isPostedTwice && !isKeptByACrash ? [`has its file ${count} times`] : [];
}
