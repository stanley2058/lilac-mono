import type { ToolSet } from "ai";
import type { Simulation } from "../../engine/simulation";
import type { Act, ModelCall, ModelExtension, Prompt, UsualAct } from "../language-model";
import { EFFECT, type Editing } from "./plan";
import { callsIn, type PromptedCall } from "./prompt";
import { ToolSteps, type AskedCall } from "./steps";

/** `formatJobWakeText` in job-events.ts begins with this. */
const WAKE = "Background job update:";
const ENDED_JOB = /"jobId":"(job_\w+)"/gu;

/** What a prompt says of the tools that the model has used. */
export type ToolPrompt = {
  readonly call: ModelCall;
  readonly calls: readonly PromptedCall[];
  readonly defect: string | undefined;
  /** The background jobs whose end it reports. */
  readonly endedJobs: readonly string[];
};

/** A model that uses the tools of Core where another one uses the tool that only has an effect. */
export class ToolAgent implements ModelExtension {
  readonly prompts: ToolPrompt[] = [];
  readonly steps: ToolSteps;

  constructor(
    simulation: Simulation,
    editing: Editing,
    unanswered: Set<string>,
    /** Hears of each job that the model starts and waits for. */
    private readonly onJob: (job: AskedCall, deliveryId: string) => void,
  ) {
    this.steps = new ToolSteps(simulation, editing, unanswered);
  }

  /** The runner has the tools of Core already. */
  tools(): ToolSet {
    return {};
  }

  doneIn(prompt: Prompt): readonly string[] {
    return this.steps.doneIn(callsIn(prompt).calls);
  }

  act(call: ModelCall, prompt: Prompt, usual: UsualAct): Act {
    const { generation, deliveryId, inputs, answered, texts } = call;
    const { calls, defect } = callsIn(prompt);
    const endedJobs = texts.flatMap((text) =>
      [...text.matchAll(ENDED_JOB)].map((match) => match[1]!),
    );
    this.prompts.push({ call, calls, defect, endedJobs });
    this.steps.note(generation, calls);
    if ("toolCallId" in usual && usual.toolName === EFFECT) {
      const asked = this.steps.next(
        call,
        inputs.filter((name) => !answered.has(name)),
        usual.toolCallId.slice(0, usual.toolCallId.lastIndexOf("/")),
        Number(usual.toolCallId.slice(usual.toolCallId.lastIndexOf("/") + 1)),
        calls,
      );
      for (const job of asked) if (job.kind === "starts-a-job") this.onJob(job, deliveryId);
      return {
        calls: asked.map(({ id, toolName, input }) => ({ toolCallId: id, toolName, input })),
      };
    }
    const isAsked = inputs.some((name) => !answered.has(name));
    if (!isAsked && texts.some((text) => text.startsWith(WAKE)))
      return { answer: "heard of a job" };
    return usual;
  }
}
