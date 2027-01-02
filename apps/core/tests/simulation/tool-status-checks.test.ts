import { expect, test } from "bun:test";
import type { CoreState } from "./scenarios/core/state";
import { toolStatusChecks } from "./scenarios/core/tool-status-checks";

test("only the delivery that opened a tool must end it on completion", () => {
  const prompt = { id: "prompt", requestId: "request", outcome: { kind: "cancelled" } };
  const cancel = {
    id: "cancel",
    requestId: "request",
    outcome: { kind: "completed", code: "queued-cancel-applied" },
  };
  const state = {
    requests: new Map([
      [prompt.id, prompt],
      [cancel.id, cancel],
    ]),
    outputEvents: () => [
      {
        fields: {
          type: "evt.agent.output.toolcall",
          headers: JSON.stringify({ json: { request_delivery_id: prompt.id } }),
          data: JSON.stringify({ json: { run: 2, toolCallId: "tool-1", status: "start" } }),
        },
      },
    ],
    simulation: {
      unsentCalls: [],
      violation: ({ invariant }: { invariant: string }) => {
        throw new Error(invariant);
      },
    },
  } as unknown as CoreState;

  expect(() => toolStatusChecks(state).check()).not.toThrow();
  prompt.outcome = { kind: "completed" };
  expect(() => toolStatusChecks(state).check()).toThrow("tool-status-ends");
});
