import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createMemoryBlobStore } from "@stanley2058/lilac-blob-storage";
import {
  SqliteAgentRunJournal,
  createAgentRunCheckpoint,
} from "@stanley2058/lilac-request-delivery/agent-run-journal";
import {
  createCoreRequestDelivery,
  type CoreAcceptedRequestWork,
} from "@stanley2058/lilac-request-delivery";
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
      store: {
        listAcceptedForRecovery: () => Result.ok([row]),
        listDamaged: () => Result.ok([]),
      },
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
      endDamagedRequest: async () => Result.ok(undefined),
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

  it("ends a request whose record is damaged, before and after it was accepted", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "unheld-damaged-"));
    const dbPath = path.join(directory, "request-delivery.db");
    const blobStore = (await createMemoryBlobStore()).unwrap();
    const requestDelivery = createCoreRequestDelivery({ dbPath, blobStore });
    const { coordinator, store } = requestDelivery;
    const ids = {
      whole: crypto.randomUUID(),
      prepared: crypto.randomUUID(),
      accepted: crypto.randomUUID(),
    };
    for (const [requestId, requestDeliveryId] of Object.entries(ids)) {
      store
        .prepare({
          requestDeliveryId,
          requestId,
          envelope: {
            headers: { request_id: requestId, session_id: "session", request_client: "discord" },
            data: { requestDeliveryId, queue: "prompt", messages: [] },
          },
          inputHandles: [],
          createdAt: 1,
        })
        .unwrap();
    }
    await coordinator.handleDelivery(ids.accepted);
    const database = new Database(dbPath);
    database.run("UPDATE request_delivery_records SET envelope_json = '{' WHERE request_id = ?", [
      "prepared",
    ]);
    database.run(
      "UPDATE request_delivery_records SET accepted_work_json = '{' WHERE request_id = ?",
      ["accepted"],
    );
    database.close();
    const recover = createUnheldRunRecovery({
      journal: null,
      requestDelivery,
      runner: {
        unheldDeliveries: (open) => open.map(({ requestDeliveryId }) => requestDeliveryId),
        resumeAcceptedDelivery: async () => Result.ok(undefined),
        discardPausedRecoveredDelivery: () => Result.ok(undefined),
        endDamagedRequest: async ({ requestDeliveryId }) =>
          (await coordinator.terminalize({ requestDeliveryId, outcome: { kind: "failed" } })).map(
            () => undefined,
          ),
      },
      transcriptStore: { releaseAgentRunCheckpointBlobs: () => Result.ok(undefined) },
      logger: { warn: () => undefined, error: () => undefined },
    });
    const states = () =>
      Object.values(ids).map((requestDeliveryId) => store.state(requestDeliveryId).unwrap().state);
    try {
      await recover();
      expect(states()).toEqual(["prepared", "prepared", "accepted"]);
      await recover();
      expect(states()).toEqual(["prepared", "terminal", "terminal"]);
    } finally {
      store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("ends what an ended request had taken when the journal does not know of its end", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "unheld-taken-"));
    const dbPath = path.join(directory, "request-delivery.db");
    const blobStore = (await createMemoryBlobStore()).unwrap();
    const requestDelivery = createCoreRequestDelivery({ dbPath, blobStore });
    const journal = new SqliteAgentRunJournal({ dbPath });
    const { coordinator, store } = requestDelivery;
    const [owner, steer] = [crypto.randomUUID(), crypto.randomUUID()];
    const requestId = "discord:session:message";
    for (const requestDeliveryId of [owner, steer]) {
      store
        .prepare({
          requestDeliveryId,
          requestId,
          envelope: {
            headers: { request_id: requestId, session_id: "session", request_client: "discord" },
            data: { requestDeliveryId, queue: "steer", messages: [] },
          },
          inputHandles: [],
          createdAt: 1,
        })
        .unwrap();
      await coordinator.handleDelivery(requestDeliveryId);
    }
    journal
      .writeCheckpoint(
        journal.openRun({ requestDeliveryId: owner, requestId, sessionId: "session" }).unwrap(),
        createAgentRunCheckpoint({
          messages: [{ role: "user", content: "question and steer" }],
          retainedRequestDeliveries: [
            { requestDeliveryId: steer, outcome: { kind: "completed", code: "applied" } },
          ],
        }),
      )
      .unwrap();
    await coordinator.terminalize({ requestDeliveryId: owner, outcome: { kind: "cancelled" } });
    const resumed: string[] = [];
    const recover = createUnheldRunRecovery({
      journal,
      requestDelivery,
      runner: {
        unheldDeliveries: (open) => open.map(({ requestDeliveryId }) => requestDeliveryId),
        resumeAcceptedDelivery: async ({ requestDeliveryId }) => {
          resumed.push(requestDeliveryId);
          return Result.ok(undefined);
        },
        discardPausedRecoveredDelivery: () => Result.ok(undefined),
        endDamagedRequest: async () => Result.ok(undefined),
      },
      transcriptStore: { releaseAgentRunCheckpointBlobs: () => Result.ok(undefined) },
      logger: { warn: () => undefined, error: () => undefined },
    });
    try {
      await recover();
      await recover();
      expect(resumed).toEqual([]);
      expect(store.load(steer).unwrap()).toMatchObject({
        state: "terminal",
        outcome: { kind: "completed", code: "applied" },
      });
      expect(journal.loadRecoveryHeads().unwrap().heads).toEqual([]);
    } finally {
      journal.close();
      store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("waits longer each time that a request comes back", async () => {
    const tries = await takeUp(400, () => false);
    expect(tries.slice(0, 6)).toEqual([2, 3, 5, 9, 17, 33]);
    expect(tries.at(-1)! - tries.at(-2)!).toBe(60);
  });
});
