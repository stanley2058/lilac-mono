import { FORCED_EXIT, undisturbedLogChecks } from "../core/log-checks";
import { HangChecks } from "../core/hang-checks";
import { HistoryChecks } from "../core/history-checks";
import { isSteeredFromSilence } from "../core/model-faults";
import { stopChecks } from "../core/life-checks";
import { RetryChecks } from "../core/retry-checks";
import { settlingChecks } from "../core/settling";
import { failsWithoutText } from "../core/speech-checks";
import type { Check } from "../core/state";
import { stepChecks } from "../core/step-checks";
import { isDeaf } from "../core/known-faults";
import { isLeftActive } from "../client/known-faults";
import type { AgentAnswers } from "./answers";
import type { Extra } from "./extras";
import { hasRepeatedTool, keepsAnError, noteEndless } from "./known-faults";
import { PromptChecks } from "./prompt-checks";
import { RequestChecks } from "./request-checks";
import type { NativeState } from "./state";
import { StoppedTurns } from "./stopped-turns";

/** The messages that Core still has to work on. A conversation that nobody uses has none for long. */
function unfinishedIn(state: NativeState): readonly string[] {
  const { history } = state;
  const isKept = (threadId: string): boolean =>
    !history.thread(threadId).deleted && !isLeftActive(history, threadId);
  return [
    ...new Set([
      ...state.waiting.map((request) => state.nameOf(request)),
      ...history.pendingInputs.filter(({ threadId }) => isKept(threadId)).map(({ text }) => text),
      ...history.openTurns
        .filter(({ threadId }) => !history.thread(threadId).deleted)
        .map(({ turn }) => `turn ${turn.position}`),
      ...history.rewinding.map(({ title }) => `the rewind of ${title}`),
      ...(state.hasUnreadOutput ? ["output that Core has not read"] : []),
    ]),
  ];
}

/** What has to be true of the runner and of the native surface together, besides what the clients see. */
export function nativeChecks(
  state: NativeState,
  answers: AgentAnswers,
  input: {
    readonly extra: Extra;
    readonly hasOutages: boolean;
    readonly restart: () => void;
  },
): Check & { afterFaults(): void; unfinished(): readonly string[] } {
  const { simulation } = state;
  const { extra } = input;
  let isFaultFree = false;
  const hangs = new HangChecks(state);
  const retries = new RetryChecks(state);
  const stops = new StoppedTurns(state, answers);
  const requests = new RequestChecks(state, {
    agreesWith: (requestId, turn) => answers.agreesWith(requestId, turn),
    isStoppedLate: (requestId) => stops.isLate(requestId),
    hasOutages: input.hasOutages,
    mayFail: (request) =>
      hangs.mayFail(request) ||
      retries.mayFail(request) ||
      isSteeredFromSilence(answers.callsOf(request.requestId)) ||
      hasRepeatedTool(state, answers.callsOf(request.requestId)) ||
      failsWithoutText(answers.callsOf(request.requestId).filter(({ complete }) => complete)),
  });
  let known: readonly string[] = [];
  let askedAt = 0;
  const settling = settlingChecks(state, {
    unfinished: () => known,
    askedAt: () => askedAt,
    restart: input.restart,
    isKept: () => keepsAnError(state),
  });
  const checks = [
    hangs,
    retries,
    new HistoryChecks(state),
    new PromptChecks(state, answers, (call) => extra.hasNews(call)),
    stepChecks(state),
    stopChecks(state),
    undisturbedLogChecks(state, ({ message }) => message === FORCED_EXIT),
    stops,
    requests,
    extra,
  ];
  return {
    afterFaults() {
      isFaultFree = true;
      extra.afterFaults();
    },
    unfinished: () => extra.unfinished(),
    check() {
      noteEndless(state);
      const current = [...unfinishedIn(state), ...extra.unfinished()];
      if (current.some((name) => !known.includes(name)) || extra.isWaiting())
        askedAt = simulation.now;
      known = current;
      for (const check of checks) check.check();
      settling.check();
      // Somebody notices in the end.
      const core = state.live?.generation;
      if (isFaultFree && core?.alive && isDeaf(state, core)) return input.restart();
      if (current.length > 0) return;
      requests.requireAgreement();
      extra.checkRest();
    },
  };
}
