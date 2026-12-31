import {
  heldBackUntil,
  isDeaf,
  isHalfCancelled,
  isHeardByNobody,
  outlivesCancel,
} from "./known-faults";
import type { Cancel, Check, CoreState } from "./state";

/** How long Core has to stop the work of a request when nothing disturbs it. */
const STOPS_WITHIN_MS = 500;

/** A request that its user cancelled does no more work, and does not end as if nothing had happened. */
export function cancelChecks(state: CoreState): Check {
  const { simulation, model, cancelled, requests } = state;
  let calls = 0;
  let tools = 0;
  const finished = new Set<string>();
  /** The runs that Core says it has cancelled, and the life of Core that said so. */
  const applied = new Map<string, Cancel>();

  const learn = (): void => {
    for (const { id, requestId, outcome } of requests.values()) {
      if (outcome?.code !== "active-cancel-applied" || applied.has(id)) continue;
      const cancel = cancelled.get(requestId);
      const { core } = state;
      if (cancel?.deliveryId && core) applied.set(id, { ...cancel, at: simulation.now, core });
    }
  };

  /** The cancel that Core has had enough time for. A fault can delay it, and a crash can lose it. */
  const heeded = (deliveryId: string): Cancel | undefined => {
    if (isHalfCancelled(state, requests.get(deliveryId)?.requestId ?? "")) return undefined;
    if (outlivesCancel(state, deliveryId)) return undefined;
    const known = [...applied.values()].find((other) => other.deliveryId === deliveryId);
    if (known?.core.alive && simulation.now > known.at + STOPS_WITHIN_MS) return known;
    const cancel = [...cancelled.values()].find((other) => other.deliveryId === deliveryId);
    if (!cancel || !cancel.core.alive || simulation.disturbedUntil >= cancel.at) return undefined;
    if (isDeaf(state, cancel.core) || isHeardByNobody(state, cancel.core)) return undefined;
    return simulation.now > heldBackUntil(state, cancel) + STOPS_WITHIN_MS ? cancel : undefined;
  };
  const complain = (operation: string, detail: string): never =>
    simulation.violation({ invariant: "cancelled-request-stops", operation, detail });

  return {
    check() {
      learn();
      for (const call of model.calls.slice(calls)) {
        calls += 1;
        if (heeded(call.deliveryId))
          complain(
            "model call",
            `A model is asked for a cancelled request: ${call.inputs.join(" ")}`,
          );
      }
      for (const tool of model.tools.slice(tools)) {
        tools += 1;
        if (heeded(tool.deliveryId)) complain("tool", `${tool.step} runs for a cancelled request`);
      }
      for (const { id, requestId, inputs, outcome } of requests.values()) {
        if (!outcome || finished.has(id)) continue;
        finished.add(id);
        if (outcome.kind === "completed" && !outcome.code && heeded(id))
          complain("end", `${inputs.join(" ") || requestId} is completed long after its cancel`);
      }
    },
  };
}
