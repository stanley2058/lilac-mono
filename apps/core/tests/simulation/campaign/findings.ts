import { caseFile } from "../engine/case-file";
import { conditionOf, decisionKind } from "../engine/decisions";
import type { Outcome } from "../engine/run-case";
import type { CaseReport, RecordedDecisions } from "./protocol";
import type { CampaignState, CampaignStore, Finding, Variant } from "./state";

const VARIANTS_PER_FINDING = 12;
/** More than this many kinds of unreduced cases say more about their other faults than about the failure. */
const EXAMINED_PER_FINDING = 40;

export type Failure = {
  readonly scenario: string;
  readonly key: string;
  readonly kind: Finding["kind"];
  readonly detail: string;
  readonly report?: CaseReport;
  /** Of the case as it ran, see `causeOf`. */
  readonly cause?: string;
};

export function failureOf(scenario: string, report: CaseReport): Failure | undefined {
  if (report.divergence) {
    const detail = report.divergence;
    return {
      scenario,
      key: `${scenario}/nondeterministic`,
      kind: "nondeterministic",
      detail,
      report,
    };
  }
  const { outcome } = report;
  if (outcome.kind === "passed") return undefined;
  return {
    scenario,
    key: `${scenario}/${outcomeKey(outcome)}`,
    kind: outcome.kind,
    detail: detailOf(outcome),
    report,
  };
}

function outcomeKey(outcome: Exclude<Outcome, { kind: "passed" }>): string {
  if (outcome.kind === "violation") {
    return `${outcome.violation.invariant}/${outcome.violation.operation}`;
  }
  return `${outcome.kind}/${withoutNumbers(outcome.detail.split("\n", 1)[0]!).slice(0, 120)}`;
}

function detailOf(outcome: Exclude<Outcome, { kind: "passed" }>): string {
  return outcome.kind === "violation" ? outcome.violation.detail : outcome.detail;
}

function withoutNumbers(text: string): string {
  return text.replace(/~?\d+/gu, "");
}

export function conditionsOf(decisions: RecordedDecisions): string[] {
  const conditions = Object.entries(decisions)
    .filter(([key]) => decisionKind(key) !== "order")
    .map(([key, value]) => conditionOf(key, value));
  return [...new Set(conditions)].toSorted();
}

/** The known variant whose conditions all occur in this case, if there is one. */
export function matchingVariant(
  finding: Finding,
  decisions: RecordedDecisions,
): Variant | undefined {
  const conditions = new Set(conditionsOf(decisions));
  return finding.variants.find((variant) =>
    variant.conditions.every((condition) => conditions.has(condition)),
  );
}

/** Finds or adds the group of a failure. IDs follow the order of the cases, not of their completion. */
export function findingFor(state: CampaignState, failure: Failure): Finding {
  const existing = state.findings.find((finding) => finding.key === failure.key);
  if (existing) return existing;
  const finding: Finding = {
    id: `F-${String(state.findings.length + 1).padStart(4, "0")}`,
    key: failure.key,
    kind: failure.kind,
    scenario: failure.scenario,
    detail: failure.detail,
    occurrences: 0,
    variants: [],
    examined: [],
    triage: triageOf(failure.kind),
    confirmed: false,
  };
  state.findings.push(finding);
  return finding;
}

function triageOf(kind: Finding["kind"]): Finding["triage"] {
  if (kind === "defect" || kind === "nondeterministic") return "harness";
  return kind === "host" ? "infrastructure" : "awaiting investigation";
}

/** Whether something else than before can have caused the failure, although the same check failed. */
export function isUnexamined({ examined = [] }: Finding, { cause }: Failure): boolean {
  if (cause === undefined || examined.includes(cause)) return false;
  return examined.length < EXAMINED_PER_FINDING;
}

export function wantsVariant(finding: Finding): boolean {
  return finding.variants.length < VARIANTS_PER_FINDING;
}

/** How many causes the smallest examples of a finding point to. */
export function causesOf(finding: Finding): readonly string[] {
  return [...new Set(finding.variants.flatMap(({ cause }) => cause ?? []))].toSorted();
}

export async function addVariant(input: {
  readonly store: CampaignStore;
  readonly revision: string;
  readonly finding: Finding;
  readonly original: CaseReport;
  readonly smallest: CaseReport;
  /** Of the smallest case. */
  readonly cause: string;
}): Promise<void> {
  const { store, revision, finding, original, smallest, cause } = input;
  const conditions = conditionsOf(smallest.decisions);
  const isKnown = finding.variants.some(
    (variant) => variant.conditions.join() === conditions.join() && variant.cause === cause,
  );
  if (isKnown) return;
  const name = String(finding.variants.length + 1).padStart(2, "0");
  const save = (report: CaseReport, file: string) =>
    store.saveCase(
      finding.id,
      file,
      caseFile(
        { scenario: finding.scenario, parameters: report.parameters, revision },
        { ...report, trace: report.trace ?? [], points: [], reported: [] },
      ),
    );
  finding.variants.push({
    conditions,
    cause,
    occurrences: 0,
    originalFile: await save(original, `${name}.original.json`),
    file: await save(smallest, `${name}.json`),
    originalDecisions: Object.keys(original.decisions).length,
    originalEvents: original.events,
    decisions: Object.keys(smallest.decisions).length,
    replayMs: Math.round(smallest.hostMs),
  });
}
