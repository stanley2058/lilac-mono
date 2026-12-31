import type { Parameters } from "../../engine/run-case";
import { CONDUCTS, type Conduct } from "../../models/model-conduct";
import { HangChecks } from "./hang-checks";
import { HistoryChecks } from "./history-checks";
import { RetryChecks } from "./retry-checks";
import { SpeechChecks } from "./speech-checks";
import type { Check, CoreState } from "./state";

/** Most cases have a model that only does what it is told. The others have one with a habit. */
export function conductFor(
  { extra }: Parameters,
  pick: <T>(...values: readonly T[]) => T,
): Conduct {
  const [plain, ...habits] = CONDUCTS;
  const chosen = pick<Conduct>(plain, pick(...habits));
  // The tools of these cases have a time and an end of their own.
  return extra === "none" ? chosen : plain;
}

/** What Core makes of the habits of a model. They come first, as the others ask them whether a request may fail. */
export function conductChecks(state: CoreState): readonly Check[] {
  const hangs = new HangChecks(state);
  const retries = new RetryChecks(state);
  const speech = new SpeechChecks(state, retries);
  state.mayFail = (request) => [hangs, retries, speech].some((check) => check.mayFail(request));
  return [hangs, retries, speech, new HistoryChecks(state)];
}
