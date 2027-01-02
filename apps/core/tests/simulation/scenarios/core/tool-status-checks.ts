import type { Check, CoreState } from "./state";

type ToolStatus = { readonly toolCallId: string; readonly status: string; readonly run?: number };

/**
 * A reply shows a tool as running from its start in the output of the request until its end there. The first event of
 * a later run ends the tools of the one before. A run without a number, which the answer store has refused, takes back
 * text first when it goes on after a crash, and that ends them too.
 */
export function toolStatusChecks(state: CoreState): Check {
  const { simulation } = state;
  const ended = new Set<string>();

  const unendedIn = (requestId: string): string | undefined => {
    const running = new Set<string>();
    let newest = 0;
    for (const { fields } of state.outputEvents(requestId)) {
      const {
        run = 0,
        toolCallId,
        status,
      } = (JSON.parse(fields.data!) as { json: ToolStatus }).json;
      if (run > newest || (run === 0 && fields.type === "evt.agent.output.text.reset"))
        running.clear();
      newest = Math.max(newest, run);
      if (fields.type !== "evt.agent.output.toolcall" || run < newest) continue;
      if (status === "end") running.delete(toolCallId);
      else running.add(toolCallId);
    }
    const [unended] = running;
    return unended;
  };

  return {
    check() {
      for (const { id, requestId, outcome } of state.requests.values()) {
        if (outcome?.kind !== "completed" || ended.has(id)) continue;
        ended.add(id);
        // A cancel of a queued message is a delivery of its request too, and ends before the run.
        const isGoingOn = [...state.requests.values()].some(
          (other) => other.requestId === requestId && !other.outcome,
        );
        if (isGoingOn) continue;
        const unended = unendedIn(requestId);
        // Without Redis nothing can say that a tool has ended. The last text replaces what the reply shows of it.
        const isUnsent = simulation.unsentCalls.some((call) =>
          call.includes(`publish-output(out.req.${requestId})`),
        );
        if (unended === undefined || isUnsent) continue;
        simulation.violation({
          invariant: "tool-status-ends",
          operation: "finish-output",
          detail: `The reply for ${requestId} ends while it shows that ${unended} runs`,
        });
      }
    },
  };
}
