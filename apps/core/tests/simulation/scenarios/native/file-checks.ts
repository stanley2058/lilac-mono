import { fileFor, namesIn } from "../../models/language-model";
import type { HistoryTurn } from "../../models/native-history";
import type { Check } from "../core/state";
import { hasLostOutput } from "./losses";
import type { NativeState } from "./state";

/** A file that the agent was told to send is in its answer, and not more often than it has tried. */
export class FileChecks implements Check {
  constructor(private readonly state: NativeState) {}

  check(): void {
    const { model, history } = this.state;
    if (model.begunFiles.length === 0) return;
    for (const { text, threadId, turnId, runId, requestId } of history.inputs) {
      if (turnId === undefined || history.thread(threadId).deleted) continue;
      const turn = history.latest(threadId).turns.find(({ id }) => id === turnId);
      if (!turn) continue;
      for (const name of namesIn(text)) this.#requireFile(fileFor(name), turn, runId ?? requestId);
    }
  }

  #requireFile(file: string, turn: HistoryTurn, requestId: string): void {
    const { model, simulation } = this.state;
    const tries = model.begunFiles.filter((begun) => begun === file).length;
    const count = turn.files.filter((sent) => sent === file).length;
    // Recovery rolls back a file when the tool call never reached its checkpoint.
    const sent = model.filesInPlace.get(file);
    const interrupted =
      sent &&
      model.calls.some(({ prompted }) =>
        prompted.some(({ id, isInterrupted }) => id === sent && isInterrupted),
      );
    // An agent that has said nothing does what it was told once it is asked again, for the answer to that.
    const isMissing =
      count === 0 &&
      turn.state === "complete" &&
      turn.answer !== "" &&
      sent !== undefined &&
      !interrupted &&
      !hasLostOutput(this.state, requestId);
    if (count <= tries && !isMissing) return;
    simulation.violation({
      invariant: "file-is-in-its-answer",
      operation: isMissing ? "missing" : "twice",
      detail: `Turn ${turn.position} is ${turn.state} and has ${file} ${count} times, which its agent has sent in ${tries} tries`,
    });
  }
}
