import type { Simulation } from "../../engine/simulation";
import type { AgentLedger, WorkingAgent } from "../../models/workflow-agents";
import type { SandboxFaults } from "../../models/workflow-sandbox-faults";
import type { WorkflowProduction } from "../../production";
import type { Hearing } from "./hearing";
import { KNOWN_FAULTS } from "./known-faults";
import { agentLimits, markOf, StepFailed, type Plan } from "./plans";
import { unfinished, type TriggerRules } from "./schedule";
import { isOpen, TERMINAL, type RunRow, type StepRow, type WorkflowTables } from "./tables";

/** From the moment when the store ends or pauses a run until its agents must have heard of it. */
const STOP_MS = 5_000;
/** How the store reports a statement that failed. */
const STORE_FAILED = "Durable workflow SQLite operation failed";
const BLOB_FAILED = /^Workflow artifact \S+ failed$/u;
/** What an upload ends with when its storage, its process or its host has stood still for too long. */
const UPLOAD_EXPIRED = "Workflow artifact staging expired before publication";
const OPERATION_LEFT_OPEN = "Workflow returned with outstanding unawaited host operations";
const NEEDS_RECONCILIATION = /manual reconciliation/iu;

type Evaluation =
  | { readonly kind: "returned"; readonly value: unknown }
  | { readonly kind: "failed"; readonly details: ReadonlySet<string> }
  | { readonly kind: "missing"; readonly prompt: string };

class StepMissing extends Error {}

type Input = {
  readonly simulation: Simulation;
  readonly production: Pick<WorkflowProduction, "definition">;
  readonly tables: WorkflowTables;
  readonly ledger: AgentLedger;
  readonly hearing: Hearing;
  readonly sandboxes: SandboxFaults;
  readonly triggers: TriggerRules;
  readonly plan: Plan;
  readonly maxActiveRuns: number;
  readonly blobFailures: () => number;
  /** The versions of the definition that a start or a trigger can have read. */
  readonly versionsFor: (origin: string) => ReadonlySet<number>;
  readonly cancelledByUser: ReadonlySet<string>;
  /** Whether a wait for a reply can have ended with one, and without one. */
  readonly possibleReplies: (runId: string) => ReadonlySet<boolean>;
};

/** Compares each run with what its agents did, what users asked for, and its plan. */
export class RunRules {
  readonly ended = new Map<string, string>();
  readonly #names = new Map<string, string>();
  readonly #owners = new Map<string, string>();
  readonly #states = new Map<string, { readonly state: string; readonly since: number }>();
  /** The times between which a run was not running, although it had begun. */
  readonly #breaks = new Map<string, Array<{ readonly from: number; to: number }>>();
  readonly #excused = new Set<string>();
  #failedBySandbox = 0;

  constructor(private readonly input: Input) {}

  nameOf(runId: string): string {
    return this.#names.get(runId) ?? runId;
  }

  stateOf(runId: string): string | undefined {
    return this.input.tables.runs().find(({ id }) => id === runId)?.state;
  }

  /** When the run entered the state that it is in. */
  sinceOf(runId: string): number {
    return this.#states.get(runId)?.since ?? 0;
  }

  /** Whether the run waited or stood still at that time, after it had begun. */
  hadBreakAt(runId: string, time: number): boolean {
    return (this.#breaks.get(runId) ?? []).some(({ from, to }) => from <= time && time <= to);
  }

  /** The value that a user reads must be the one that the plan returns. */
  requireValue(runId: string, value: unknown): void {
    const run = this.input.tables.runs().find(({ id }) => id === runId)!;
    const evaluation = this.#evaluate(run, this.input.tables.stepsOf(runId));
    if (evaluation.kind === "returned" && Bun.deepEquals(value, evaluation.value)) return;
    const read = JSON.stringify(value).slice(0, 200);
    this.#broken(
      "run-result",
      "readWorkflowValueArtifact",
      `${this.nameOf(runId)} reads as ${read}`,
    );
  }

