import type { CorePreparedRequestEnvelope } from "@stanley2058/lilac-request-delivery";
import { isJobOutput, namesIn } from "../../models/language-model";
import { expiredInput, RecoveryChecks } from "./recovery-checks";
import type { Check, CoreState, Outcome, Request, Row } from "./state";

/** As superjson writes it. */
type StoredEnvelope = { readonly json: CorePreparedRequestEnvelope };

/** Follows every request in the database of Core from its first record to its end. */
export function requestChecks(state: CoreState): Check {
  const { simulation, parameters, requests, routed } = state;
  const recovery = new RecoveryChecks(state, (request) => expiredInput(state, request));
  /** When a database has last refused something, and how often in this life of Core. */
  let refusedAt = Number.NEGATIVE_INFINITY;
  let refusals = 0;
  /** When Redis last had no memory for what somebody wanted to write. */
  let fullAt = Number.NEGATIVE_INFINITY;
  let fullReplies = 0;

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
      const parts =
        typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
      return parts.flatMap((part) =>
        part.type === "text" && !isJobOutput(part.text) ? [part.text] : [],
      );
    });
    const named = texts.map((parts) => parts.flatMap(namesIn));
    const start = data.corePrimaryLineage?.currentCanonicalStart ?? 0;
    const answered = state.records
      .read<{ key: string }>(
        // Core writes the message that it answers first, and then those that waited before it. A key ends with the time.
        `SELECT message_key AS key FROM request_delivery_input_messages WHERE request_delivery_id = ? ORDER BY key`,
        row.id,
      )
      .map(({ key }) => {
        const [, channel = "", message = ""] = key.split(":");
        return `${state.chat.named(channel)}/${state.chat.named(message)}`;
      });
    // A prompt can have messages of other requests between its own.
    const inputs = answered.length > 0 ? answered : named.slice(start).flat();
    for (const name of named.flat()) routed.add(name);
    for (const name of answered) state.recorded.add(name);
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
    if (earlier) {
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
      mode: (data.raw as { readonly sessionMode?: string } | undefined)?.sessionMode,
      recordedAt: simulation.now,
      inputs,
      names: new Set(named.flat()),
      texts: texts.flat(),
      outcome: undefined,
      endedAt: undefined,
      endedOn: undefined,
      writer: undefined,
    });
  };

  /** Only a cancel of the request, or a message that interrupts its session, ends a request without an answer. */
  const requireCancel = (request: Request, subject: string): void => {
    const { requestId, channel } = request;
    const isInterrupted = [...state.messages.values()].some(
      (message) => message.channel === channel && message.interrupts,
    );
    // A message can join the run as a steer before the menu action reaches the router.
    const inputs = [...requests.values()].flatMap((other) =>
      other.requestId === requestId ? other.inputs : [],
    );
    const isAsked = [requestId, ...inputs.map((name) => `discord:${name.replace("/", ":")}`)].some(
      (id) => state.cancelled.has(id) || state.cancelledEarly.has(id),
    );
    if (isInterrupted || isAsked) return;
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
    if (expiredInput(state, request)) return recovery.expired(request);
    if (
      outcome.kind === "failed" &&
      !state.isGivenUp(row) &&
      !state.unreadable.has(row.id) &&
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
        other.outcome?.kind === "failed" &&
        other.endedAt! > request.recordedAt,
    );
    if (failedTogether) return;
    const unread = inputs.find((name) => state.readBy(name).length === 0);
    if (unread === undefined) return;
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
        if (row.state === "accepted")
          request.accepted ??= {
            generation: state.core,
            clock: simulation.clockReading("core"),
          };
        if (row.writing) {
          request.writer ??= state.core;
          request.writingOn ??= simulation.wallOf("core");
        }
        if (row.state !== "terminal") {
          // A cancel that has found nothing to end leaves no record, so Core can be told of it again. A wake whose
          // model has failed has told nobody of the job, so Core tries it again.
          // The workflow engine can ask for an agent again whose record Core has thrown away after a week.
          if (expired.delete(id)) {
            request.outcome = undefined;
            delete request.terminalAt;
          }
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
        request.terminalAt = row.terminalAt ?? simulation.wallOf("core");
        ended.push(() => requireEnd(request, row, outcome));
      }
      // What ends at once can explain each other.
      for (const look of ended) look();
      recovery.check();
    },
  };
}
