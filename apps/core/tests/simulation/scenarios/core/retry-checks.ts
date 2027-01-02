import type { Exchange } from "../../models/model-stream";
import { MODELS, SPARE_MODEL } from "../../models/core-settings";
import type { Check, RunRequest, RunState } from "./state";

/** The AI SDK asks this often for an answer that a provider refuses, unless Core has another model to turn to. */
const SDK_TRIES = 3;
/** `agent.retry` of the configuration, by default. */
const CORE_RETRIES = 3;
const FIRST_BACKOFF_MS = 2_000;
/** What Core does between the end of a wait and its next request takes no time, but may need a second timer. */
const TOLERANCE_MS = 500;

type Run = {
  last: Exchange;
  /** How often the AI SDK has asked since Core last did. */
  sdkTries: number;
  /** How often Core has asked again in this turn. */
  coreRetries: number;
  hasTurned: boolean;
  /** A message has joined while Core waited to ask again, so its tries can count from anew. */
  isUnsure: boolean;
};

type Retry = {
  readonly by: "the AI SDK" | "Core" | "the spare model";
  readonly delay: number;
};

function backoff(retries: number): number {
  return FIRST_BACKOFF_MS * 2 ** retries;
}

/** When a run asks its model again after an error, and when it gives up. */
export class RetryChecks implements Check {
  readonly #runs = new Map<string, Run>();
  #seen = 0;

  constructor(private readonly state: RunState) {}

  /** What the policy says after the last error of a run. Undefined means that the run fails. */
  #retryOf({ last, sdkTries, coreRetries, hasTurned }: Run): Retry | undefined {
    const { trouble } = last;
    if (!trouble?.isTransient) return undefined;
    const hasSpare = this.#hasSpare(last);
    if (trouble.arrives === "as a refusal" && !hasSpare) {
      if (sdkTries >= SDK_TRIES) return undefined;
      return { by: "the AI SDK", delay: trouble.retryAfterMs ?? backoff(sdkTries - 1) };
    }
    if (coreRetries < CORE_RETRIES) {
      return { by: "Core", delay: Math.max(backoff(coreRetries), trouble.retryAfterMs ?? 0) };
    }
    return hasSpare && !hasTurned ? { by: "the spare model", delay: 0 } : undefined;
  }

  /** The model that Core asks, unless it asks for a summary. */
  #modelOf(exchange: Exchange): string | undefined {
    return "model" in exchange ? String(exchange.model) : undefined;
  }

  /** The second model is for the usual one, and not for one that a user has asked for. */
  #hasSpare(exchange: Exchange): boolean {
    const model = this.#modelOf(exchange);
    return this.state.model.conduct.kind === "spare" && !!model && model !== MODELS[1];
  }

  #complain(operation: string, detail: string): never {
    return this.state.simulation.violation({
      invariant: "retry-follows-the-policy",
      operation,
      detail,
    });
  }

  #requireRetry(run: Run, next: Exchange): void {
    const { simulation, requests } = this.state;
    const { last } = run;
    const subject = requests.get(next.deliveryId)?.inputs.join(" ") || next.deliveryId;
    const error = last.trouble!.name;
    const retry = this.#retryOf(run);
    if (!retry) this.#complain("too often", `${subject} asks again after "${error}"`);
    const waited = next.startedAt - last.endedAt!;
    const isDisturbed = simulation.disturbedUntil >= last.endedAt!;
    if (waited < retry.delay)
      this.#complain("too soon", `${retry.by} asks for ${subject} after ${waited} ms: ${error}`);
    if (waited > retry.delay + TOLERANCE_MS && !isDisturbed)
      this.#complain("too late", `${retry.by} asks for ${subject} after ${waited} ms: ${error}`);
    if (retry.by === "the spare model") run.hasTurned = true;
    this.#requireModel(run, this.#modelOf(next));
    run.sdkTries = retry.by === "the AI SDK" ? run.sdkTries + 1 : 1;
    if (retry.by === "Core") run.coreRetries += 1;
    if (retry.by === "the spare model") run.coreRetries = 0;
  }

  /** A run keeps its model until that has failed too often, and then keeps the other one. */
  #requireModel(run: Run, model: string | undefined): void {
    if (!model) return;
    if ((model === SPARE_MODEL) === run.hasTurned) return;
    this.#complain("model", `A run asks ${model}, ${run.hasTurned ? "after" : "before"} its turn`);
  }

  check(): void {
    const { exchanges } = this.state.model;
    for (const next of exchanges.slice(this.#seen)) {
      this.#seen += 1;
      const key = `${next.generation.id} ${next.deliveryId}`;
      const previous = this.#runs.get(key);
      const run = previous?.last.setup === next.setup ? previous : undefined;
      const isAgain = run?.last.trouble !== undefined;
      // Core retries the whole turn. A failure in a later chunk takes it back to the first.
      const inSummary = run !== undefined && "transcript" in run.last && "transcript" in next;
      const restartsSummary = inSummary && run.last.trouble?.arrives !== "as a refusal";
      const isUnsure =
        isAgain && (run.isUnsure || (!restartsSummary && run.last.prompt !== next.prompt));
      if (isAgain && !isUnsure) this.#requireRetry(run, next);
      this.#runs.set(key, {
        sdkTries: isAgain ? run.sdkTries : 1,
        coreRetries: isAgain || inSummary ? run.coreRetries : 0,
        hasTurned: isUnsure ? this.#modelOf(next) === SPARE_MODEL : (run?.hasTurned ?? false),
        isUnsure,
        last: next,
      });
    }
  }

  /** Whether the provider has left Core nothing but to give up. */
  mayFail({ requestId }: RunRequest): boolean {
    const { requests } = this.state;
    return [...this.#runs.values()].some(
      (run) =>
        requests.get(run.last.deliveryId)?.requestId === requestId &&
        run.last.trouble !== undefined &&
        (run.isUnsure || this.#retryOf(run) === undefined),
    );
  }

  /** The error that the last request of a run has ended with. */
  lastTroubleOf({ requestId }: RunRequest): Exchange["trouble"] {
    const { requests } = this.state;
    return [...this.#runs.values()].findLast(
      ({ last }) => requests.get(last.deliveryId)?.requestId === requestId,
    )?.last.trouble;
  }
}
