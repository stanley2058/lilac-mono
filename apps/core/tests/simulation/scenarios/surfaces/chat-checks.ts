import { answerChecks, doubledAnswers, isOwed, missingReplies, unrouted } from "../core/answers";
import type { Calendar } from "../core/calendar";
import { cancelChecks } from "../core/cancel-checks";
import { contextChecks } from "../core/context-checks";
import { heartbeatChecks, isHeartbeat } from "../core/heartbeat-checks";
import { keepChecks } from "../core/keep-checks";
import { leftovers } from "../core/leftover-checks";
import { lifeChecks } from "../core/life-checks";
import { logChecks } from "../core/log-checks";
import { modelChecks } from "../core/model-checks";
import { moveChecks } from "../core/moves";
import { promptChecks } from "../core/prompt-checks";
import { receptionChecks } from "../core/reception";
import { requestChecks } from "../core/request-checks";
import { settlingChecks } from "../core/settling";
import type { Check, CoreState } from "../core/state";
import { stepChecks } from "../core/step-checks";
import type { Talk } from "../core/talk";
import type { Users } from "../core/users";

/** The checks of `core` that hold for a chat whose Core has another surface too. */
export function chatChecks(
  state: CoreState,
  users: Users,
  calendar: Calendar,
  talk: Talk,
): Check & { afterFaults(): void; unfinished(): readonly string[] } {
  const { simulation, chat } = state;
  const heartbeats = heartbeatChecks(state);
  const lives = lifeChecks(state);
  const checks = [
    receptionChecks(state),
    moveChecks(state),
    requestChecks(state),
    modelChecks(state),
    cancelChecks(state),
    stepChecks(state),
    answerChecks(state),
    keepChecks(state),
    logChecks(state),
    contextChecks(state),
    promptChecks(state, talk),
    lives,
    heartbeats,
    calendar,
  ];
  let isFaultFree = false;
  let owedIn = -1;
  let owed: readonly string[] = [];
  /** What Core owes beside its requests. Two checks ask for it after each event, and it takes long to find. */
  const owedNow = (): readonly string[] => {
    if (owedIn === simulation.executed) return owed;
    owedIn = simulation.executed;
    owed = [
      ...missingReplies(state),
      ...unrouted(state),
      ...leftovers(state),
      ...doubledAnswers(state),
    ];
    return owed;
  };
  const openNow = (counts = (_requestId: string): boolean => true): readonly string[] => [
    ...state
      .rows()
      .filter((row) => row.state !== "terminal" && counts(row.requestId))
      .map((row) => {
        const inputs = state.requests.get(row.id)?.inputs.join(" ");
        return `${inputs || "a request without messages"} is ${row.state}`;
      }),
    ...owedNow(),
  ];
  const settling = settlingChecks(state, {
    unfinished: () => openNow((requestId) => !isHeartbeat(requestId)),
    askedAt: () => users.askedAt,
  });
  return {
    afterFaults() {
      isFaultFree = true;
      heartbeats.expect();
    },
    check() {
      for (const check of checks) check.check();
      settling.check();
    },
    unfinished() {
      const waiting = [...openNow(), ...lives.missing];
      if (!isFaultFree) return waiting;
      waiting.push(...heartbeats.missing);
      const last = state.messages.get(Number(state.parameters.messages) + 1)?.name;
      if (last && isOwed(state, last)) waiting.push("the last message has no answer");
      if (!state.live?.generation.alive) return [...waiting, "core is not ready"];
      const arriving = chat.gateway.onTheWayTo(state.live.generation);
      waiting.push(...arriving.map((id) => `${id} is on its way`));
      return waiting;
    },
  };
}
