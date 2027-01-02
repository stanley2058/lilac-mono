import { FORCED_EXIT, undisturbedLogChecks } from "../core/log-checks";
import { HangChecks } from "../core/hang-checks";
import { HistoryChecks } from "../core/history-checks";
import { stopChecks } from "../core/life-checks";
import { RetryChecks } from "../core/retry-checks";
import { settlingChecks } from "../core/settling";
import { failsWithoutText } from "../core/speech-checks";
import type { Check } from "../core/state";
import { stepChecks } from "../core/step-checks";
import { ActivityChecks } from "./activity-checks";
import type { AgentAnswers } from "./answers";
import type { Extra } from "./extras";
import { FileChecks } from "./file-checks";
import { noteEndless } from "./losses";
import { PromptChecks } from "./prompt-checks";
import { RequestChecks } from "./request-checks";
import type { NativeState } from "./state";
import { StoppedTurns } from "./stopped-turns";

/** The messages that Core still has to work on. A conversation that nobody uses has none for long. */
function unfinishedIn(state: NativeState): readonly string[] {
  const { history } = state;
  return [
    ...new Set([
      ...state.open.map((request) => state.nameOf(request)),
      ...history.pendingInputs.map(({ text }) => text),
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
    /** Whether other checks look at what this Core logs. */
    readonly isWatched?: boolean;
  },
): Check & { afterFaults(): void; unfinished(): readonly string[] } {
  const { simulation } = state;
  const { extra } = input;
  const hasRestrictions = (state.parameters.safety ?? "trusted") !== "trusted";
  const hangs = new HangChecks(state);
  const retries = new RetryChecks(state);
  const stops = new StoppedTurns(state, answers);
  state.mayFail = (request) =>
    hangs.mayFail(request) ||
    retries.mayFail(request) ||
    failsWithoutText(answers.callsOf(request.requestId).filter(({ complete }) => complete));
  const requests = new RequestChecks(state, {
    agreesWith: (requestId, turn) => answers.agreesWith(requestId, turn),
    isStoppedLate: (requestId) => stops.isLate(requestId),
    hasOutages: input.hasOutages,
    mayFail: (request) => state.mayFail(request),
  });
  let known: readonly string[] = [];
  let askedAt = 0;
  const settling = settlingChecks(state, {
    unfinished: () => known,
    askedAt: () => askedAt,
  });
  const checks = [
    hangs,
    retries,
    new HistoryChecks(state),
    new PromptChecks(state, (call) => extra.hasNews(call)),
    stepChecks(state),
    stopChecks(state),
    undisturbedLogChecks(
      state,
      ({ message }) =>
        input.isWatched === true ||
        message === FORCED_EXIT ||
        // A restricted agent tries to send files that it may not read.
        (hasRestrictions && message === "tool.call.result"),
    ),
    stops,
    requests,
    new ActivityChecks(state, answers),
    new FileChecks(state),
    extra,
  ];
  return {
    afterFaults() {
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
      if (current.length > 0) return;
      requests.requireAgreement();
      extra.checkRest();
    },
  };
}
