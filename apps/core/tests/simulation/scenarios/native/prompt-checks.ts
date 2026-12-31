import { isToldToContinue } from "../../models/model-speech";
import type { ModelCall } from "../../models/language-model";
import { namesIn } from "../../models/language-model";
import type { StoredInput } from "../../models/native-history";
import { hasCutHistory } from "../core/model-faults";
import type { Check } from "../core/state";
import {
  hasFailedAgain,
  hasLostOutput,
  isBeforeSetClock,
  isForgottenSteer,
  isLostSteer,
  isRepeatedByOrder,
  isReplacedSteer,
  withoutUnshownText,
} from "./known-faults";
import type { AgentAnswers } from "./answers";
import type { NativeState, Request } from "./state";

/** What the conversation had when a request was made of it. */
type Earlier = { readonly name: string; readonly answer: string; readonly requestId: string };

/** A prompt has the conversation as its user sees it: all of that, and nothing that is gone. */
export class PromptChecks implements Check {
  #calls = 0;
  /** By the ID of the delivery. */
  readonly #earlier = new Map<string, readonly Earlier[]>();

  constructor(
    private readonly state: NativeState,
    private readonly answers: Pick<AgentAnswers, "saidIn">,
    /** Whether something besides a message can give the model a reason to speak. */
    private readonly hasNews: (call: ModelCall) => boolean,
  ) {}

  #violation(invariant: string, call: ModelCall, detail: string): never {
    return this.state.simulation.violation({
      invariant,
      operation: this.state.requests.get(call.deliveryId)?.queue ?? "model call",
      detail: `A prompt for ${call.inputs.join(" ") || "nothing"} ${detail}`,
    });
  }

  #inputNamed(name: string): StoredInput | undefined {
    return this.state.history.inputs.find(({ text }) => namesIn(text).includes(name));
  }

  /** The messages with a whole answer, and that. */
  #earlierThan(request: Request): readonly Earlier[] {
    const { history } = this.state;
    const own = this.state.inputOf(request);
    if (!own) return [];
    const turns = history.latest(own.threadId).turns.filter(({ state }) => state === "complete");
    const answers = new Map(turns.map(({ id, answer }) => [id, answer]));
    return (
      history.inputs
        .filter(({ threadId }) => threadId === own.threadId)
        // A message can join a turn whose run ends without it, and then gets a turn of its own.
        .filter(({ completedAt, state }) => completedAt !== undefined && state !== "canceled")
        .filter(({ turnId }) => answers.has(turnId ?? ""))
        .flatMap(({ text, turnId, mode, requestId, runId }) =>
          namesIn(text).map((name) => ({
            name,
            answer: answers.get(turnId!)!,
            requestId: mode === "steer" ? runId! : requestId,
          })),
        )
    );
  }

  #requireOneConversation(call: ModelCall, own: StoredInput): void {
    for (const name of call.inputs) {
      const other = this.#inputNamed(name);
      if (!other || other.threadId === own.threadId) continue;
      this.#violation("sessions-are-separate", call, `has ${name} of another conversation`);
    }
  }

  #requireNoRepetition(call: ModelCall): void {
    for (const seen of [call.inputs, call.results]) {
      const repeated = seen.find((item, index) => seen.indexOf(item) !== index);
      if (repeated === undefined) continue;
      if (isRepeatedByOrder(this.state, repeated.split("/")[0]!)) continue;
      this.#violation("prompt-has-no-repetition", call, `has ${repeated} twice`);
    }
  }

  #requireOneRun(call: ModelCall): void {
    const { requests, model } = this.state;
    const own = requests.get(call.deliveryId);
    if (!own || !call.open) return;
    const other = model.calls.find((candidate) => {
      const request = requests.get(candidate.deliveryId);
      return (
        candidate !== call &&
        candidate.open &&
        candidate.generation === call.generation &&
        request?.channel === own.channel
      );
    });
    if (other) this.#violation("one-run-for-each-session", call, "comes beside another one");
  }

  /** What a rewind took away, or a user took out of the queue, is in no later prompt. */
  #requireNothingGone(call: ModelCall, own: StoredInput): void {
    const { history } = this.state;
    for (const name of call.inputs) {
      const input = this.#inputNamed(name);
      if (!input) continue;
      const discardedIn = history.discarded.get(input.turnId ?? "") ?? Number.POSITIVE_INFINITY;
      if (discardedIn <= own.historyGeneration)
        this.#violation("prompt-has-no-discarded-turn", call, `has ${name}, which is discarded`);
      if (input.state === "canceled" && input.turnId === undefined && input.id !== own.id)
        this.#violation("prompt-has-no-removed-message", call, `has ${name}, which is removed`);
    }
  }

  #requireConversation(call: ModelCall, request: Request): void {
    if (hasCutHistory(call)) return;
    const said = call.answers.join("");
    for (const { name, answer, requestId } of this.#earlier.get(request.id) ?? []) {
      if (isForgottenSteer(this.state, name) || isBeforeSetClock(this.state, name)) continue;
      if (isLostSteer(this.state, name) || isReplacedSteer(this.state, name)) continue;
      if (!call.inputs.includes(name))
        this.#violation("prompt-has-the-conversation", call, `lacks ${name}`);
      if (call.isCompacted || call.isShortened || hasLostOutput(this.state, requestId)) continue;
      if (hasFailedAgain(this.state, requestId)) continue;
      if (this.answers.saidIn(requestId, answer).some((text) => said.includes(text))) continue;
      this.#violation("prompt-has-the-conversation", call, `lacks the answer to ${name}`);
    }
  }

  /** Core has the answer already, for example from before a restart. */
  #requireQuestion(call: ModelCall): void {
    // A message that Core writes itself, for example about a job, is a reason to speak too.
    if (this.state.requests.get(call.deliveryId)?.inputs.length === 0) return;
    if (call.inputs.length === 0 || this.hasNews(call) || isToldToContinue(call.texts)) return;
    // The model has said it to its end. A text without an end is one to go on with, also when only the end is missing.
    const shown = call.answers.join("");
    const cutOff = new Set(
      this.state.model.calls
        .filter(({ deliveryId, complete }) => deliveryId === call.deliveryId && !complete)
        .map(({ answer }) => answer),
    );
    const said = this.state.model.calls.flatMap(({ complete, isTooLong, answer }) =>
      complete && !isTooLong && answer && !cutOff.has(answer) && shown.includes(answer)
        ? [answer]
        : [],
    );
    const isAnswered = (name: string): boolean =>
      call.answered.has(name) && said.some((answer) => namesIn(answer).includes(name));
    if (!call.inputs.every(isAnswered)) return;
    this.#violation("answer-is-written-once", call, "has an answer to each of them");
  }

  check(): void {
    const { requests, model } = this.state;
    for (const request of requests.values())
      if (!this.#earlier.has(request.id)) this.#earlier.set(request.id, this.#earlierThan(request));
    for (const call of model.calls.slice(this.#calls)) {
      this.#calls += 1;
      const request = this.state.requests.get(call.deliveryId);
      const own = request && this.state.inputOf(request);
      this.#requireNoRepetition(call);
      this.#requireOneRun(call);
      this.#requireQuestion(call);
      if (!own) continue;
      this.#requireOneConversation(call, own);
      this.#requireNothingGone(call, own);
      this.#requireConversation(call, request);
    }
  }
}
