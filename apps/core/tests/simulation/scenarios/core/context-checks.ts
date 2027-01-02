import { TRANSCRIPT_DB } from "../../models/core";

import { DIVIDER } from "../../models/discord/view";
import type { ModelCall } from "../../models/language-model";
import { SKIP_REPLY } from "../../models/tools/plan";
import { mentionsBesideAReply } from "./blocks";
import type { Check, CoreState, Request } from "./state";

const LINK_INSERT = `${TRANSCRIPT_DB} INSERT surface_message_to_request`;

/** By default, Core forgets the work of a request after this time. Its answer stays in the chat. */
export const WORK_IS_KEPT_MS = 30 * 24 * 60 * 60_000;

/**
 * Whether a prompt has how the turn of a message ended. A preview of a turn that said nothing stays in the chat after a
 * crash, and a user can reply to it. No answer names such a message, but the turn has the call that ended it.
 */
export function hasEndOf(name: string, call: Pick<ModelCall, "answered" | "prompted">): boolean {
  return (
    call.answered.has(name) ||
    call.prompted.some(
      ({ id, toolName, isError, isInterrupted }) =>
        toolName === SKIP_REPLY && id.startsWith(`${name}/`) && !isError && !isInterrupted,
    )
  );
}

/**
 * Whether a prompt has all that a run said, when that is no answer. The model can say what it does, do it, and then end
 * its turn without a word. The chat then has only that text, which names no message.
 */
export function hasAsidesOf(
  run: readonly Pick<ModelCall, "answer" | "aside">[],
  answers: readonly string[],
): boolean {
  const asides = run.flatMap(({ aside }) => aside ?? []);
  if (run.at(-1)?.answer !== "" || asides.length === 0) return false;
  return asides.every((aside) => answers.some((text) => text.includes(aside)));
}

/** Older controls can reappear with their run's answer, outside the continuous history of the channel. */
export function historyStart(
  known: readonly { readonly name: string }[],
  inputs: readonly string[],
  requests: Iterable<Pick<Request, "queue" | "inputs" | "outcome">>,
): number {
  const starts = new Set<string>();
  for (const { queue, inputs: messages, outcome } of requests) {
    if (
      queue !== "prompt" ||
      outcome?.kind === "abandoned" ||
      outcome?.code === "absorbed-into-active-control"
    )
      continue;
    for (const name of messages) starts.add(name);
  }
  return known.findIndex(({ name }) => inputs.includes(name) && starts.has(name));
}