  observe(runs: readonly RunRow[]): void {
    const active = runs.filter(unfinished).length;
    if (active > this.input.maxActiveRuns)
      this.#broken("run-slots", "createInvocation", `${active} runs are active at once`);
    for (const run of runs) {
      if (!this.#names.has(run.id)) this.#identify(run);
      if (run.state === "paused") this.#requireReason(run);
      const before = this.#states.get(run.id)?.state;
      if (before === run.state) continue;
      this.#noteBreak(run, before);
      this.#states.set(run.id, { state: run.state, since: this.input.simulation.now });
      this.#changed(run);
    }
  }

  #noteBreak(run: RunRow, before: string | undefined): void {
    const now = this.input.simulation.wallOf("core");
    const breaks = this.#breaks.get(run.id) ?? [];
    if (before === "running") breaks.push({ from: now, to: Infinity });
    if (run.state === "running" && breaks.length > 0) breaks.at(-1)!.to = now;
    this.#breaks.set(run.id, breaks);
  }

  /** Each start and each fire has one run. The repeat of a start makes another one after an edit only. */
  #identify(run: RunRow): void {
    const version = this.input.tables.versionOf(run.revisionId);
    const fired = this.input.triggers.runs.get(run.id);
    if (run.origin.startsWith("trigger") && !fired)
      this.#broken("fire-makes-one-run", "fireClaimedTrigger", `${run.origin} made an extra run`);
    const owner = fired ?? `${run.origin} of version ${version}`;
    if (this.#owners.has(owner))
      this.#broken("start-makes-one-run", "createInvocation", `${owner} made a second run`);
    if (!this.input.versionsFor(run.origin).has(version))
      this.#broken("run-keeps-its-version", "createInvocation", `${owner} was never current`);
    const name = fired ?? run.origin.replace("start", "run");
    this.#owners.set(owner, run.id);
    this.#names.set(run.id, this.#isTaken(name) ? `${name} v${version}` : name);
    this.input.simulation.note(`${this.nameOf(run.id)} exists with version ${version}`);
  }

  #isTaken(name: string): boolean {
    return [...this.#names.values()].includes(name);
  }

