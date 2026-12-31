import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { Domain } from "../engine/decisions";
import type { Generation, Simulation } from "../engine/simulation";
import type { Act, ModelCall, ModelExtension, Prompt, UsualAct } from "./language-model";
import { EFFECT } from "./tools/plan";
import { callsIn } from "./tools/prompt";

const CHORE = "chore";
const CHORE_MS = 20_000;
/** Together they take longer than a stop may take, whatever holds that up. */
const CHORES = 6;
/** How many steps an agent does. One with chores works for so long that people stop its run while it works. */
const STEPS: Domain = [0, 1, 2, "chores"];

/** The agents of workflow runs. They do some steps before they answer, so that a run can end or pause between them. */
export class RunAgents implements ModelExtension {
  readonly #names = new Map<string, string>();
  readonly #steps = new Map<string, readonly string[]>();
  #calls = 0;

  constructor(
    private readonly simulation: Simulation,
    private readonly model: { busyUntil: number },
    /** The request of the agent. It stays the same when Core starts it again. */
    private readonly requestOf: (deliveryId: string) => string | undefined,
  ) {}

  tools(generation: Generation): ToolSet {
    return {
      [CHORE]: tool({
        description: "Takes a while",
        inputSchema: z.object({}),
        execute: async (_input, { abortSignal, toolCallId }) => {
          await this.#wait(generation, toolCallId, abortSignal);
          return `${toolCallId} is over`;
        },
      }),
    };
  }

  act({ deliveryId }: ModelCall, prompt: Prompt, usual: UsualAct): Act {
    const request = this.requestOf(deliveryId);
    if (!request?.startsWith("wfr:")) return usual;
    const done = callsIn(prompt)
      .calls.filter(({ output, isInterrupted }) => output !== undefined && !isInterrupted)
      .map(({ id }) => id.slice(0, id.lastIndexOf("/")));
    const step = this.#stepsOf(request).find((candidate) => !done.includes(candidate));
    if (!step) return usual;
    this.#calls += 1;
    const toolName = step.includes(CHORE) ? CHORE : EFFECT;
    return { toolCallId: `${step}/${this.#calls}`, toolName, input: {} };
  }

  #stepsOf(request: string): readonly string[] {
    const name = this.#names.get(request) ?? `agent-${this.#names.size + 1}`;
    this.#names.set(request, name);
    const known = this.#steps.get(name);
    if (known) return known;
    const works = this.simulation.choose(`works:${name}`, STEPS);
    const [length, kind] = works === "chores" ? [CHORES, CHORE] : [Number(works), "step"];
    const steps = Array.from({ length }, (_, index) => `${name}/${kind}-${index + 1}`);
    this.#steps.set(name, steps);
    return steps;
  }

  async #wait(generation: Generation, name: string, signal?: AbortSignal): Promise<void> {
    this.model.busyUntil = Math.max(this.model.busyUntil, this.simulation.now + CHORE_MS);
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = generation.after(`${name} takes a while`, CHORE_MS, resolve);
    const abort = (): void => {
      timer.cancel();
      resolve();
    };
    signal?.addEventListener("abort", abort, { once: true });
    await promise;
    signal?.removeEventListener("abort", abort);
  }
}
