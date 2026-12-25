import { describe, expect, it } from "bun:test";
import {
  EventPublishContractInvalid,
  EventPublishTransportFailed,
} from "@stanley2058/lilac-event-bus";
import { isWorkflowBusUnavailable } from "../src/workflow-bus-failure";

function publishFailure(cause: Error): EventPublishTransportFailed {
  return new EventPublishTransportFailed({
    cause,
    eventType: "evt.workflow.run.changed",
    topic: "evt.workflow",
    message: "Event publish failed",
  });
}

describe("isWorkflowBusUnavailable", () => {
  it("recognizes a Redis that is away", () => {
    const gaveUp = new Error("Reached the max retries per request limit");
    gaveUp.name = "MaxRetriesPerRequestError";
    const outages = [
      gaveUp,
      new Error("Connection is closed."),
      Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:6379"), { code: "ECONNREFUSED" }),
      new Error("LOADING Redis is loading the dataset in memory"),
    ];
    for (const cause of outages) expect(isWorkflowBusUnavailable(publishFailure(cause))).toBe(true);
  });

  it("does not wait for an error that stays", () => {
    const permanent = [
      new Error("WRONGTYPE Operation against a key holding the wrong kind of value"),
      new Error("NOAUTH Authentication required."),
      new Error("workflow run publication failed"),
    ];
    for (const cause of permanent) {
      expect(isWorkflowBusUnavailable(publishFailure(cause))).toBe(false);
    }
    expect(
      isWorkflowBusUnavailable(
        new EventPublishContractInvalid({ eventType: "evt.workflow", message: "invalid" }),
      ),
    ).toBe(false);
  });
});