  #changed(run: RunRow): void {
    const name = this.nameOf(run.id);
    const before = this.ended.get(run.id);
    if (before !== undefined)
      this.#broken(
        "run-end-is-final",
        "workflow_runs",
        `${name} went from ${before} to ${run.state}`,
      );
    if (!TERMINAL.has(run.state)) return;
    this.ended.set(run.id, run.state);
    this.input.simulation.note(`${name} ended: ${run.state} ${run.detail ?? ""}`);
    const steps = this.input.tables.stepsOf(run.id);
    const open = steps.find(isOpen);
    if (open)
      this.#broken("ended-run-has-no-open-step", "terminalizeRun", `${name} left ${labelOf(open)}`);
    if (run.state === "cancelled") return this.#requireUser(run);
    for (const step of steps) if (step.kind === "agent") this.#requireStep(name, step);
    this.#requireResult(run, steps);
  }

  #requireUser(run: RunRow): void {
    if (this.input.cancelledByUser.has(run.id)) return;
    this.#broken(
      "only-users-cancel",
      "cancelRunAndChildren",
      `${this.nameOf(run.id)} is cancelled`,
    );
  }

  /** A step ends as its agent did. */
  #requireStep(name: string, step: StepRow): void {
    const { ledger, production } = this.input;
    const receipt = ledger.receipts.get(step.requestId ?? "");
    const broken = (what: string): never =>
      this.#broken(
        "step-ends-as-its-agent",
        "terminalizeOperation",
        `${name}: ${labelOf(step)} ${what}`,
      );
    switch (step.state) {
      case "succeeded": {
        if (receipt?.state !== "resolved") return broken("has no answer from its agent");
        const artifact = production.definition.canonicalJsonSha256(receipt.output);
        const stored = step.artifact === null ? step.output : step.artifact.includes(artifact);
        if (stored !== true && stored !== JSON.stringify(receipt.output))
          broken("does not have the answer of its agent");
        return;
      }
      case "failed":
        if (this.#endsWithDatabase(step.error) || this.#endsWithBlobs(step.error, step.runId))
          return;
        if (receipt?.state !== "failed" || receipt.detail !== step.error)
          broken(`failed with ${step.error}, but its agent did not`);
        return;
      case "timed_out":
        if (!this.#wasIdle(step)) broken("timed out without an idle agent");
        return;
      default:
    }
  }

  #requireResult(run: RunRow, steps: readonly StepRow[]): void {
    const name = this.nameOf(run.id);
    const evaluation = this.#evaluate(run, steps);
    if (run.state === "failed") return this.#requireFailure(run, evaluation);
    if (evaluation.kind !== "returned")
      return this.#broken(
        "run-result",
        "terminalizeRun",
        `${name} succeeded, but ${told(evaluation)}`,
      );
    const expected = JSON.stringify(evaluation.value);
    const artifact = this.input.production.definition.canonicalJsonSha256(
      evaluation.value as Parameters<WorkflowProduction["definition"]["canonicalJsonSha256"]>[0],
    );
    if (run.artifact === null ? run.result === expected : run.artifact.includes(artifact)) return;
    this.#broken(
      "run-result",
      "terminalizeRun",
      `${name} returned ${run.result} instead of ${expected}`,
    );
  }

  #requireFailure(run: RunRow, evaluation: Evaluation): void {
    if (evaluation.kind === "failed" && evaluation.details.has(run.detail ?? "")) return;
    if (this.#endsWithDatabase(run.detail) || this.#endsWithBlobs(run.detail, run.id)) return;
    this.#failedBySandbox += 1;
    const { deaths } = this.input.sandboxes;
    const lost = /sandbox/iu.test(run.detail ?? "");
    if (lost && this.#failedBySandbox <= deaths.length) return;
    this.input.simulation.violation({
      invariant: "run-does-not-fail",
      operation: (run.detail ?? "").replace(/[\d:].*$/u, "").trim(),
      detail: `${this.nameOf(run.id)} failed, but ${told(evaluation)}: ${run.detail}`,
    });
  }

  /**
   * A run may end with an error of its database. A plan that catches everything hides that error, and then the run
   * ends because the operation that was not stored is still open.
   */
  #endsWithDatabase(error: string | null): boolean {
    const { databaseErrors } = this.input.simulation;
    if (databaseErrors.size === 0) return false;
    return (
      databaseErrors.has(error ?? "") ||
      error === STORE_FAILED ||
      (this.input.plan.catches === true && error === OPERATION_LEFT_OPEN)
    );
  }

  #endsWithBlobs(error: string | null, runId: string): boolean {
    const { simulation, blobFailures } = this.input;
    const failed = BLOB_FAILED.test(error ?? "") && blobFailures() > 0;
    const expired =
      error === UPLOAD_EXPIRED && simulation.disturbedUntil > Number.NEGATIVE_INFINITY;
    if (!failed && !expired) return false;
    if (!KNOWN_FAULTS.has("failed-blob-request-ends-run")) return false;
    this.#excuse("failed-blob-request-ends-run", runId);
    return true;
  }

  #evaluate(run: RunRow, steps: readonly StepRow[]): Evaluation {
    const { plan, tables, ledger, possibleReplies } = this.input;
    const agents = steps.filter(({ kind }) => kind === "agent");
    const total = `Workflow agent total exceeds ${agentLimits(plan).maxTotal}`;
    const agent = (prompt: string): string => {
      const step = agents.find((candidate) => candidate.prompt === prompt);
      if (!step && agents.length >= agentLimits(plan).maxTotal) throw new StepFailed(total);
      if (!step || (step.state === "cancelled" && !this.#wasIdle(step)))
        throw new StepMissing(prompt);
      if (step.state !== "succeeded") throw new StepFailed(step.error ?? step.state);
      return ledger.receipts.get(step.requestId!)!.output!;
    };
    const reply = (): void => {
      const wait = steps.find(({ kind }) => kind === "wait");
      if (!wait || wait.state === "cancelled") throw new StepMissing("a reply");
      const answered = wait.state === "succeeded";
      if (!possibleReplies(run.id).has(answered))
        this.#broken(
          "reply-counts",
          "decideAdapterReply",
          `${this.nameOf(run.id)} ${answered ? "got a reply that nobody sent in time" : "missed a reply that came in time"}`,
        );
      if (!answered) throw new StepFailed("Reply wait timed out");
    };
    try {
      const value = plan.outcome({ agent, reply }, markOf(tables.versionOf(run.revisionId)));
      return { kind: "returned", value };
    } catch (error) {
      if (error instanceof StepMissing) return { kind: "missing", prompt: error.message };
      if (!(error instanceof StepFailed)) throw error;
      // Of agents that work at once, any one that fails can be the first.
      const others = agents.flatMap((step) =>
        step.state === "succeeded" ? [] : [step.error ?? ""],
      );
      return { kind: "failed", details: new Set([error.message, ...others]) };
    }
  }

  /** The engine can end between the interrupt of an idle agent and its end, and then finds a cancelled one. */
  #wasIdle(step: StepRow): boolean {
    return this.input.hearing.idle.has(step.requestId ?? "");
  }

  /** A run stops for a person only when the engine cannot know what an agent has done. */
  #requireReason(run: RunRow): void {
    if (!NEEDS_RECONCILIATION.test(run.detail ?? "")) return;
    for (const step of this.input.tables.stepsOf(run.id)) this.#requireUnknownEnd(run.id, step);
  }

  #requireUnknownEnd(runId: string, step: StepRow): void {
    if (step.state !== "blocked" || !NEEDS_RECONCILIATION.test(step.error ?? "")) return;
    const { ledger, hearing } = this.input;
    const requestId = step.requestId ?? "";
    if (ledger.unexplained.has(requestId) || hearing.idle.has(requestId)) return;
    const stopped = ledger.receipts.get(requestId)?.state === "cancelled";
    if (stopped && KNOWN_FAULTS.has("pause-refuses-resume")) {
      return this.#excuse("pause-refuses-resume", runId);
    }
    this.#broken(
      "paused-run-can-resume",
      "getManualReconciliationDetail",
      `${this.nameOf(runId)} needs a person, although ${labelOf(step)} ${stopped ? "was only paused" : "is clear"}`,
    );
  }

  /** What has to hold as time passes. `since` is when nothing kept messages from arriving any more. */
  requireAgents(undisturbedSince: number | undefined): void {
    const { ledger, simulation } = this.input;
    const working = [...ledger.working.values()].filter(({ by }) => by.alive);
    for (const runId of new Set(working.map(({ work }) => work.runId))) {
      const agents = working.filter(({ work }) => work.runId === runId);
      this.#requireLimit(runId, agents);
      const run = this.#states.get(runId);
      if (undisturbedSince === undefined || !run) continue;
      if (run.state !== "paused" && !TERMINAL.has(run.state)) continue;
      if (simulation.now - Math.max(run.since, undisturbedSince) <= STOP_MS) continue;
      const untold = agents.find(({ work }) => !work.cancelled);
      if (!untold) continue;
      this.#broken(
        "ended-run-stops-its-agents",
        "sendPendingCancellations",
        `${untold.work.name} still works, although ${this.nameOf(runId)} is ${run.state}`,
      );
    }
  }

  #requireLimit(runId: string, agents: readonly WorkingAgent[]): void {
    const { maxConcurrent } = agentLimits(this.input.plan);
    if (agents.length <= maxConcurrent) return;
    const name = this.nameOf(runId);
    const continued = agents.filter(({ work, by }) => work.acceptedBy !== by).length;
    const excused = continued > 0 && agents.length - continued <= maxConcurrent;
    if (!excused || !KNOWN_FAULTS.has("restart-exceeds-agent-limit"))
      this.#broken("agents-at-once", "semaphore", `${name} has ${agents.length} agents`);
    this.#excuse("restart-exceeds-agent-limit", runId);
  }

  #excuse(fault: string, runId: string): void {
    const line = `excuses ${fault} for ${this.nameOf(runId)}`;
    if (this.#excused.has(line)) return;
    this.#excused.add(line);
    this.input.simulation.note(line);
  }

  #broken(invariant: string, operation: string, detail: string): never {
    return this.input.simulation.violation({ invariant, operation, detail });
  }
}

function labelOf(step: StepRow): string {
  return `${step.kind} ${step.prompt ?? step.id} (${step.state})`;
}

function told(evaluation: Evaluation): string {
  switch (evaluation.kind) {
    case "returned":
      return "every step it needs has succeeded";
    case "failed":
      return `its steps failed with ${[...evaluation.details].join(" or ")}`;
    case "missing":
      return `it never got an end for ${evaluation.prompt}`;
  }
}
