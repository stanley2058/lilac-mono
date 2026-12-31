import type { Report } from "../../models/subagent-prompt";
import type { Order, SubagentModel, SubagentPrompt } from "../../models/subagents";
import type { Generation } from "../../engine/simulation";
import type { WorkflowTables } from "../workflow/tables";
import { Deadlines, mustHaveStopped } from "./deadline";
import {
  areRunsOfOneNote,
  continuesItself,
  crashesAfterReading,
  crashesBeforeReading,
  forgetsAwaited,
  forgetsWhatIsRead,
  givesUpUnread,
  goesOnFromItsAnswer,
  goesOnInAStop,
  hasDroppedNote,
  hasForgottenReport,
  hasLostItsStorage,
  hasTwoPrompts,
  hasUnregisteredParent,
  isCancelledByAStop,
  isGivenTwice,
  isGivenUpByParent,
  isTakenForOrphan,
  isWokenAfterItsStop,
  lostItsJournal,
} from "./known-faults";
import { isLeftByItsModel, type Check, type CoreState, type Request } from "./state";
import { isOver, SubagentRows, type SubagentRow } from "./subagent-rows";

/** How long a run that has ended may take to stop its agent. */
const STOPS_WITHIN_MS = 5_000;
/** Core cancels the subagents of a request before the request itself ends. */
const PARENT_STOPS_WITHIN_MS = 2_000;
/** What an agent reads of a run that ended in this state. */
const STATUS: Readonly<Record<string, readonly string[]>> = {
  succeeded: ["resolved"],
  cancelled: ["cancelled"],
  failed: ["failed", "timeout"],
};
const ACCEPTED = /"disposition":"(?:steered|started|queued)"/u;

type End = { readonly at: number; readonly state: string; readonly by: Generation };

export type SubagentCheck = Check & { unfinished(): readonly string[] };

/**
 * What an agent orders from others is done once, and it hears of each end once. A subagent goes on for as long as its
 * parent does, also over a restart, and not longer.
 */
