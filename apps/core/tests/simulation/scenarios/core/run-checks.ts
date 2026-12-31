import { REQUEST_DB, WORKFLOW_DB } from "../../models/core";
import type { WorkflowTables, RunRow, TriggerRow } from "../workflow/tables";
import { isOpen } from "../workflow/tables";
import { StepFailed, type Plan } from "../workflow/plans";
import { unfinished as isActive, type TriggerRules } from "../workflow/schedule";
import { Deadlines, mustHaveStopped } from "./deadline";
import { hasFailedWrites, hasLostItsStorage, hasOtherModel, waitsInVain } from "./known-faults";
import { isHeldUpByTool } from "./model-faults";
import { isFromTool, type RunUsers } from "./run-users";
import { isLeftByItsModel, type Check, type CoreState } from "./state";
import {
  isSaidAgain,
  isTakenForIdle,
  isUnclearWhetherIdle,
  needsAttention,
} from "./workflow-checks";

/** How long a run that has ended, or that somebody has paused, may take to stop its agents. */
const STOPS_WITHIN_MS = 2_000;
const NEEDS_RECONCILIATION = /manual reconciliation/iu;

/** What the runner notes before it ends the request of an agent. */
const RELEASES_AGENT = `${WORKFLOW_DB} UPDATE workflow_request_dispatches`;

type Dispatch = { readonly request: string; readonly run: string };
type Phase = { readonly state: string; readonly since: number };

export type RunsCheck = Check & {
  nameOf(runId: string): string;
  /** When the run entered the state that it is in. */
  sinceOf(runId: string): number;
  unfinished(): readonly string[];
};

/**
 * The runs that people and triggers start. Each start and each time of a trigger has the runs that it asks for. A run
 * ends once, with what its plan returns, and only a user cancels it. Its agents stop when it does.
 */
