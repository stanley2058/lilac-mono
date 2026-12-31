import type { ModelCall } from "../../models/language-model";
import { NO_REPLY } from "../../models/model-speech";
import { losesItsLastAnswer, losesItsQuestion } from "./known-faults";
import { failsWithWhatJoined, staysAfterARetry } from "./model-faults";
import type { RetryChecks } from "./retry-checks";
import type { Check, CoreState, Request } from "./state";

function paragraphsOf(text: string): readonly string[] {
  return text.split("\n\n").filter((paragraph) => paragraph !== "" && paragraph !== NO_REPLY);
}

/** What a user reads when Core could not reach Redis. */
const PUBLISH_FAILED = "Error: Event publish failed";

/** What the runner publishes at the end of a request is what its model said, and all of that. */
export class SpeechChecks implements Check {
  readonly #checked = new Set<string>();

  constructor(
    private readonly state: CoreState,
    private readonly retries: RetryChecks,
  ) {}

  #callsOf(request: Request): readonly ModelCall[] {
    const { model, requests } = this.state;
    return model.calls.filter(
      ({ deliveryId, complete }) =>
        complete && requests.get(deliveryId)?.requestId === request.requestId,
    );
  }

  /** Whether a message that interrupts the request has joined it. */
  #isInterrupted({ requestId }: Request): boolean {
    return [...this.state.requests.values()]
      .filter((other) => other.requestId === requestId)
      .some(({ inputs }) => inputs.some((name) => this.state.messageNamed(name)?.interrupts));
  }

  /**
   * What Core has heard of an answer before its life ended, or before a message interrupted it. It keeps that, and lets
   * the model go on from there.
   */
  #cutOffIn(request: Request): readonly string[] {
    const { model, requests, core } = this.state;
    const isInterrupted = this.#isInterrupted(request);
    const earlier = model.calls.filter(
      ({ deliveryId, complete, generation }) =>
        !complete &&
        (isInterrupted || generation !== core) &&
        requests.get(deliveryId)?.requestId === request.requestId,
    );
    // A life can also end while it waits to ask again.
    const isLast = (call: ModelCall): boolean =>
      earlier.findLast(({ generation }) => generation === call.generation) === call;
    return earlier
      .filter((call) => !call.trouble || isLast(call) || staysAfterARetry(call))
      .map(({ heard }) => heard);
  }

  #requireSpeech(request: Request, text: string): void {
    const calls = this.#callsOf(request);
    const said = [
      ...calls.map(({ answer, aside }) => answer ?? aside ?? ""),
      ...this.#cutOffIn(request),
    ].flatMap(paragraphsOf);
    const shown = paragraphsOf(text);
    const complain = (operation: string, detail: string): never =>
      this.state.simulation.violation({
        invariant: "answer-is-what-the-model-said",
        operation,
        detail: `${request.inputs.join(" ")} gets ${JSON.stringify(text)}, ${detail}`,
      });
    const count = (list: readonly string[], item: string): number =>
      list.filter((other) => other === item).length;
    const foreign = shown.find((paragraph) => count(shown, paragraph) > count(said, paragraph));
    if (foreign !== undefined) complain("more", `which has more than ${JSON.stringify(said)}`);
    const ending = calls.at(-1);
    const owed = calls
      .filter(({ generation }) => generation === ending?.generation)
      .map(({ aside }) => aside ?? "")
      .concat(ending?.answer ?? "")
      .flatMap(paragraphsOf);
    // A life that could not store its progress leaves the next one with an older text.
    const isForgotten =
      ending?.generation !== this.state.live?.generation &&
      (ending?.generation.failedStatements.length ?? 0) > 0;
    if (isForgotten || losesItsLastAnswer(this.state, calls)) return;
    const missing = owed.find((paragraph) => !shown.includes(paragraph));
    if (missing === undefined || losesItsQuestion(this.state, request, missing)) return;
    complain("less", `but its model also said ${missing}`);
  }

  /** A user can do something about an error only when Core passes on what the provider said. */
  #requireReason(request: Request, text: string): void {
    const trouble = this.retries.lastTroubleOf(request);
    if (!trouble || !this.retries.mayFail(request) || text.includes(trouble.says)) return;
    // The run ended for another reason, which its user reads as well.
    if (this.state.parameters.redis === "outages" && text.includes(PUBLISH_FAILED)) return;
    this.state.simulation.violation({
      invariant: "failure-says-why",
      operation: trouble.name,
      detail: `${request.inputs.join(" ")} failed with "${trouble.says}", but its user reads ${JSON.stringify(text)}`,
    });
  }

  check(): void {
    const { requests, cancelled } = this.state;
    for (const request of requests.values()) {
      const { id, requestId, outcome, inputs } = request;
      if (!outcome || outcome.code || inputs.length === 0 || this.#checked.has(id)) continue;
      this.#checked.add(id);
      if (cancelled.has(requestId)) continue;
      const output = this.state.outputsOf(requestId).findLast((candidate) => candidate.id === id);
      if (!output) continue;
      if (outcome.kind === "failed") this.#requireReason(request, output.text);
      if (outcome.kind === "completed") this.#requireSpeech(request, output.text);
    }
  }

  mayFail(request: Request): boolean {
    const calls = this.#callsOf(request);
    if (failsWithoutText(calls)) return true;
    return this.state
      .outputsOf(request.requestId)
      .some(({ text }) => failsWithWhatJoined(calls, text));
  }
}

/**
 * Core takes an answer without a text for an error, unless the model has said that nobody needs one. A run also goes on
 * only once after its model has reached the limit of its output.
 */
export function failsWithoutText(calls: readonly ModelCall[]): boolean {
  const last = calls.at(-1);
  if (last?.answer !== undefined) return last.answer === "";
  return calls.filter(({ isTooLong }) => isTooLong).length > 1 && last?.isTooLong === true;
}
