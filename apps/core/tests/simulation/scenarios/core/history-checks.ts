import type { ModelCall } from "../../models/language-model";
import { limitOf } from "../../models/model-conduct";
import { TOOL } from "../../models/model-tools";
import { isInFull, type SummaryCall } from "../../models/model-summaries";
import { beganWithoutIt } from "./known-faults";
import {
  hasCutHistory,
  hasMiscountedHistory,
  isCutAtALoneResult,
  isBehindANotice,
  isTooLongByAnAnswer,
} from "./model-faults";
import type { Check, RunState } from "./state";

const RESULT = new RegExp(`^TOOL_RESULT ${TOOL} id=(\\S+):`, "gmu");

/** What a prompt has of the run that it belongs to, also after Core has put a summary in the place of the rest. */
export class HistoryChecks implements Check {
  #calls = 0;
  #summaries = 0;
  /** By run, the last prompt. */
  readonly #last = new Map<string, ModelCall>();
  /** The results that only a summary has any more. */
  readonly #summarized = new Set<string>();

  constructor(private readonly state: RunState) {}

  #complain(invariant: string, operation: string, detail: string): never {
    return this.state.simulation.violation({ invariant, operation, detail });
  }

  #requireOrder(call: ModelCall): void {
    const { inputs, defect, prompted } = call;
    if (defect !== undefined && !hasMiscountedHistory(this.state, call))
      this.#complain("prompt-is-valid", "pairs", `A prompt for ${inputs.join(" ")}: ${defect}`);
    for (const { id, toolName, output = "", isError } of prompted) {
      if (toolName !== TOOL || !output.includes(" is done")) continue;
      if (!output.includes(`${id} is done`))
        this.#complain("prompt-is-valid", "result", `${id} has the result ${output.slice(0, 80)}`);
      const run = this.state.model.tools.find(({ toolCallId }) => toolCallId === id);
      if (run && (run.isUpset ?? false) !== isError)
        this.#complain(
          "prompt-is-valid",
          "outcome",
          `${id} ${isError ? "failed" : "worked"} only in a prompt`,
        );
    }
  }

  /** The messages that a run was started for are in each of its prompts. */
  #requireRequest(call: ModelCall): void {
    const request = this.state.requests.get(call.deliveryId);
    if (request?.queue !== "prompt") return;
    const missing = request.inputs.find((name) => !call.inputs.includes(name));
    if (missing === undefined || hasCutHistory(call)) return;
    if (beganWithoutIt(this.state, request, missing)) return;
    if (isCutAtALoneResult(this.state, call) || hasMiscountedHistory(this.state, call)) return;
    this.#complain(
      "prompt-has-its-request",
      call.isCompacted ? "compacted" : "whole",
      `The prompt for ${missing} has only ${call.inputs.join(" ") || "nothing"}`,
    );
  }

  /** Whatever else a summary stands for, the newest message stays as its user wrote it. */
  #requireNewest(call: ModelCall): void {
    const { inputs, texts } = call;
    const newest = inputs.at(-1);
    if (newest === undefined || isBehindANotice(call)) return;
    if (isInFull(texts, newest)) return;
    this.#complain("prompt-has-its-request", "newest", `Only a summary has ${newest}`);
  }

  #requireProgress(call: ModelCall, key: string): void {
    const missing = this.#last.get(key)?.results.find((result) => !call.results.includes(result));
    this.#last.set(key, call);
    if (missing === undefined || hasCutHistory(call)) return;
    this.#complain(
      "prompt-keeps-its-results",
      call.isCompacted ? "compacted" : "whole",
      `A prompt for ${call.inputs.join(" ")} has lost ${missing}`,
    );
  }

  #requireRoom(call: ModelCall, before: ModelCall | undefined): void {
    const { inputs, tokens } = call;
    const { context } = limitOf(this.state.model.conduct.kind);
    if (tokens <= context || isTooLongByAnAnswer(call, before, context)) return;
    this.#complain(
      "prompt-fits-the-window",
      "model call",
      `A prompt for ${inputs.join(" ")} has ${tokens} tokens of ${context}`,
    );
  }

  /** What stands only in a summary has no place in the next one but as a part of that. */
  #requireOnce({ generation, deliveryId, transcript }: SummaryCall): void {
    const repeated = [...transcript.matchAll(RESULT)]
      .map(([, id]) => id!)
      .find((id) => this.#summarized.has(`${generation.id} ${deliveryId} ${id}`));
    if (repeated === undefined) return;
    this.#complain("history-is-compacted-once", "summary", `Core summarizes ${repeated} again`);
  }

  check(): void {
    const { calls, summaries } = this.state.model;
    for (const summary of summaries.slice(this.#summaries)) {
      this.#summaries += 1;
      this.#requireOnce(summary);
    }
    for (const call of calls.slice(this.#calls)) {
      this.#calls += 1;
      const key = `${call.generation.id} ${call.deliveryId}`;
      if (call.isCompacted) {
        const inFull = new Set(call.prompted.map(({ id }) => id));
        for (const result of call.results)
          if (!inFull.has(result)) this.#summarized.add(`${key} ${result}`);
      }
      this.#requireOrder(call);
      this.#requireRequest(call);
      this.#requireNewest(call);
      this.#requireRoom(call, this.#last.get(key));
      this.#requireProgress(call, key);
    }
  }
}
