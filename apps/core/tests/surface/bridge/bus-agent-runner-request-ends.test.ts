import { describe, expect, it } from "bun:test";
import {
  RequestDeliveryConflict,
  RequestDeliverySqliteFailure,
} from "@stanley2058/lilac-request-delivery";
import { nativeFailure } from "@stanley2058/lilac-native-store/errors";
import { createLogger } from "@stanley2058/lilac-utils";
import { Result } from "better-result";
import type { BusAgentRunnerRequestDelivery } from "../../../src/surface/bridge/bus-agent-runner";
import {
  createRequestEnds,
  type RequestEnd,
} from "../../../src/surface/bridge/bus-agent-runner/request-ends";

const busy = () =>
  Result.err(
    new RequestDeliverySqliteFailure({ code: "SQLITE_BUSY", message: "database is locked" }),
  );

const RUN: RequestEnd = {
  requestId: "native:thread:run",
  sessionId: "native:thread",
  requestDeliveryId: "run",
  outcome: { kind: "cancelled", code: "cancelled-while-queued" },
  retained: [
    { requestDeliveryId: "steer", outcome: { kind: "completed", code: "active-input-applied" } },
  ],
};

/** `refuse` returns the answer to a write that the stores do not take. */
function openRequestEnds(refuse: (write: string) => Result<never, Error> | undefined) {
  const writes: string[] = [];
  const deadlines = new Map<string, number | undefined>();
  const waits: PromiseWithResolvers<void>[] = [];
  const repetitions: Promise<void>[] = [];
  let now = 0;
  const attempt = (write: string) => {
    const refused = refuse(write);
    if (!refused) writes.push(write);
    return refused ?? Result.ok(undefined);
  };
  const ends = createRequestEnds({
    requestDelivery: {
      terminalize: async ({
        requestDeliveryId,
        outcome,
        finalReplayDeadline,
      }: Parameters<BusAgentRunnerRequestDelivery["terminalize"]>[0]) => {
        deadlines.set(requestDeliveryId, finalReplayDeadline);
        return attempt(`${requestDeliveryId} ${outcome.kind}`);
      },
    } as unknown as BusAgentRunnerRequestDelivery,
    journal: () =>
      ({ removeReconciled: (id: string) => attempt(`journal ${id}`) }) as unknown as ReturnType<
        Parameters<typeof createRequestEnds>[0]["journal"]
      >,
    storeAnswerRun: () => refuse("answer") ?? Result.ok(undefined),
    releaseRunCheckpointBlobs: ({ requestDeliveryId }) => writes.push(`blobs ${requestDeliveryId}`),
    supervise: (repetition) => repetitions.push(repetition),
    logger: createLogger({ module: "request-ends-test" }),
    clock: {
      now: () => now,
      sleep: async (ms) => {
        const wait = Promise.withResolvers<void>();
        waits.push(wait);
        await wait.promise;
        now += ms;
      },
    },
  });
  return {
    ends,
    writes,
    deadlines,
    settleNative: async () => attempt("native end"),
    /** Lets the next attempt happen. */
    async passTime(): Promise<void> {
      waits.shift()?.resolve();
      for (let turn = 0; turn < 3; turn += 1) await new Promise(setImmediate);
    },
    finish: () => Promise.all(repetitions),
  };
}

describe("the end of a request", () => {
  it("covers all that the request had taken", async () => {
    const stores = openRequestEnds(() => undefined);
    await stores.ends.end({ ...RUN, settleNative: stores.settleNative });
    expect(stores.writes).toEqual([
      "run cancelled",
      "steer completed",
      "journal run",
      "blobs run",
      "native end",
    ]);
    expect(stores.ends.holds("run")).toBe(false);
  });

  it.each(["run cancelled", "steer completed", "journal run", "native end"])(
    "is repeated until the stores take it, when they refuse: %s",
    async (refused) => {
      let refusals = 2;
      const stores = openRequestEnds((write) =>
        write === refused && refusals-- > 0 ? busy() : undefined,
      );
      const onStored = () => stores.writes.push("stored");
      const end = { ...RUN, settleNative: stores.settleNative, onStored };
      expect(await stores.ends.end(end)).toBe(false);
      expect(stores.writes).not.toContain("native end");
      expect([stores.ends.holds("run"), stores.ends.holds("steer")]).toEqual([true, true]);
      await stores.passTime();
      expect(stores.ends.holds("run")).toBe(true);
      await stores.passTime();
      await stores.finish();
      expect(stores.writes.slice(-2)).toEqual(["native end", "stored"]);
      expect(stores.writes.filter((write) => write === "stored")).toHaveLength(1);
      expect([stores.ends.holds("run"), stores.ends.holds("steer")]).toEqual([false, false]);
    },
  );

  it("waits until its answer is stored", async () => {
    let refusals = 1;
    const stores = openRequestEnds((write) =>
      write === "answer" && refusals-- > 0 ? busy() : undefined,
    );
    expect(await stores.ends.end(RUN)).toBe(false);
    expect(stores.writes).toEqual([]);
    await stores.passTime();
    await stores.finish();
    expect(stores.writes).toContain("run cancelled");
  });

  it("goes on after a request that has ended already, and after input that no longer counts", async () => {
    const stores = openRequestEnds((write) => {
      if (write === "run cancelled")
        return Result.err(new RequestDeliveryConflict({ message: "It has another outcome" }));
      if (write === "native end")
        return Result.err(nativeFailure("not-found", "The message is gone"));
      return undefined;
    });
    await stores.ends.end({ ...RUN, settleNative: stores.settleNative });
    expect(stores.writes).toEqual(["steer completed", "journal run", "blobs run"]);
    expect(stores.ends.holds("run")).toBe(false);
  });

  it("gives a request with attachments a deadline when it has none", async () => {
    let refusals = 1;
    const stores = openRequestEnds((write) =>
      write === "run cancelled" && refusals-- > 0
        ? Result.err(new RequestDeliveryConflict({ message: "It needs a replay deadline" }))
        : undefined,
    );
    await stores.ends.end(RUN);
    expect(stores.writes).toContain("run cancelled");
    expect(stores.deadlines.get("run")).toBeGreaterThan(Date.now());
    expect(stores.deadlines.get("steer")).toBeUndefined();
  });

  it("is left to the next start when the runner stops", async () => {
    const stores = openRequestEnds(busy);
    await stores.ends.end(RUN);
    stores.ends.stopRepeating();
    await stores.finish();
    expect(stores.writes).toEqual([]);
    expect(stores.ends.holds("run")).toBe(true);
  });
});
