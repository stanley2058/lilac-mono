import { describe, expect, it } from "bun:test";
import { isEventBusUnavailable } from "../event-bus-failure";
import { EventPublishContractInvalid, EventPublishTransportFailed } from "../event-delivery";

function publishFailure(cause: Error): EventPublishTransportFailed {
  return new EventPublishTransportFailed({
    cause,
    eventType: "evt.workflow.run.changed",
    message: "Event publish failed",
  });
}

describe("isEventBusUnavailable", () => {
  it("recognizes a Redis that is away", () => {
    const gaveUp = new Error("Reached the max retries per request limit");
    gaveUp.name = "MaxRetriesPerRequestError";
    const outages = [
      gaveUp,
      new Error("Connection is closed."),
      new Error("Command aborted due to connection close"),
      Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:6379"), { code: "ECONNREFUSED" }),
      new Error("LOADING Redis is loading the dataset in memory"),
      new Error("OOM command not allowed when used memory > 'maxmemory'."),
      new Error(
        "MISCONF Redis is configured to save RDB snapshots, but it cannot persist on disk.",
      ),
    ];
    for (const cause of outages) expect(isEventBusUnavailable(publishFailure(cause))).toBe(true);
  });

  it("does not wait for an error that stays", () => {
    const permanent = [
      new Error("WRONGTYPE Operation against a key holding the wrong kind of value"),
      new Error("NOAUTH Authentication required."),
      new Error("publication failed"),
    ];
    for (const cause of permanent) {
      expect(isEventBusUnavailable(publishFailure(cause))).toBe(false);
    }
    expect(
      isEventBusUnavailable(
        new EventPublishContractInvalid({ eventType: "evt.workflow", message: "invalid" }),
      ),
    ).toBe(false);
  });
});
