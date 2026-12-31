import type { Generation } from "../../engine/simulation";
import { lostItsJournal } from "./known-faults";
import { isCutAtALoneResult } from "./model-faults";
import type { Check, RunState } from "./state";

/** As the journal has it, where it can stand right behind the letter of an escape. */
const RESULT =
  /((?:(?:channel-\d+\/message-\d+|ask-\w+)\/tool|(?:child|note|agent)-\d+\/step)-\d+)\/\d+ is done/gu;

/**
 * PROJECT.md accepts that a crash repeats a tool whose result was not stored yet. A step whose result Core has
 * stored, or has shown to a model, does not run again for the same request.
 */
export function stepChecks(state: RunState): Check {
  const { simulation, model } = state;
  /** The steps that must not run again: those that a life of Core has shown to a model, and those that it stored. */
  const settled = new Set<string>();
  const inspected = new Set<Generation>();
  let calls = 0;
  let tools = 0;

  const shownKey = (generation: Generation, deliveryId: string, step: string): string =>
    `${generation.id} ${deliveryId} ${step}`;
  const storedKey = (deliveryId: string, step: string): string => `${deliveryId} ${step}`;

  /** What the last checkpoints have when a life of Core has ended. Its successor has not started yet. */
  const readJournal = (): void => {
    const generation = state.core;
    if (!generation || generation.alive || inspected.has(generation)) return;
    inspected.add(generation);
    // A Core that cannot write to its journal while it starts throws all of it away.
    if (generation.failedStatements.length > 0) settled.clear();
    const events = state.records.read<{ id: string; payload: string }>(
      `SELECT event.request_delivery_id AS id, event.payload_json AS payload
       FROM agent_run_wal_events AS event JOIN agent_run_wal_heads AS head USING (request_delivery_id)
       WHERE event.event_kind = 'checkpoint' AND head.state = 'active' AND event.payload_json LIKE '% is done%'`,
    );
    for (const { id, payload } of events) {
      for (const match of payload.matchAll(RESULT)) settled.add(storedKey(id, match[1]!));
    }
  };

  return {
    check() {
      readJournal();
      for (const tool of model.tools.slice(tools)) {
        tools += 1;
        const { generation, deliveryId, step } = tool;
        // A call that Core sent before it ended can arrive after the one of its successor.
        if (!generation.alive) continue;
        const isStored = settled.has(storedKey(deliveryId, step));
        if (!isStored && !settled.has(shownKey(generation, deliveryId, step))) continue;
        if (isStored && lostItsJournal(state, deliveryId)) continue;
        if (isStored && isCutAtALoneResult(state, tool)) continue;
        simulation.violation({
          invariant: "stored-step-runs-once",
          operation: isStored ? "after a crash" : "in one life",
          detail: `${tool.toolCallId} repeats a step whose result Core had`,
        });
      }
      for (const { deliveryId, generation, results } of model.calls.slice(calls)) {
        calls += 1;
        for (const result of results) {
          const step = result.slice(0, result.lastIndexOf("/"));
          settled.add(shownKey(generation, deliveryId, step));
        }
      }
    },
  };
}
