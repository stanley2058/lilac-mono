import type { DecisionValue } from "../engine/decisions";
import type { Outcome, Parameters } from "../engine/run-case";

export type RecordedDecisions = Record<string, DecisionValue>;

type JobBase = { readonly index: number; readonly scenario: string };

type Drawn = {
  readonly seed: number;
  /** Runs twice to compare. */
  readonly repeat: boolean;
  /** Conditions of failures that are known well enough. The case takes no set of them completely. */
  readonly avoid: readonly (readonly string[])[];
};

export type Job =
  | (JobBase & { readonly kind: "control"; readonly parameters: Parameters })
  | (JobBase &
      Drawn & {
        readonly kind: "seed";
        /** Take the place of what the seed draws. */
        readonly forced?: Parameters;
      })
  | (JobBase &
      Drawn & {
        readonly kind: "mutate";
        readonly parameters: Parameters;
        readonly decisions: RecordedDecisions;
      })
  | (JobBase & {
      readonly kind: "explore";
      readonly parameters: Parameters;
      readonly deviations: number;
      readonly share: { readonly index: number; readonly of: number };
    })
  | (JobBase & {
      readonly kind: "minimize";
      readonly parameters: Parameters;
      readonly decisions: RecordedDecisions;
    });

export type CaseReport = {
  readonly parameters: Parameters;
  readonly decisions: RecordedDecisions;
  readonly outcome: Outcome;
  readonly traceHash: string;
  /** Present when the case failed. */
  readonly trace?: readonly string[];
  readonly events: number;
  readonly virtualMs: number;
  readonly hostMs: number;
  readonly crashes: number;
  /** Hashes of what the case did, to tell whether it reached something new. */
  readonly features: readonly number[];
  /** The first event in which a second run of the same case differed. */
  readonly divergence?: string;
};

export type FromWorker =
  | { readonly kind: "ready" }
  | { readonly kind: "started"; readonly index: number }
  | { readonly kind: "case"; readonly index: number; readonly report: CaseReport }
  | { readonly kind: "done"; readonly index: number };

export type ToWorker = { readonly kind: "jobs"; readonly jobs: readonly Job[] };
