import type { Generation, Simulation } from "../../engine/simulation";
import type { PromptedCall } from "./prompt";
import { EFFECT, goOn, plan, SKIP_REPLY, STEPS, type Editing, type PlannedCall } from "./plan";

/** `channel-1/message-1/tool-1/4+2` is the third call of the fourth prompt, for the first step. */
const CALL = /^(channel-\d+\/message-\d+\/tool-\d+)\/\d+/u;

/** A call that a model has asked for. */
export type AskedCall = PlannedCall & {
  readonly id: string;
  /** What the model does with it and the calls beside it. */
  readonly kind: string;
  readonly generation: Generation;
  readonly deliveryId: string;
};

/** A request for which Core has put tools together. */
export type EquippedRun = {
  readonly requestId: string;
  readonly generation: Generation;
  readonly isRestricted: boolean;
};

/** Differs between two runs of one case. */
const DIRECTORY = /[^\s"']*\/lilac-simulation-\w+/gu;
const NOTED_CHARACTERS = 160;

function stepOf(id: string): string | undefined {
  return CALL.exec(id)?.[1];
}

/** Decides what the model does in each step, and tells from a prompt which steps are done. */
export class ToolSteps {
  /** Everything that the model has asked for, by the ID of the call. */
  readonly asked = new Map<string, AskedCall>();
  readonly runs: EquippedRun[] = [];
  /** Whether the model has asked for a command in the background. */
  hasJobs = false;
  readonly #kinds = new Map<string, string>();
  readonly #noted = new Set<string>();

  constructor(
    private readonly simulation: Simulation,
    private readonly editing: Editing,
    /** The messages that the model has decided not to answer. */
    private readonly unanswered: Set<string>,
  ) {}

  /** The steps whose results are all in the prompt. The effect is not among them, as its text says that. */
  doneIn(calls: readonly PromptedCall[]): readonly string[] {
    const attempts = Map.groupBy(calls, ({ id }) => id.split("+")[0]!);
    const done = [...attempts].flatMap(([attempt, called]) => {
      const step = stepOf(attempt);
      if (!step || this.#kinds.get(step) === EFFECT) return [];
      const isDone = called.every(
        ({ output, isInterrupted }) => output !== undefined && !isInterrupted,
      );
      return isDone && !goOn(called.at(-1)!) ? [step] : [];
    });
    return [...new Set(done)];
  }

  /** Writes down what a model reads for the first time. */
  note(generation: Generation, calls: readonly PromptedCall[]): void {
    for (const { id, toolName, output = "nothing", isError } of calls) {
      if (toolName === EFFECT || this.#noted.has(`${id}: ${output}`)) continue;
      this.#noted.add(`${id}: ${output}`);
      const text = output.replace(DIRECTORY, "").slice(0, NOTED_CHARACTERS).replaceAll("\n", " ");
      generation.note(`${toolName} ${id} ${isError ? "fails" : "gives"} ${text}`);
    }
  }

  /** What the model asks for next. An interrupted step begins again with calls of their own. */
  next(
    { generation, deliveryId }: Pick<AskedCall, "generation" | "deliveryId">,
    messages: readonly string[],
    step: string,
    turn: number,
    calls: readonly PromptedCall[],
  ): readonly AskedCall[] {
    const known = this.#kinds.get(step) ?? String(this.simulation.choose(`tool:${step}`, STEPS));
    this.#kinds.set(step, known);
    const id = `${step}/${turn}`;
    const last = calls.findLast((call) => stepOf(call.id) === step && !call.isInterrupted);
    const further = last && goOn(last);
    return (further ? [further] : plan(known, this.editing)).map((make, index) => {
      const ownId = index === 0 ? id : `${id}+${index}`;
      const asked = { ...make(ownId), id: ownId, kind: known, generation, deliveryId };
      this.asked.set(ownId, asked);
      // Core also makes a job of a command that takes longer than the model waits for it.
      this.hasJobs ||= asked.toolName === "bash";
      if (asked.toolName === SKIP_REPLY) for (const name of messages) this.unanswered.add(name);
      return asked;
    });
  }
}