/** A prompt has what the conversation before it says. */
export function contextChecks(state: CoreState): Check {
  const { simulation, model, chat } = state;
  let checked = 0;

  /** Since when Core knows that the chat has the whole answer. */
  const shownAt = new Map<string, number>();

  /** The first request of the run. The router has put the conversation before it into it. */
  const firstOf = (call: ModelCall): Request | undefined => {
    const own = state.requests.get(call.deliveryId)?.requestId;
    return [...state.requests.values()].find(({ requestId }) => requestId === own);
  };
  const composedAt = (call: ModelCall): number => firstOf(call)?.recordedAt ?? 0;

  /** Whether the request had ended, with a whole answer in the chat, before the one of this call was made. */
  const isShown = (request: Request, call: ModelCall): boolean =>
    request.outcome?.kind === "completed" &&
    !request.outcome.code &&
    request.endedAt! < composedAt(call) &&
    chat.answers.some(
      ({ id, requestId }) => requestId === request.requestId && shownAt.get(id)! < composedAt(call),
    );

  /**
   * Whether this run has answered the request itself. It does when its first message is older in the chat than the
   * answer that the request got.
   */
  const isAnsweredHere = (request: Request, call: ModelCall): boolean => {
    const first = firstOf(call);
    return model.calls.some(
      (earlier) =>
        earlier.answer !== undefined &&
        earlier !== call &&
        first !== request &&
        firstOf(earlier) === first &&
        request.inputs.some((name) => earlier.inputs.includes(name) && !earlier.answered.has(name)),
    );
  };

  /** Whether the database has ever refused to store which request an answer in the chat belongs to. */
  let isLinkRefused = false;
  /** Since when Core has no more to do for the answer of a request. */
  const settledAt = new Map<string, number>();

  const readSettled = (): void => {
    isLinkRefused ||=
      state.core?.failedStatements.some((label) => label.startsWith(LINK_INSERT)) === true;
    if (!isLinkRefused) return;
    for (const { requestId, isSettled } of state.answerRuns()) {
      const name = chat.named(requestId);
      if (!isSettled) settledAt.delete(name);
      else if (!settledAt.has(name)) settledAt.set(name, simulation.now);
    }
  };

  /** Core comes back to an answer until its link is stored. A prompt before that has only the text in the chat. */
  const isUnlinked = ({ requestId }: Request, call: ModelCall): boolean =>
    isLinkRefused && (settledAt.get(requestId) ?? Infinity) > composedAt(call);

  /**
   * Whether the run of a request began above a divider, with a message that the prompt does not have. Its answer below the
   * divider then comes without its work, which can have what stands above.
   */
  const isDivided = ({ requestId, channel }: Request, call: ModelCall): boolean => {
    const all = chat.server.in(channel);
    const divider = all.findLastIndex(
      ({ own, payload }) => own && payload.content.includes(DIVIDER),
    );
    const above = new Set(
      all.slice(0, Math.max(0, divider)).map(({ name }) => `${channel}/${name}`),
    );
    return [...state.requests.values()].some(
      (other) =>
        other.requestId === requestId &&
        other.inputs.some((name) => above.has(name) && !call.inputs.includes(name)),
    );
  };

  /** An answer comes with the tool results that led to it. */
  const requireWork = (call: ModelCall): void => {
    for (const request of state.requests.values()) {
      // The history that a prompt has can begin in the middle of a request.
      if (!request.inputs.every((name) => call.inputs.includes(name))) continue;
      if (!isShown(request, call) || isUnlinked(request, call)) continue;
      if (simulation.wallNow - request.endedOn! > WORK_IS_KEPT_MS) continue;
      const last = model.calls.findLast(
        ({ deliveryId, complete, answer }) => deliveryId === request.id && complete && answer,
      );
      // A later answer can name the same messages, and others after them.
      if (!last || !call.answers.some((text) => `${text}\n`.includes(`${last.answer}\n`))) continue;
      const missing = last.results
        .filter((result) => request.inputs.some((name) => result.startsWith(`${name}/`)))
        .find((result) => !call.results.includes(result));
      if (missing === undefined) continue;
      if (isAnsweredHere(request, call) || isDivided(request, call)) continue;
      // The answer of a later request can name the message too, after it has done the same work again.
      const step = missing.slice(0, missing.lastIndexOf("/") + 1);
      if (call.results.some((result) => result.startsWith(step))) continue;
      simulation.violation({
        invariant: "context-is-complete",
        operation: "work",
        detail: `A prompt for ${call.inputs.join(" ")} has the answer to ${request.inputs.join(" ")}, but not ${missing}`,
      });
    }
  };

  const callsOf = (requestId: string): readonly ModelCall[] =>
    model.calls.filter(({ deliveryId }) => state.requests.get(deliveryId)?.requestId === requestId);

  const isOfRun = ({ name }: { readonly name: string }, requestId: string | undefined): boolean =>
    [...state.requests.values()].some(
      (request) => request.requestId === requestId && request.inputs.includes(name),
    );

  /** A reply comes with the answer that it is about, and with what led to that. */
  const requireConversation = (call: ModelCall): void => {
    const newest = call.inputs.at(-1);
    const message = [...state.messages.values()].find(({ name }) => name === newest);
    const answer = chat.answers.find(({ id }) => id === message?.replyTo);
    if (!message || !answer?.requestId) return;
    // A wake goes on from the last run alone. A reply that joined that run is in it, but what asked for the run is not.
    if (!isOfRun(message, firstOf(call)?.requestId)) return;
    // A later call of the run can have a summary instead, which has no text that names no message.
    const readSoFar = model.calls
      .slice(0, checked)
      .filter(({ deliveryId }) => deliveryId === call.deliveryId)
      .flatMap(({ answers }) => answers);
    const missing = [...state.requests.values()]
      .filter(({ requestId }) => requestId === answer.requestId)
      .filter((request) => isShown(request, call))
      .flatMap(({ inputs }) => inputs)
      .filter((name) => name === `${message.channel}/${answer.replyTo}`)
      .find(
        (name) =>
          !call.inputs.includes(name) ||
          !(hasEndOf(name, call) || hasAsidesOf(callsOf(answer.requestId!), readSoFar)),
      );
    if (missing === undefined) return;
    simulation.violation({
      invariant: "context-is-complete",
      operation: "conversation",
      detail: `${newest} is a reply to the answer to ${missing}, which its prompt does not have: ${call.inputs.join(" ")}`,
    });
  };

  /**
   * Where all messages are for the bot, a prompt has every one between its first and the one that it is for, if its
   * request had ended by then. A reply has only what it is about.
   */
  const requireNoGap = (call: ModelCall): void => {
    const request = firstOf(call);
    if (state.parameters.mode === "mention" || !request?.inputs.length) return;
    // Among many messages, the part of the channel that a prompt has can begin in the middle of a request. prompt-checks.ts
    // looks at that part.
    if (state.parameters.talk === "lively") return;
    if (mentionsBesideAReply(state, request.inputs.at(-1)!)) return;
    const known = [...state.messages.values()].filter(({ channel }) => channel === request.channel);
    // So has what a user writes next to a reply, also when Core has lost the request of the reply.
    const isAsked = (name: string): boolean =>
      request.inputs.includes(name) ||
      ![...state.requests.values()].some(({ inputs }) => inputs.includes(name));
    if (known.some(({ name, replyTo }) => replyTo && call.inputs.includes(name) && isAsked(name)))
      return;
    const isSettled = (name: string): boolean =>
      [...state.requests.values()].some(
        (earlier) =>
          earlier.inputs.includes(name) &&
          earlier.outcome?.kind === "completed" &&
          !earlier.outcome.code &&
          earlier.endedAt! < composedAt(call),
      );
    // The history is cut by its own order, where a message that Core has handled late comes after younger ones.
    const oldest = call.inputs[0]!;
    const isCutOff = (name: string): boolean =>
      model.calls.some(({ inputs }) => {
        const at = inputs.indexOf(name);
        return at >= 0 && at < inputs.indexOf(oldest);
      });
    const first = historyStart(known, call.inputs, state.requests.values());
    const last = known.findLastIndex(({ name }) => request.inputs.includes(name));
    if (first < 0 || first >= last) return;
    const between = known.slice(first, last);
    const gap = between.find(
      ({ name }) => !call.inputs.includes(name) && isSettled(name) && !isCutOff(name),
    );
    if (!gap) return;
    simulation.violation({
      invariant: "context-is-complete",
      operation: "gap",
      detail: `A prompt has ${call.inputs.join(" ")}, but not ${gap.name}`,
    });
  };

  return {
    check() {
      readSettled();
      for (const { id, complete } of chat.answers) {
        if (!complete || shownAt.has(id)) continue;
        // Core learns of it only when nothing holds up the reply of the chat.
        if (simulation.now > simulation.disturbedUntil) shownAt.set(id, simulation.now);
      }
      for (const call of model.calls.slice(checked)) {
        checked += 1;
        requireWork(call);
        requireConversation(call);
        requireNoGap(call);
      }
    },
  };
}
