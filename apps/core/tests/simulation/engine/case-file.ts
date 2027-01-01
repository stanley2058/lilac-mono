import { z } from "zod";
import type { CaseResult } from "./run-case";

/** Raise it when a change to the simulator gives old decisions another meaning. */
export const SIMULATOR_VERSION = 3;

const caseFileSchema = z.strictObject({
  simulator: z.number().int(),
  scenario: z.string(),
  parameters: z.record(z.string(), z.union([z.number(), z.string()])),
  decisions: z.record(z.string(), z.union([z.number(), z.string()])),
  /** What the original build did. */
  observed: z.strictObject({
    revision: z.string(),
    violation: z
      .strictObject({ invariant: z.string(), operation: z.string(), detail: z.string() })
      .nullable(),
    traceHash: z.string(),
    trace: z.array(z.string()).optional(),
  }),
});

export type CaseFile = z.output<typeof caseFileSchema>;

export async function readCase(file: string): Promise<CaseFile> {
  const parsed = caseFileSchema.parse(await Bun.file(file).json());
  if (parsed.simulator !== SIMULATOR_VERSION) {
    throw new Error(
      `${file} was written by simulator version ${parsed.simulator}. This is version ${SIMULATOR_VERSION}.`,
    );
  }
  return parsed;
}

export function caseFile(
  input: Pick<CaseFile, "scenario" | "parameters"> & { readonly revision: string },
  result: CaseResult,
): CaseFile {
  return {
    simulator: SIMULATOR_VERSION,
    scenario: input.scenario,
    parameters: input.parameters,
    decisions: result.decisions,
    observed: {
      revision: input.revision,
      violation: result.outcome.kind === "violation" ? result.outcome.violation : null,
      traceHash: result.traceHash,
      trace: [...result.trace],
    },
  };
}
