import type { Domain } from "../../engine/decisions";
import type { Maker } from "./plan";
import type { PromptedCall } from "./prompt";

/** What the model asks for once it has the results of the stages before. Nothing ends the step. */
export type Stage = (done: readonly PromptedCall[]) => readonly Maker[];
export type Script = readonly Stage[];

/** The tools that the model of a case works with. A case with one kit keeps its meaning when another one changes. */
export type Kit = {
  /** What a step can be. The names without a script are those of `plan.ts`. */
  readonly steps: Domain;
  readonly scripts: Readonly<Record<string, Script>>;
};

/** Each of these also uses what belongs to every case, so that its tools run beside others. */
export function kitOf(scripts: Kit["scripts"], others: readonly string[] = []): Kit {
  const kinds = Object.keys(scripts);
  return { scripts, steps: ["effect", ...kinds, ...kinds, ...others] as unknown as Domain };
}

/** The last result of a script, which is the one that its next stage goes on from. */
export const last = (done: readonly PromptedCall[]): PromptedCall => done.at(-1)!;

/** The attempts of a step whose results are all there. A stage that was interrupted is asked for again. */
export function finishedStages(calls: readonly PromptedCall[]): readonly PromptedCall[][] {
  return [...Map.groupBy(calls, ({ id }) => id.split("+")[0]!).values()].filter((stage) =>
    stage.every(({ output, isInterrupted }) => output !== undefined && !isInterrupted),
  );
}