export function subagentChecks(
  state: CoreState,
  agent: SubagentModel,
  tables: WorkflowTables,
): SubagentCheck {
  const { simulation, model, requests, cancelled, parameters } = state;
  const rows = new SubagentRows(state, tables);
  const deadlines = new Deadlines(simulation);
  /** By request, when it ended. */
  const parentEnds = new Map<string, number>();
  /** When each run ended, by its ID, and in what state. */
  const ends = new Map<string, End>();
  /** When Core has given up the result of a run, by its ID. */
  const orphans = new Map<string, Omit<End, "state">>();
  /** By run ID, the last life of Core in which its parent still had to hear of it. */
  const unsettled = new Map<string, Generation>();
  /** By run ID, when Core has noted that its parent had heard of it, and in which life. */
  const settled = new Map<string, Omit<End, "state">>();
  /** The runs of which a parent has read the result in vain, by their IDs. */
  const forgotten = new Set<string>();
  /** The sessions with a run that has taken its own conversation for an earlier one. */
  const continued = new Set<string>();
  /** By run ID, the life of Core that has made it. */
  const seen = new Map<string, Generation>();
  const finished = new Set<string>();
  /** The notes that Core has accepted for a subagent. */
  const accepted = new Map<string, Order>();
  const read = new Set<string>();
  let prompts = 0;
  let calls = 0;
  let tools = 0;
  let orders = 0;

  const violation = (invariant: string, operation: string, detail: string): never =>
    simulation.violation({ invariant, operation, detail });

  const requestsOf = (requestId: string): readonly Request[] =>
    [...requests.values()].filter((request) => request.requestId === requestId);
  const hasEnded = (requestId: string): boolean => {
    const own = requestsOf(requestId);
    return own.length > 0 && own.every(({ outcome }) => outcome);
  };
  const runOf = (requestId: string | undefined): SubagentRow | undefined =>
    rows.all().find(({ request }) => request !== undefined && request === requestId);

  /** Whether somebody has ended the agent, or the one that it works for. */
  const isCancelled = (requestId: string): boolean => {
    if (cancelled.has(requestId)) return true;
    if (requestsOf(requestId).some(({ outcome }) => outcome?.kind === "cancelled")) return true;
    const run = runOf(requestId);
    return run !== undefined && (run.state === "cancelled" || isCancelled(run.parent));
  };
  const hasFailed = (requestId: string): boolean =>
    requestsOf(requestId).some(({ outcome }) => outcome?.kind === "failed");

  const requireOneRun = (row: SubagentRow, all: readonly SubagentRow[]): void => {
    if (seen.has(row.id)) return;
    seen.set(row.id, state.core!);
    simulation.note(`${row.name} is ${row.state}`);
    const same = all.filter(({ toolCallId }) => toolCallId === row.toolCallId);
    if (same.length === 1) return;
    if (areRunsOfOneNote(same.map(({ id, name }) => ({ name, by: seen.get(id) })))) return;
    violation(
      "order-is-given-once",
      row.isSync ? "sync" : "deferred",
      `The tool call ${row.toolCallId} has the runs ${same.map(({ name }) => name).join(" and ")}`,
    );
  };

  const isOrphanByMistake = (row: SubagentRow): boolean =>
    isTakenForOrphan(state, row, orphans.get(row.id) ?? ends.get(row.id)) ||
    hasUnregisteredParent(state, row);

  /** Whether the agent that wants the result, or its user, has given up on it. */
  const isUnwanted = (row: SubagentRow): boolean =>
    agent.interruptions.some(({ runId }) => runId === row.id) ||
    isCancelled(row.parent) ||
    hasEnded(row.parent) ||
    isCancelledByAStop(state, row, ends.get(row.id)) ||
    isOrphanByMistake(row);

  /** An agent that fails ends its subagents before itself. */
  const requireReason = (row: SubagentRow): void =>
    deadlines.require(`${row.id} cancel`, row.state !== "cancelled" || isUnwanted(row), () =>
      violation(
        "subagent-is-cancelled-for-a-reason",
        (row.detail ?? "").split(":")[0]!,
        `${row.name} is cancelled, although ${row.parent} goes on: ${row.detail}`,
      ),
    );

  const requireSuccess = (row: SubagentRow): void => {
    if (row.state !== "failed" || isUnwanted(row)) return;
    if (parameters.redis === "outages" || parameters.model === "outages") return;
    if (hasLostItsStorage(state)) return;
    const isGivenUp = state
      .rows()
      .some((other) => other.requestId === row.request && state.isGivenUp(other));
    if (isGivenUp || goesOnFromItsAnswer(state, row.request)) return;
    if (goesOnInAStop(state, row.request)) return;
    if (row.request && isLeftByItsModel(state, [row.request])) return;
    violation(
      "subagent-does-not-fail",
      (row.detail ?? "").replace(/[\d:].*$/u, "").trim(),
      `${row.name} has failed, although its model answers: ${row.detail}`,
    );
  };

  const followParent = ({ parent }: SubagentRow): void => {
    if (!hasEnded(parent)) parentEnds.delete(parent);
    else if (!parentEnds.has(parent)) parentEnds.set(parent, simulation.now);
  };

  const followRun = (row: SubagentRow): void => {
    if (row.delivery === "orphaned" && !orphans.has(row.id))
      orphans.set(row.id, { at: simulation.now, by: state.live!.generation });
    const life = unsettled.get(row.id);
    if (row.delivery === "pending") unsettled.set(row.id, state.core!);
    else if (life && !settled.has(row.id)) {
      settled.set(row.id, { at: simulation.now, by: state.core! });
      if (forgetsWhatIsRead(state, life)) forgotten.add(row.id);
    }
    const end = ends.get(row.id);
    if (end && end.state !== row.state)
      violation(
        "run-end-is-final",
        "subagent",
        `${row.name} went from ${end.state} to ${row.state}`,
      );
    if (end || !isOver(row)) return;
    ends.set(row.id, { at: simulation.now, state: row.state, by: state.core! });
    simulation.note(`${row.name} ended: ${row.state} ${row.detail ?? ""}`);
    requireSuccess(row);
  };

  /** Nobody is left who wants to know what the subagent finds. */
  const requireEnd = (row: SubagentRow): void =>
    deadlines.require(row.id, isOver(row) || !hasEnded(row.parent), () =>
      violation(
        "subagent-ends-with-its-parent",
        row.state,
        `${row.name} is ${row.state}, although ${row.parent} has ended`,
      ),
    );

  const requireTruth = (report: Report): void => {
    const row = rows.all().find(({ id }) => id === report.runId);
    if (!row) return violation("report-is-true", "run", `Nobody knows the run of ${report.name}`);
    const text = row.state === "succeeded" ? (JSON.parse(row.result!) as string) : "";
    if (STATUS[row.state]?.includes(report.status) && report.finalText === text) return;
    violation(
      "report-is-true",
      report.by,
      `${row.name} is ${row.state} with ${text}, but its parent reads ${report.status} with ${report.finalText}`,
    );
  };

  /** A run that has its prompt twice, or lost its progress, leaves that work twice in the history of its session. */
  const hasRepeatedWork = (session: string | undefined): boolean =>
    continued.has(session ?? "") ||
    [...requests.values()].some(
      ({ id, requestId, channel }) =>
        channel === session && (hasTwoPrompts(state, requestId) || lostItsJournal(state, id)),
    );

  const requirePrompt = (prompt: SubagentPrompt): void => {
    const { call, reports, defect } = prompt;
    if (defect) violation("result-follows-its-call", "subagents", defect);
    for (const report of reports) requireTruth(report);
    const twice = reports.find(
      ({ runId }, index) => reports.findIndex((other) => other.runId === runId) !== index,
    );
    if (twice)
      violation(
        "report-comes-once",
        twice.by,
        `One prompt tells of the end of ${twice.name} twice`,
      );
    const again = prompt.orders.find((name, index) => prompt.orders.indexOf(name) !== index);
    const session = requests.get(call.deliveryId)?.channel;
    if (again && session && continuesItself(state, call)) continued.add(session);
    if (again && !hasRepeatedWork(session) && !isGivenTwice(state, again, session, rows.all()))
      violation("order-is-given-once", "prompt", `One prompt has ${again} twice`);
    for (const name of prompt.orders) read.add(name);
    for (const { id, output } of prompt.calls) {
      const note = [...agent.orders.values()].find(({ toolCallId }) => toolCallId === id);
      if (note?.runId && output && ACCEPTED.test(output)) accepted.set(note.name, note);
    }
    // A subagent has the prompt of its own orders only.
    if (prompt.orders.length > 0 && call.inputs.length > 0 && !call.isShortened)
      violation(
        "sessions-are-separate",
        "subagent",
        `One prompt has ${prompt.orders.join(" ")} and ${call.inputs.join(" ")}`,
      );
  };

  /** A prompt that has the result of a step is the reason for no other call of that step. */
  const requireNewOrder = (order: Order): void => {
    const step = order.toolCallId.slice(0, order.toolCallId.lastIndexOf("/") + 1);
    const earlier = agent.prompts
      .slice(0, order.prompts)
      .find(
        ({ call, calls: known }) =>
          call.deliveryId === order.deliveryId &&
          call.generation === order.generation &&
          known.some(
            ({ id, output, isInterrupted }) => id.startsWith(step) && output && !isInterrupted,
          ),
      );
    if (earlier && agent.orders.get(order.name) === order)
      violation(
        "order-is-given-once",
        "in one life",
        `${order.toolCallId} orders again what a prompt had`,
      );
  };

  const isLate = (since: number | undefined, boundMs: number): boolean =>
    since !== undefined && mustHaveStopped(simulation, state.live!.generation, since, boundMs);

  /** The end of a run also ends its agent, and so does that of its parent. */
  const requireSilence = (deliveryId: string, what: string): void => {
    const row = runOf(requests.get(deliveryId)?.requestId);
    if (!row) return;
    const parentEnd = parentEnds.get(row.parent);
    const end = ends.get(row.id);
    const stop = Math.min(parentEnd ?? Infinity, end?.at ?? Infinity);
    if (isWokenAfterItsStop(row.request, stop, rows.all(), ends)) return;
    if (isLate(parentEnd, PARENT_STOPS_WITHIN_MS))
      violation(
        "subagent-ends-with-its-parent",
        what,
        `${row.parent} has ended, and there is a ${what} for ${row.name}`,
      );
    if (!end || !isLate(end.at, STOPS_WITHIN_MS)) return;
    violation(
      "ended-subagent-is-silent",
      what,
      `${row.name} is ${row.state} for ${simulation.now - end.at} ms, and there is a ${what} for it`,
    );
  };

  const isForgotten = (row: SubagentRow, own: readonly SubagentPrompt[]): boolean => {
    if (isOrphanByMistake(row) || isGivenUpByParent(row, rows.all())) return true;
    if (hasForgottenReport(state, row)) return true;
    const life = unsettled.get(row.id);
    const isRead = agent.prompts.some(({ reports }) =>
      reports.some(({ runId }) => runId === row.id),
    );
    const isLost = isRead
      ? forgotten.has(row.id) || crashesAfterReading(state, own, row.id)
      : life &&
        (givesUpUnread(state, life) || crashesBeforeReading(state, own, settled.get(row.id)));
    if (row.delivery === "delivered" && isLost) return true;
    const order = [...agent.orders.values()].find(
      ({ toolCallId }) => toolCallId === row.toolCallId,
    );
    return row.isSync && row.delivery === "pending" && forgetsAwaited(state, order);
  };

  /** Core tells an agent of a call that a stop or a crash has interrupted, and the agent can ask again. */
  const isTold = (row: SubagentRow, { calls, reports }: SubagentPrompt): boolean =>
    reports.some(({ runId }) => runId === row.id) ||
    agent.interruptions.some(({ runId }) => runId === row.id) ||
    (row.isSync &&
      row.delivery === "delivered" &&
      calls.some(({ id, isInterrupted }) => id === row.toolCallId && isInterrupted));

  /** An agent that has completed its work has heard how that of its subagents ended. */
  const requireReports = (request: Request): void => {
    const { id, requestId, outcome } = request;
    if (!outcome || finished.has(id)) return;
    finished.add(id);
    if (outcome.kind !== "completed" || outcome.code || isCancelled(requestId)) return;
    const own = new Set(requestsOf(requestId).map((other) => other.id));
    const prompts = agent.prompts.filter(({ call }) => own.has(call.deliveryId));
    const last = prompts.findLast(({ call }) => call.complete);
    if (!last || hasFailed(requestId)) return;
    const untold = rows
      .all()
      .filter(({ parent }) => parent === requestId)
      .find((row) => !isTold(row, last) && !isForgotten(row, prompts));
    if (!untold) return;
    violation(
      "report-reaches-its-parent",
      `${untold.isSync ? "sync" : "deferred"} ${untold.delivery}`,
      `${requestId} is completed, but its last model call knows nothing of the end of ${untold.name}, which is ${untold.state}`,
    );
  };

  const isLostOrWaits = (runId: string | undefined): boolean => {
    const all = rows.all();
    const session = all.find(({ id }) => id === runId)?.session;
    const runs = all.filter((row) => row.session === session);
    return runs.some(
      (row) =>
        !isOver(row) ||
        row.state === "cancelled" ||
        row.state === "failed" ||
        isCancelled(row.parent) ||
        hasTwoPrompts(state, row.request) ||
        hasDroppedNote(state, row.request),
    );
  };

  /** A subagent does what it is told later too, unless it is stopped before. */
  const requireNote = ({ name, runId, kind }: Order): void => {
    deadlines.require(name, read.has(name) || isLostOrWaits(runId), () =>
      violation(
        "note-reaches-its-subagent",
        kind,
        `Core has accepted ${name}, but no subagent reads it`,
      ),
    );
  };

  const follow = (): void => {
    const all = rows.all();
    for (const row of all) {
      requireOneRun(row, all);
      followParent(row);
      followRun(row);
    }
  };

  return {
    check() {
      if (!state.live) return;
      follow();
      for (const prompt of agent.prompts.slice(prompts)) requirePrompt(prompt);
      prompts = agent.prompts.length;
      for (const order of [...agent.orders.values()].slice(orders)) requireNewOrder(order);
      orders = agent.orders.size;
      for (const { deliveryId } of model.calls.slice(calls))
        requireSilence(deliveryId, "model call");
      calls = model.calls.length;
      for (const { deliveryId } of model.tools.slice(tools)) requireSilence(deliveryId, "tool");
      tools = model.tools.length;
      for (const request of requests.values()) requireReports(request);
      if (!state.live.generation.alive) return;
      for (const row of rows.all()) {
        requireEnd(row);
        requireReason(row);
      }
      for (const note of accepted.values()) requireNote(note);
    },
    unfinished: () =>
      rows
        .all()
        .filter((row) => !isOver(row))
        .map(({ name, state: at }) => `${name} is ${at}`),
  };
}