export function runChecks(
  state: CoreState,
  tables: WorkflowTables,
  input: {
    readonly plan: Plan;
    readonly maxActiveRuns: number;
    readonly triggers: TriggerRules;
    /** The users need the names of the runs. */
    readonly users: () => RunUsers;
  },
): RunsCheck {
  const { simulation, parameters, requests, model } = state;
  const { plan, maxActiveRuns, triggers } = input;
  const deadlines = new Deadlines(simulation);
  const names = new Map<string, string>();
  const phases = new Map<string, Phase>();
  let life: typeof state.live;
  /** When this life of Core began to work. A start can take long. */
  let readyAt = 0;
  let calls = 0;
  let tools = 0;
  let commits = -1;

  const violation = (invariant: string, operation: string, detail: string): never =>
    simulation.violation({ invariant, operation, detail });
  const nameOf = (runId: string): string => names.get(runId) ?? runId;
  const owned = (): readonly RunRow[] => tables.runs().filter(({ origin }) => isFromTool(origin));
  const hasEnded = ({ state: at }: Pick<Phase, "state">): boolean => !isActive({ state: at });

  /** Each start and each fire has one run. */
  const identify = ({ id, origin }: RunRow): void => {
    const fired = triggers.runs.get(id);
    if (origin.startsWith("trigger-") && !fired)
      violation("fire-makes-one-run", "fireClaimedTrigger", `${origin} made an extra run`);
    const name = fired ?? origin.replace("start", "run");
    if ([...names.values()].includes(name))
      violation("start-makes-one-run", "createInvocation", `${name} was made twice`);
    names.set(id, name);
    simulation.note(`${name} exists`);
  };

  const results = [() => undefined, noReply].map((reply) =>
    JSON.stringify(plan.outcome({ agent: (prompt) => `answer to ${prompt}`, reply }, "")),
  );

  const agentsOf = (runId: string): readonly string[] =>
    dispatches().flatMap(({ request, run }) => (run === runId ? [request] : []));

  /** Whether an agent failed while a database refused writes. Core can then lack the record of how it ended. */
  const isLeftByItsStorage = (run: RunRow): boolean => {
    if (simulation.databaseErrors.size === 0) return false;
    const agents = agentsOf(run.id);
    return [...state.requests.values()].some(
      ({ requestId, outcome }) => agents.includes(requestId) && outcome?.kind === "failed",
    );
  };

  const requireSuccess = (run: RunRow): void => {
    if (parameters.redis === "outages" || parameters.model === "outages") return;
    const isGivenUp = state
      .rows()
      .some(({ requestId, ...row }) =>
        requestId.startsWith("wfr:") ? state.isGivenUp({ requestId, ...row }) : false,
      );
    if (isGivenUp || hasOtherModel(state, run) || isTakenForIdle(state, run)) return;
    if (hasLostItsStorage(state) || isLeftByItsModel(state, agentsOf(run.id))) return;
    violation(
      "run-does-not-fail",
      (run.detail ?? "").replace(/[\d:].*$/u, "").trim(),
      `${nameOf(run.id)} has failed, although every agent answers: ${run.detail}`,
    );
  };

  const requireEnd = (run: RunRow): void => {
    const name = nameOf(run.id);
    simulation.note(`${name} ended: ${run.state} ${run.detail ?? ""}`);
    const open = tables.stepsOf(run.id).find(isOpen);
    if (open)
      violation("ended-run-has-no-open-step", "terminalizeRun", `${name} left a ${open.kind} open`);
    if (run.state === "failed") return requireSuccess(run);
    if (run.state === "cancelled") {
      if (input.users().people.cancelledRuns.has(run.id)) return;
      return violation("only-users-cancel", "cancelRunAndChildren", `${name} is cancelled`);
    }
    const isRight = results.some(
      (result) => run.result === result || isSaidAgain(state, run.result ?? "", result),
    );
    if (isRight) return;
    violation(
      "run-result",
      "terminalizeRun",
      `${name} returned ${run.result} instead of ${results.join(" or ")}`,
    );
  };

  /** A run stops for a person only when Core cannot know what an agent has done, as after a pause. */
  const requireReason = (run: RunRow): void => {
    if (input.users().people.pausedRuns.has(run.id) || isUnclearWhetherIdle(state, run)) return;
    // The engine has ended an agent that says nothing, and does not hear in time what became of it.
    if (needsAttention(run.detail) && isLeftByItsModel(state, agentsOf(run.id))) return;
    if (needsAttention(run.detail) && isLeftByItsStorage(run)) return;
    violation(
      "run-stops-for-a-reason",
      NEEDS_RECONCILIATION.test(run.detail ?? "") ? "reconciliation" : "pause",
      `${nameOf(run.id)} is paused, although nobody asked for that: ${run.detail}`,
    );
  };

  const follow = (run: RunRow): void => {
    const before = phases.get(run.id);
    if (before?.state === run.state) return;
    if (before && hasEnded(before))
      violation(
        "run-end-is-final",
        "workflow_runs",
        `${nameOf(run.id)} went from ${before.state} to ${run.state}`,
      );
    phases.set(run.id, { state: run.state, since: simulation.now });
    if (run.state === "paused") {
      simulation.note(`${nameOf(run.id)} is paused: ${run.detail}`);
      requireReason(run);
    }
    if (hasEnded(run)) requireEnd(run);
  };

  const requireSlots = (runs: readonly RunRow[]): void => {
    // The run of the case does not ask for a place.
    const active = runs.filter(
      ({ state: at, origin }) => isActive({ state: at }) && isFromTool(origin),
    );
    if (active.length <= maxActiveRuns) return;
    violation("run-slots", "createInvocation", `${active.length} runs are active at once`);
  };

  const dispatches = (): readonly Dispatch[] =>
    tables.read<Dispatch>(
      `SELECT request_id AS request, run_id AS run FROM workflow_request_dispatches`,
    );
  const phaseOf = (requestId: string | undefined): (Phase & Dispatch) | undefined => {
    const dispatch = dispatches().find(({ request }) => request === requestId);
    const phase = dispatch && phases.get(dispatch.run);
    return phase && { ...phase, ...dispatch };
  };
  const isStopped = (phase: Phase): boolean => hasEnded(phase) || phase.state === "paused";

  /** The end or the pause of a run also stops its agents. */
  const requireSilence = (deliveryId: string, what: string): void => {
    const phase = phaseOf(requests.get(deliveryId)?.requestId);
    if (!phase || !isStopped(phase)) return;
    if (!mustHaveStopped(simulation, state.live!.generation, phase.since, STOPS_WITHIN_MS)) return;
    violation(
      "stopped-run-is-silent",
      `${phase.state} ${what}`,
      `${nameOf(phase.run)} is ${phase.state} for ${simulation.now - phase.since} ms, and there is a ${what} for it`,
    );
  };

  /** Whether the end of a request can have been refused, which only the next start of Core notes again. */
  const hasRefusedAnEnd = (): boolean =>
    hasFailedWrites(state.live!.generation) &&
    state.live!.generation.failedStatements.some(
      (label) => label.startsWith(REQUEST_DB) || label === RELEASES_AGENT,
    );

  /** Redis gives a request that a crash has kept from its runner to the next one only after some time. */
  const hasRunner = (deliveryId: string): boolean =>
    state.rows().find(({ id }) => id === deliveryId)?.state !== "prepared";

  /** Nothing goes on for a run that has ended. */
  const requireEnds = (): void => {
    if (life !== state.live) readyAt = simulation.now;
    life = state.live;
    for (const { id, requestId, outcome } of requests.values()) {
      if (!requestId.startsWith("wfr:")) continue;
      const phase = phaseOf(requestId);
      const isLeft =
        !outcome &&
        phase !== undefined &&
        hasEnded(phase) &&
        hasRunner(id) &&
        !hasRefusedAnEnd() &&
        !isHeldUpByTool(state, state.live!.generation, requestId);
      const complain = (): never =>
        violation(
          "ended-run-leaves-no-request",
          phase!.state,
          `${nameOf(phase!.run)} is ${phase!.state}, and a request for it goes on`,
        );
      deadlines.require(id, !isLeft, complain, readyAt);
    }
  };

  const isFull = (): boolean => tables.runs().filter(isActive).length >= maxActiveRuns;
  /** A timestamp waits for a place. A cron trigger has used its time either way. */
  const requireFires = ({ id, origin, state: at, nextFireAt }: TriggerRow): void => {
    const isDue = at === "active" && nextFireAt !== null && nextFireAt <= simulation.wallOf("core");
    const isTimestamp = input.users().people.schedules.get(origin)?.kind === "timestamp";
    deadlines.require(`${id} ${nextFireAt}`, !isDue || (isTimestamp && isFull()), () =>
      violation("trigger-fires-on-time", "tickOnce", `${origin} is due and does not fire`),
    );
  };

  const observe = (): void => {
    const runs = tables.runs();
    triggers.observe(tables.triggers(), runs);
    requireSlots(runs);
    for (const run of owned()) {
      if (!names.has(run.id)) identify(run);
      follow(run);
    }
  };

  return {
    nameOf,
    sinceOf: (runId) => phases.get(runId)?.since ?? 0,
    check() {
      if (!state.live) return;
      tables.refresh();
      if (tables.commits !== commits) {
        commits = tables.commits;
        observe();
      }
      for (const { deliveryId } of model.calls.slice(calls))
        requireSilence(deliveryId, "model call");
      calls = model.calls.length;
      for (const { deliveryId } of model.tools.slice(tools)) requireSilence(deliveryId, "tool");
      tools = model.tools.length;
      if (!state.live.generation.alive) return;
      requireEnds();
      for (const trigger of tables.triggers()) requireFires(trigger);
    },
    unfinished: () =>
      owned()
        .filter(isActive)
        .filter(({ id, state: at }) => at !== "running" || !waitsInVain(state, id))
        .map(({ id, state: at }) => `${nameOf(id)} is ${at}`),
  };
}

function noReply(): never {
  throw new StepFailed("nobody has replied");
}
