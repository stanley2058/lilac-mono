import type { CorePreparedRequestEnvelope } from "@stanley2058/lilac-request-delivery";
import { namesIn } from "../../models/language-model";
import {
  beganWithoutIt,
  failedWithItsQuestion,
  goesOnFromItsAnswer,
  goesOnInAStop,
  followsASilentWake,
  isCancelledByMistake,
  isCutOffMessage,
  isRoutedAgain,
  isPassedByJoining,
  isStartedByJoining,
  ranAgain,
  repeatsAWait,
} from "./known-faults";
import { EarlyRequests } from "./reception";
import type { Check, CoreState, Outcome, Request, Row } from "./state";

/** As superjson writes it. */
type StoredEnvelope = { readonly json: CorePreparedRequestEnvelope };

/** Follows every request in the database of Core from its first record to its end. */
export function requestChecks(state: CoreState): Check {
  const { simulation, parameters, requests, routed, failedAgain } = state;
  /** When a database has last refused something, and how often in this life of Core. */
  let refusedAt = Number.NEGATIVE_INFINITY;
  let refusals = 0;
  /** When Redis last had no memory for what somebody wanted to write. */
  let fullAt = Number.NEGATIVE_INFINITY;
  let fullReplies = 0;
  const entries = new EarlyRequests(state.redis);

  /** Reads a new record while it still has the request. One of a workflow has no messages of users. */
  const recordRequest = (row: Row, current: ReadonlyMap<string, Row>): void => {
    const [stored] = state.records.read<{ envelope: string | null }>(
      `SELECT envelope_json AS envelope FROM request_delivery_records WHERE request_delivery_id = ?`,
      row.id,
    );
    if (!stored?.envelope) return simulation.defect(`${row.requestId} was accepted unseen`);
    const { headers, data } = (JSON.parse(stored.envelope) as StoredEnvelope).json;
    const texts = data.messages.map(({ role, content }) => {
      if (role !== "user") return [];
      if (typeof content === "string") return [content];
      return content.map((part) => (part.type === "text" ? part.text : ""));
    });
    const named = texts.map((parts) => parts.flatMap(namesIn));
    const start = data.corePrimaryLineage?.currentCanonicalStart ?? 0;
    const inputs = named.slice(start).flat();
    for (const name of named.flat()) routed.add(name);
    const outcomeOf = (id: string, request: Request): Outcome | undefined => {
      const last = current.get(id)?.outcome;
      return request.outcome ?? (last ? (JSON.parse(last) as Outcome) : undefined);
    };
    const hasMissedItsTarget = ([id, request]: readonly [string, Request]): boolean =>
      outcomeOf(id, request)?.code === "target-ended";
    // The input of a request that ended before it read the input becomes a request of its own. What waited in its
    // session can have joined that input.
    const isHandedOver = (id: string, request: Request): boolean => {
      if (hasMissedItsTarget([id, request])) return true;
      if (outcomeOf(id, request)?.code !== "absorbed-into-active-control") return false;
      return [...requests].some(
        (other) => other[1].channel === request.channel && hasMissedItsTarget(other),
      );
    };
    const earlier = [...requests].find(
      ([id, other]) =>
        other.inputs.some((name) => inputs.includes(name)) && !isHandedOver(id, other),
    )?.[1];
    if (earlier && !isRoutedAgain(state, earlier, inputs)) {
      simulation.violation({
        invariant: "message-is-routed-once",
        operation: `${earlier.queue} and ${data.queue}`,
        detail: `${inputs.join(" ")} is in two requests: ${earlier.requestId} and ${row.requestId}`,
      });
    }
    requests.set(row.id, {
      id: row.id,
      requestId: row.requestId,
      channel: state.chat.named(headers.session_id ?? ""),
      queue: data.queue,
      recordedAt: simulation.now,
      recorder: state.core,
      inputs,
      names: new Set(named.flat()),
      texts: texts.flat(),
      outcome: undefined,
      endedAt: undefined,
      endedOn: undefined,
      writer: undefined,
      entry: undefined,
    });
  };

  /** Only a cancel of the request, or a message that interrupts its session, ends a request without an answer. */
  const requireCancel = (request: Request, subject: string): void => {
    const { requestId, channel, inputs } = request;
    const isInterrupted = [...state.messages.values()].some(
      (message) => message.channel === channel && message.interrupts,
    );
    // A user can also cancel at a message for which there is no request yet.
    const isAsked = [requestId, ...inputs.map((name) => `discord:${name.replace("/", ":")}`)].some(
      (id) => state.cancelled.has(id) || state.cancelledEarly.has(id),
    );
    if (isInterrupted || isAsked || isCancelledByMistake(state, request)) return;
    simulation.violation({
      invariant: "cancel-has-a-reason",
      operation: request.queue,
      detail: `${subject} is cancelled, but nobody asked for that`,
    });
  };

  const requireEnd = (request: Request, row: Row, outcome: Outcome): void => {
    const { requestId, queue, inputs } = request;
    const subject = inputs.join(" ") || requestId;
    simulation.note(`${subject} ended: ${outcome.kind} ${outcome.code ?? ""}`);
    if (inputs.length === 0) return;
    const isExcused = (): boolean =>
      ranAgain(state, request) ||
      isStartedByJoining(state, request) ||
      failedWithItsQuestion(state, request) ||
      goesOnFromItsAnswer(state, requestId) ||
      goesOnInAStop(state, requestId) ||
      followsASilentWake(state, request.id) ||
      repeatsAWait(state, request);
    if (outcome.kind === "failed" && isExcused()) {
      for (const name of inputs) failedAgain.add(name);
      return;
    }
    if (
      outcome.kind === "failed" &&
      !state.isGivenUp(row) &&
      // A request fails when the database or the blob storage refuses what it has to store. The next life of Core can be
      // the one that tells of it.
      state.core?.failedStatements.length === 0 &&
      refusedAt < request.recordedAt &&
      fullAt < request.recordedAt &&
      (state.blobs?.failedAt ?? Number.NEGATIVE_INFINITY) < request.recordedAt &&
      parameters.redis === "blips" &&
      parameters.model === "steady" &&
      !state.mayFail(request)
    ) {
      simulation.violation({
        invariant: "request-does-not-fail",
        operation: `${queue} ${outcome.code}`,
        detail: `${subject} failed, although its model answers`,
      });
    }
    if (outcome.kind === "cancelled" && !outcome.code) requireCancel(request, subject);
    if (outcome.kind !== "completed" || state.cancelled.has(requestId)) return;
    const isCancelledTogether = [...requests.values()].some(
      (other) => other.requestId === requestId && other.outcome?.kind === "cancelled",
    );
    if (isCancelledTogether) return;
    // What joined a request fails with it.
    const failedTogether = [...requests.values()].some(
      (other) =>
        other.requestId === requestId &&
        ((other.outcome?.kind === "failed" && other.endedAt! > request.recordedAt) ||
          other.inputs.some((name) => failedAgain.has(name))),
    );
    if (failedTogether) return;
    const unread = inputs.find((name) => state.readBy(name).length === 0);
    if (unread === undefined || isCutOffMessage(state, requestId)) return;
    if (beganWithoutIt(state, request, unread) || isStartedByJoining(state, request)) return;
    if (isPassedByJoining(state, request, unread)) return;
    simulation.violation({
      invariant: "completed-input-was-read",
      operation: `${queue} ${outcome.code}`,
      detail: `The request of ${subject} is completed, but no model has read ${unread}`,
    });
  };

  /** The ended requests whose records are gone. */
  const expired = new Set<string>();

  return {
    check() {
      entries.look();
      const refused = state.core?.failedStatements.length ?? 0;
      if (refused > 0 && refused !== refusals) refusedAt = simulation.now;
      refusals = refused;
      if (state.redis.refusals !== fullReplies) fullAt = simulation.now;
      fullReplies = state.redis.refusals;
      const current = new Map(state.rows().map((row) => [row.id, row]));
      for (const [id, { requestId, queue, outcome }] of requests) {
        if (current.has(id)) continue;
        if (outcome) {
          expired.add(id);
          continue;
        }
        simulation.violation({
          invariant: "known-request-is-kept",
          operation: queue,
          detail: `The record of ${requestId} is gone before it ended`,
        });
      }
      const ended: Array<() => void> = [];
      for (const [id, row] of current) {
        if (!requests.has(id)) recordRequest(row, current);
        const request = requests.get(id)!;
        if (row.streamId && row.streamId !== request.entry) {
          request.entry = row.streamId;
          if (entries.has(row.streamId)) state.early.add(id);
          else state.early.delete(id);
        }
        if (row.writing) request.writer ??= state.core;
        if (row.state !== "terminal") {
          // A cancel that has found nothing to end leaves no record, so Core can be told of it again. A wake whose
          // model has failed has told nobody of the job, so Core tries it again.
          // The workflow engine can ask for an agent again whose record Core has thrown away after a week.
          if (expired.delete(id)) request.outcome = undefined;
          if (!request.outcome || request.outcome.code === "control-target-absent") continue;
          // After a restart, Core also sends one again that it had delivered, and ends it here.
          const isWake = request.requestId.includes(":wake:");
          if (isWake && (request.outcome.kind === "failed" || row.state === "prepared")) continue;
          simulation.violation({
            invariant: "request-end-is-final",
            operation: request.queue,
            detail: `${request.requestId} is ${row.state} again`,
          });
        }
        if (request.outcome) continue;
        const outcome = JSON.parse(row.outcome!) as Outcome;
        request.outcome = outcome;
        request.endedAt = simulation.now;
        request.endedOn = simulation.wallNow;
        ended.push(() => requireEnd(request, row, outcome));
      }
      // What ends at once can explain each other.
      for (const look of ended) look();
    },
  };
}
