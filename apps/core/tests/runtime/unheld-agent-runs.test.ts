import type { CoreAcceptedRequestWork } from "@stanley2058/lilac-request-delivery";
import type { AcceptedRequestDelivery } from "@stanley2058/lilac-request-delivery/types";
import { Result } from "better-result";
import { describe, expect, it } from "bun:test";
import { createUnheldRunRecovery } from "../../src/runtime/unheld-agent-runs";

type Input = Parameters<typeof createUnheldRunRecovery>[0];

/** What each of `passes` passes takes up. `held` tells whether somebody holds the request in this pass. */
async function takeUp(passes: number, held: (pass: number) => boolean): Promise<readonly number[]> {
  const record = {
    requestDeliveryId: "delivery",
    requestId: "request",
    work: { sessionId: "session" },
  } as AcceptedRequestDelivery<CoreAcceptedRequestWork>;
  const row = { requestDeliveryId: "delivery", acceptedAt: 1, record: Result.ok(record) };
  const taken: number[] = [];
  let pass = 0;
  const recover = createUnheldRunRecovery({
    journal: null,
    requestDelivery: {
      store: { listAcceptedForRecovery: () => Result.ok([row]) },
      coordinator: {
        recoverAccepted: async (_resume: unknown, options?: { only?: ReadonlySet<string> }) => {
          if (options?.only?.has("delivery")) taken.push(pass);
          return Result.ok({ resumed: 1, terminalized: 0, failures: [] });
        },
      },
    } as unknown as Input["requestDelivery"],
    runner: {
      unheldDeliveries: () => (held(pass) ? [] : ["delivery"]),
      resumeAcceptedDelivery: async () => Result.ok(undefined),
      discardPausedRecoveredDelivery: () => Result.ok(undefined),
    },
    transcriptStore: { releaseAgentRunCheckpointBlobs: () => Result.ok(undefined) },
    logger: { warn: () => undefined, error: () => undefined },
  });
  for (pass = 1; pass <= passes; pass += 1) await recover();
  return taken;
}

describe("recovery of accepted requests that nobody holds", () => {
  it("takes up a request that nobody held in two passes in a row", async () => {
    expect(await takeUp(6, (pass) => pass % 2 === 0)).toEqual([]);
    expect(await takeUp(3, (pass) => pass === 1)).toEqual([3]);
  });

  it("waits longer each time that a request comes back", async () => {
    const tries = await takeUp(400, () => false);
    expect(tries.slice(0, 6)).toEqual([2, 3, 5, 9, 17, 33]);
    expect(tries.at(-1)! - tries.at(-2)!).toBe(60);
  });
});
