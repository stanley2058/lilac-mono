import { Database, SQLiteError } from "bun:sqlite";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { StoredMessageV1 } from "@stanley2058/lilac-event-bus";
import SuperJSON from "superjson";

import {
  AgentRunJournalCodecFailure,
  AgentRunJournalConflict,
  SqliteAgentRunJournal,
  createAgentRunCheckpoint,
  decodeAgentRunCheckpointDelta,
  decodeAgentRunCheckpointPayload,
  decodeAgentRunOpenedPayload,
  decodeAgentRunTerminalPayload,
  type AgentRunCheckpointV1,
} from "../src/agent-run-journal";
import {
  agentRunCheckpointDeltaPayloadCodecCases,
  agentRunCheckpointPayloadCodecCases,
  agentRunOpenedPayloadCodecCases,
  agentRunTerminalPayloadCodecCases,
} from "./helpers/agent-run-journal-codec-cases";
import type { CoreAcceptedRequestWork } from "../src";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "lilac-agent-run-journal-"));
  directories.push(directory);
  const dbPath = join(directory, "request-delivery.db");
  const database = new Database(dbPath, { create: true, strict: true });
  database.run("PRAGMA foreign_keys = ON");
  database.run(`
    CREATE TABLE request_delivery_records (
      request_delivery_id TEXT PRIMARY KEY NOT NULL,
      request_id TEXT NOT NULL,
      state TEXT NOT NULL
    ) STRICT
  `);
  database.close();
  return { dbPath };
}

function work(input?: {
  requestDeliveryId?: string;
  requestId?: string;
  sessionId?: string;
}): CoreAcceptedRequestWork {
  const requestDeliveryId = input?.requestDeliveryId ?? "11111111-1111-4111-8111-111111111111";
  const requestId = input?.requestId ?? "request-1";
  const sessionId = input?.sessionId ?? "session-1";
  return {
    requestDeliveryId,
    requestId,
    sessionId,
    requestClient: "discord",
    headers: {
      request_id: requestId,
      session_id: sessionId,
      request_client: "discord",
    },
    data: {
      requestDeliveryId,
      queue: "prompt",
      messages: [],
    },
  };
}

function insertAccepted(dbPath: string, accepted: CoreAcceptedRequestWork): void {
  const database = new Database(dbPath, { strict: true });
  database.run(
    "INSERT INTO request_delivery_records (request_delivery_id, request_id, state) VALUES (?, ?, 'accepted')",
    [accepted.requestDeliveryId, accepted.requestId],
  );
  database.close();
}

async function acceptedFixture() {
  const { dbPath } = await fixture();
  const accepted = work();
  insertAccepted(dbPath, accepted);
  return { dbPath, accepted };
}

describe("agent run journal payload codecs", () => {
  it.each([
    ["opened", decodeAgentRunOpenedPayload, agentRunOpenedPayloadCodecCases],
    ["checkpoint", decodeAgentRunCheckpointPayload, agentRunCheckpointPayloadCodecCases],
    ["checkpoint delta", decodeAgentRunCheckpointDelta, agentRunCheckpointDeltaPayloadCodecCases],
    ["terminal", decodeAgentRunTerminalPayload, agentRunTerminalPayloadCodecCases],
  ] as const)("decodes only the current %s payload", (_name, decode, cases) => {
    for (const fixture of Object.values(cases)) {
      expect(decode(fixture.input).status).toBe(fixture.outcome);
    }
  });
});

describe("SqliteAgentRunJournal", () => {
  it("restores the latest checkpoint and one predecessor after reopen", async () => {
    const { dbPath, accepted } = await acceptedFixture();
    const journal = new SqliteAgentRunJournal({ dbPath, now: () => 10 });
    const opened = journal.openRun(accepted).unwrap();
    const first = journal
      .writeCheckpoint(opened, createAgentRunCheckpoint({ messages: [] }))
      .unwrap();
    const checkpoint = createAgentRunCheckpoint({
      messages: [{ role: "user", content: "continue" }],
      currentTurnUserId: "user-1",
      nativeOutput: { ordinal: 4, position: 2 },
    });
    const second = journal.writeCheckpoint(first, checkpoint).unwrap();
    expect(second.sequence).toBe(3);
    const latestCheckpoint = createAgentRunCheckpoint({
      messages: [{ role: "user", content: "latest" }],
      loadedCatalogIds: ["mcp_docs_search"],
      currentTurnUserId: "user-2",
      nativeOutput: { ordinal: 9, position: 5 },
    });
    const third = journal.writeCheckpoint(second, latestCheckpoint).unwrap();
    expect(third.sequence).toBe(4);
    journal.close();

    const reopened = new SqliteAgentRunJournal({ dbPath });
    const recovery = reopened.loadRecoveryHeads().unwrap();
    expect(recovery.resets).toEqual([]);
    expect(recovery.heads).toHaveLength(1);
    expect(recovery.heads[0]?.checkpoint).toEqual(latestCheckpoint);
    expect(recovery.heads[0]?.previousCheckpoint).toEqual(checkpoint);

    const database = new Database(dbPath, { strict: true });
    const checkpointEvents = database
      .query<{ count: number }, []>(
        "SELECT COUNT(*) AS count FROM agent_run_wal_events WHERE event_kind = 'checkpoint'",
      )
      .get();
    expect(checkpointEvents?.count).toBe(2);
    database.close();
    reopened.close();
  });

  it("promotes the predecessor atomically and preserves both checkpoints on mutation failure", async () => {
    const { dbPath, accepted } = await acceptedFixture();
    const journal = new SqliteAgentRunJournal({ dbPath, now: () => 20 });
    const opened = journal.openRun(accepted).unwrap();
    const predecessor = createAgentRunCheckpoint({
      messages: [{ role: "user", content: "safe" }],
    });
    const predecessorHandle = journal.writeCheckpoint(opened, predecessor).unwrap();
    const latest = createAgentRunCheckpoint({
      messages: [{ role: "user", content: "missing blob" }],
    });
    const latestHandle = journal.writeCheckpoint(predecessorHandle, latest).unwrap();
    const database = new Database(dbPath, { strict: true });
    const failureTriggers = [
      `CREATE TRIGGER reject_agent_run_checkpoint_delete
       BEFORE DELETE ON agent_run_wal_events
       WHEN OLD.event_kind = 'checkpoint'
       BEGIN SELECT RAISE(ABORT, 'checkpoint delete rejected'); END`,
      `CREATE TRIGGER reject_agent_run_checkpoint_insert
       BEFORE INSERT ON agent_run_wal_events
       WHEN NEW.event_kind = 'checkpoint'
       BEGIN SELECT RAISE(ABORT, 'checkpoint insert rejected'); END`,
      `CREATE TRIGGER reject_agent_run_checkpoint_promote_update
       BEFORE UPDATE OF checkpoint_json ON agent_run_wal_heads
       BEGIN SELECT RAISE(ABORT, 'checkpoint update rejected'); END`,
    ] as const;

    for (const [index, trigger] of failureTriggers.entries()) {
      database.run(trigger);
      expect(
        journal
          .promotePreviousCheckpoint(latestHandle, predecessor)
          .match({ ok: () => false, err: () => true }),
      ).toBe(true);
      expect(
        journal
          .writeCheckpoint(
            latestHandle,
            createAgentRunCheckpoint({ messages: [{ role: "user", content: "rejected" }] }),
          )
          .match({ ok: () => false, err: () => true }),
      ).toBe(true);
      database.run(
        `DROP TRIGGER ${
          [
            "reject_agent_run_checkpoint_delete",
            "reject_agent_run_checkpoint_insert",
            "reject_agent_run_checkpoint_promote_update",
          ][index]!
        }`,
      );
      const recovery = journal.loadRecoveryHeads().unwrap();
      expect(recovery.heads[0]?.handle).toEqual(latestHandle);
      expect(recovery.heads[0]?.checkpoint).toEqual(latest);
      expect(recovery.heads[0]?.previousCheckpoint).toEqual(predecessor);
    }

    const promoted = journal.promotePreviousCheckpoint(latestHandle, predecessor).unwrap();
    expect(promoted.sequence).toBe(latestHandle.sequence + 1);
    const recovery = journal.loadRecoveryHeads().unwrap();
    expect(recovery.heads[0]?.checkpoint).toEqual(predecessor);
    expect(recovery.heads[0]?.previousCheckpoint).toBeUndefined();
    expect(
      database
        .query<{ count: number }, []>(
          "SELECT COUNT(*) AS count FROM agent_run_wal_events WHERE event_kind = 'checkpoint'",
        )
        .get()?.count,
    ).toBe(1);
    database.close();
    journal.close();
  });

  it("retains terminal state until reconciliation", async () => {
    const { dbPath, accepted } = await acceptedFixture();
    const journal = new SqliteAgentRunJournal({ dbPath });
    const opened = journal.openRun(accepted).unwrap();
    const checkpoint = createAgentRunCheckpoint({
      messages: [{ role: "user", content: "finish" }],
    });
    const checkpointed = journal.writeCheckpoint(opened, checkpoint).unwrap();
    journal
      .markTerminal(checkpointed, {
        outcome: { kind: "completed" },
        finalReplayDeadline: 5_000,
      })
      .unwrap();
    const recovery = journal.loadRecoveryHeads().unwrap();
    expect(recovery.heads[0]).toMatchObject({
      state: "terminal",
      checkpoint,
      terminalOutcome: { kind: "completed" },
      finalReplayDeadline: 5_000,
    });
    journal.removeReconciled(accepted.requestDeliveryId).unwrap();
    expect(journal.loadRecoveryHeads().unwrap().heads).toEqual([]);
    journal.close();
  });

  it("opens idempotently for the same accepted owner", async () => {
    const { dbPath, accepted } = await acceptedFixture();
    const journal = new SqliteAgentRunJournal({ dbPath });
    const first = journal.openRun(accepted).unwrap();
    const second = journal.openRun(accepted).unwrap();
    expect(second).toEqual(first);

    const database = new Database(dbPath, { strict: true });
    expect(
      database
        .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM agent_run_wal_events")
        .get()?.count,
    ).toBe(1);
    database.close();
    journal.close();
  });

  it("keeps the handle for an unchanged checkpoint, also after reopening", async () => {
    const { dbPath, accepted } = await acceptedFixture();
    const first = createAgentRunCheckpoint({ messages: [{ role: "user", content: "same" }] });
    const second = createAgentRunCheckpoint({ messages: [{ role: "user", content: "changed" }] });
    const journal = new SqliteAgentRunJournal({ dbPath });
    const opened = journal.openRun(accepted).unwrap();
    const written = journal.writeCheckpoint(opened, first).unwrap();
    expect(journal.writeCheckpoint(written, first).unwrap()).toEqual(written);
    journal.close();

    const reopened = new SqliteAgentRunJournal({ dbPath });
    expect(reopened.writeCheckpoint(written, first).unwrap()).toEqual(written);
    const advanced = reopened.writeCheckpoint(written, second).unwrap();
    expect(advanced.sequence).toBe(written.sequence + 1);
    expect(reopened.writeCheckpoint(advanced, second).unwrap()).toEqual(advanced);
    reopened.close();
  });

  it("keeps progress time across a retry, a delta and a predecessor restore", async () => {
    const { dbPath, accepted } = await acceptedFixture();
    let now = 100;
    const journal = new SqliteAgentRunJournal({ dbPath, now: () => now });
    const opened = journal.openRun(accepted).unwrap();
    const messages: StoredMessageV1[] = [{ role: "user", content: "base" }];
    const initial = createAgentRunCheckpoint({ messages, lastProgressAt: 0 });
    const first = journal.writeCheckpoint(opened, initial).unwrap();
    now = 200;
    const retry = journal.writeCheckpoint(first, initial).unwrap();
    expect(retry).toEqual(first);
    const advanced = createAgentRunCheckpoint({ messages, lastProgressAt: 180 });
    const second = journal.writeCheckpoint(retry, advanced).unwrap();
    journal.close();

    const reopened = new SqliteAgentRunJournal({ dbPath, now: () => 300 });
    const [head] = reopened.loadRecoveryHeads().unwrap().heads;
    expect(head?.checkpoint?.lastProgressAt).toBe(180);
    expect(head?.previousCheckpoint?.lastProgressAt).toBe(0);
    reopened.promotePreviousCheckpoint(second, initial).unwrap();
    const [restored] = reopened.loadRecoveryHeads().unwrap().heads;
    expect(restored?.checkpoint?.lastProgressAt).toBe(0);
    reopened.close();
  });

  it("preserves the original time of an older checkpoint without a progress field", async () => {
    const { dbPath, accepted } = await acceptedFixture();
    let now = 10;
    const journal = new SqliteAgentRunJournal({ dbPath, now: () => now });
    const opened = journal.openRun(accepted).unwrap();
    const legacy = createAgentRunCheckpoint({ messages: [{ role: "user", content: "original" }] });
    const first = journal.writeCheckpoint(opened, legacy).unwrap();
    now = 20;
    const second = journal
      .writeCheckpoint(first, createAgentRunCheckpoint({ messages: [] }))
      .unwrap();
    const [head] = journal.loadRecoveryHeads().unwrap().heads;
    expect(head?.previousCheckpointAt).toBe(10);
    now = 100;
    journal.promotePreviousCheckpoint(second, legacy).unwrap();
    const [restored] = journal.loadRecoveryHeads().unwrap().heads;
    expect(restored?.updatedAt).toBe(10);
    journal.close();
  });

  it("appends deltas that rebuild the latest checkpoint and its predecessor", async () => {
    const { dbPath, accepted } = await acceptedFixture();
    const journal = new SqliteAgentRunJournal({ dbPath });
    let handle = journal.openRun(accepted).unwrap();
    const history: StoredMessageV1[] = [{ role: "user", content: "start" }];
    const checkpoints: AgentRunCheckpointV1[] = [];
    for (let step = 0; step < 4; step += 1) {
      history.push({ role: "assistant", content: `step ${step} ${"x".repeat(2_000)}` });
      const checkpoint = createAgentRunCheckpoint({
        messages: [...history],
        loadedCatalogIds: [`catalog-${step}`],
        anthropicThinkingRepaired: step >= 1,
        finishedReply: step === 3 ? { start: 1, text: "step 3" } : undefined,
        publishedText: `step ${step}`,
        response: { start: 1, compactionCount: step },
      });
      checkpoints.push(checkpoint);
      handle = journal.writeCheckpoint(handle, checkpoint).unwrap();
    }
    journal.close();

    const database = new Database(dbPath, { strict: true });
    const events = database
      .query<{ delta: number; size: number }, []>(
        `SELECT delta, length(payload_json) AS size FROM agent_run_wal_events
         WHERE event_kind = 'checkpoint' ORDER BY sequence`,
      )
      .all();
    database.close();
    expect(events.map(({ delta }) => delta)).toEqual([0, 1, 1, 1]);
    expect(Math.max(...events.slice(1).map(({ size }) => size))).toBeLessThan(3_000);

    const reopened = new SqliteAgentRunJournal({ dbPath });
    const recovery = reopened.loadRecoveryHeads().unwrap();
    expect(recovery.resets).toEqual([]);
    expect(recovery.heads[0]?.checkpoint?.anthropicThinkingRepaired).toBe(true);
    expect(recovery.heads[0]?.checkpoint).toEqual(checkpoints[3]!);
    expect(recovery.heads[0]?.previousCheckpoint).toEqual(checkpoints[2]!);

    const rewritten = createAgentRunCheckpoint({
      messages: [{ role: "user", content: "compacted" }],
      anthropicThinkingRepaired: true,
    });
    handle = reopened.writeCheckpoint(handle, rewritten).unwrap();
    const after = reopened.loadRecoveryHeads().unwrap();
    expect(after.heads[0]?.checkpoint).toEqual(rewritten);
    expect(after.heads[0]?.previousCheckpoint).toEqual(checkpoints[3]!);
    reopened.close();
  });

  it("folds a long delta chain into a snapshot and drops the chain behind the predecessor", async () => {
    const { dbPath, accepted } = await acceptedFixture();
    const journal = new SqliteAgentRunJournal({ dbPath });
    let handle = journal.openRun(accepted).unwrap();
    const history: StoredMessageV1[] = [];
    let last: AgentRunCheckpointV1 | undefined;
    let previous: AgentRunCheckpointV1 | undefined;
    for (let step = 0; step < 67; step += 1) {
      history.push({ role: "user", content: `step ${step}` });
      previous = last;
      last = createAgentRunCheckpoint({
        messages: [...history],
        loadedCatalogIds: [`catalog-${step}`],
        anthropicThinkingRepaired: true,
        currentTurnUserId: "user-1",
        nativeOutput: { ordinal: step, position: 0 },
      });
      handle = journal.writeCheckpoint(handle, last).unwrap();
    }
    const database = new Database(dbPath, { strict: true });
    const deltas = database
      .query<{ delta: number }, []>(
        "SELECT delta FROM agent_run_wal_events WHERE event_kind = 'checkpoint' ORDER BY sequence",
      )
      .all()
      .map(({ delta }) => delta);
    database.close();
    expect(deltas).toEqual([0, 1]);
    const recovery = journal.loadRecoveryHeads().unwrap();
    expect(recovery.heads[0]?.checkpoint).toEqual(last!);
    expect(recovery.heads[0]?.previousCheckpoint).toEqual(previous!);
    journal.close();
  });

  it("promotes a predecessor that the latest delta builds on", async () => {
    const { dbPath, accepted } = await acceptedFixture();
    const journal = new SqliteAgentRunJournal({ dbPath });
    const opened = journal.openRun(accepted).unwrap();
    const base: StoredMessageV1 = { role: "user", content: "base" };
    const predecessor = createAgentRunCheckpoint({ messages: [base] });
    const latest = createAgentRunCheckpoint({
      messages: [base, { role: "assistant", content: "next" }],
    });
    const first = journal.writeCheckpoint(opened, predecessor).unwrap();
    const second = journal.writeCheckpoint(first, latest).unwrap();
    const promoted = journal.promotePreviousCheckpoint(second, predecessor).unwrap();
    const recovery = journal.loadRecoveryHeads().unwrap();
    expect(recovery.heads[0]?.handle).toEqual(promoted);
    expect(recovery.heads[0]?.checkpoint).toEqual(predecessor);
    expect(recovery.heads[0]?.previousCheckpoint).toBeUndefined();
    journal.close();
  });

  it("refuses the journal of an older release without a reset", async () => {
    const { dbPath } = await fixture();
    const older = new Database(dbPath, { strict: true });
    older.run(`
      CREATE TABLE agent_run_wal_events (request_delivery_id TEXT NOT NULL, payload_json TEXT NOT NULL) STRICT;
      INSERT INTO agent_run_wal_events VALUES ('delivery', '{}');
    `);

    expect(() => new SqliteAgentRunJournal({ dbPath })).toThrow("See MIGRATIONS.md");
    expect(older.query("SELECT COUNT(*) AS count FROM agent_run_wal_events").get()).toEqual({
      count: 1,
    });
    older.close();
  });

  it("rolls back the checkpoint event when the head update fails", async () => {
    const { dbPath, accepted } = await acceptedFixture();
    const journal = new SqliteAgentRunJournal({ dbPath });
    const opened = journal.openRun(accepted).unwrap();
    const database = new Database(dbPath, { strict: true });
    database.run(`
      CREATE TRIGGER reject_agent_run_head_checkpoint
      BEFORE UPDATE OF checkpoint_json ON agent_run_wal_heads
      BEGIN
        SELECT RAISE(ABORT, 'checkpoint head rejected');
      END
    `);

    expect(
      journal
        .writeCheckpoint(opened, createAgentRunCheckpoint({ messages: [] }))
        .match({ ok: () => false, err: () => true }),
    ).toBe(true);
    expect(
      database
        .query<{ count: number }, []>(
          "SELECT COUNT(*) AS count FROM agent_run_wal_events WHERE event_kind = 'checkpoint'",
        )
        .get()?.count,
    ).toBe(0);
    expect(
      database
        .query<{ latest_sequence: number }, []>("SELECT latest_sequence FROM agent_run_wal_heads")
        .get()?.latest_sequence,
    ).toBe(1);
    database.close();
    journal.close();
  });

  it("rejects stale handles", async () => {
    const { dbPath, accepted } = await acceptedFixture();
    const journal = new SqliteAgentRunJournal({ dbPath });
    const opened = journal.openRun(accepted).unwrap();
    journal.writeCheckpoint(opened, createAgentRunCheckpoint({ messages: [] })).unwrap();
    const stale = journal.writeCheckpoint(
      opened,
      createAgentRunCheckpoint({
        messages: [{ role: "user", content: "stale" }],
      }),
    );
    expect(stale.match({ ok: () => null, err: (error) => error })).toBeInstanceOf(
      AgentRunJournalConflict,
    );
    journal.close();
  });

  it("rejects stale and identity-incompatible terminal handles", async () => {
    const { dbPath, accepted } = await acceptedFixture();
    const journal = new SqliteAgentRunJournal({ dbPath });
    const opened = journal.openRun(accepted).unwrap();
    const checkpointed = journal
      .writeCheckpoint(opened, createAgentRunCheckpoint({ messages: [] }))
      .unwrap();
    const handles = [
      opened,
      { ...checkpointed, requestId: "different-request" },
      { ...checkpointed, sessionId: "different-session" },
    ];
    for (const handle of handles) {
      expect(
        journal
          .markTerminal(handle, { outcome: { kind: "completed" } })
          .match({ ok: () => null, err: (error) => error }),
      ).toBeInstanceOf(AgentRunJournalConflict);
    }

    const database = new Database(dbPath, { strict: true });
    expect(
      database
        .query<{ count: number }, []>(
          "SELECT COUNT(*) AS count FROM agent_run_wal_events WHERE event_kind = 'terminal'",
        )
        .get()?.count,
    ).toBe(0);
    database.close();
    journal.close();
  });

  it("validates terminal schemas before writing and checkpoints when recovering", async () => {
    const { dbPath, accepted } = await acceptedFixture();
    const journal = new SqliteAgentRunJournal({ dbPath });
    const opened = journal.openRun(accepted).unwrap();
    expect(
      journal
        .markTerminal(opened, {
          outcome: { kind: "completed" },
          unexpected: true,
        } as unknown as Parameters<SqliteAgentRunJournal["markTerminal"]>[1])
        .match({ ok: () => null, err: (error) => error }),
    ).toBeInstanceOf(AgentRunJournalCodecFailure);

    const database = new Database(dbPath, { strict: true });
    expect(
      database
        .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM agent_run_wal_events")
        .get()?.count,
    ).toBe(1);
    expect(
      database
        .query<{ latest_sequence: number }, []>("SELECT latest_sequence FROM agent_run_wal_heads")
        .get()?.latest_sequence,
    ).toBe(1);
    database.close();

    const checkpoint = {
      ...createAgentRunCheckpoint({ messages: [] }),
      unexpected: true,
    } as unknown as AgentRunCheckpointV1;
    expect(journal.writeCheckpoint(opened, checkpoint).isOk()).toBe(true);
    const recovery = journal.loadRecoveryHeads().unwrap();
    expect(recovery.heads).toEqual([]);
    expect(recovery.resets).toEqual([
      expect.objectContaining({ scope: "run", runId: accepted.requestDeliveryId }),
    ]);
    journal.close();
  });

  it("resets heads with incomplete checkpoint pairs", async () => {
    const { dbPath } = await fixture();
    const first = work();
    const second = work({
      requestDeliveryId: "22222222-2222-4222-8222-222222222222",
      requestId: "request-2",
      sessionId: "session-2",
    });
    insertAccepted(dbPath, first);
    insertAccepted(dbPath, second);
    const journal = new SqliteAgentRunJournal({ dbPath });
    journal.openRun(first);
    journal.openRun(second);
    const database = new Database(dbPath, { strict: true });
    database.run(
      "UPDATE agent_run_wal_heads SET checkpoint_sequence = 2 WHERE request_delivery_id = ?",
      [first.requestDeliveryId],
    );
    database.run(
      "UPDATE agent_run_wal_heads SET checkpoint_json = '{}' WHERE request_delivery_id = ?",
      [second.requestDeliveryId],
    );
    database.close();

    const recovery = journal.loadRecoveryHeads().unwrap();
    expect(recovery.heads).toEqual([]);
    expect(recovery.resets.map((reset) => reset.runId)).toEqual([
      first.requestDeliveryId,
      second.requestDeliveryId,
    ]);
    journal.close();
  });

  it("resets active heads with terminal payloads and terminal heads without them", async () => {
    const { dbPath } = await fixture();
    const first = work();
    const second = work({
      requestDeliveryId: "22222222-2222-4222-8222-222222222222",
      requestId: "request-2",
      sessionId: "session-2",
    });
    insertAccepted(dbPath, first);
    insertAccepted(dbPath, second);
    const journal = new SqliteAgentRunJournal({ dbPath, now: () => 10 });
    const firstHandle = journal.openRun(first).unwrap();
    const secondHandle = journal.openRun(second).unwrap();
    for (const handle of [firstHandle, secondHandle]) {
      journal.markTerminal(handle, { outcome: { kind: "completed" } }).unwrap();
    }
    const database = new Database(dbPath, { strict: true });
    database.run("UPDATE agent_run_wal_heads SET state = 'active' WHERE request_delivery_id = ?", [
      first.requestDeliveryId,
    ]);
    database.run(
      "UPDATE agent_run_wal_heads SET terminal_outcome_json = NULL WHERE request_delivery_id = ?",
      [second.requestDeliveryId],
    );
    database.close();

    const recovery = journal.loadRecoveryHeads().unwrap();
    expect(recovery.heads).toEqual([]);
    expect(recovery.resets).toHaveLength(2);
    journal.close();
  });

  it("resets heads with incoherent sequences or timestamps", async () => {
    const { dbPath } = await fixture();
    const first = work();
    const second = work({
      requestDeliveryId: "22222222-2222-4222-8222-222222222222",
      requestId: "request-2",
      sessionId: "session-2",
    });
    insertAccepted(dbPath, first);
    insertAccepted(dbPath, second);
    const journal = new SqliteAgentRunJournal({ dbPath, now: () => 10 });
    const firstHandle = journal.openRun(first).unwrap();
    journal.writeCheckpoint(firstHandle, createAgentRunCheckpoint({ messages: [] })).unwrap();
    journal.openRun(second);
    const database = new Database(dbPath, { strict: true });
    database.run(
      "UPDATE agent_run_wal_heads SET latest_sequence = 1 WHERE request_delivery_id = ?",
      [first.requestDeliveryId],
    );
    database.run(
      "UPDATE agent_run_wal_heads SET created_at = 20, updated_at = 10 WHERE request_delivery_id = ?",
      [second.requestDeliveryId],
    );
    database.close();

    const recovery = journal.loadRecoveryHeads().unwrap();
    expect(recovery.heads).toEqual([]);
    expect(recovery.resets).toHaveLength(2);
    journal.close();
  });

  it("resets a head whose retained event does not match its checkpoint", async () => {
    const { dbPath, accepted } = await acceptedFixture();
    const journal = new SqliteAgentRunJournal({ dbPath, now: () => 10 });
    const opened = journal.openRun(accepted).unwrap();
    journal.writeCheckpoint(opened, createAgentRunCheckpoint({ messages: [] })).unwrap();
    const database = new Database(dbPath, { strict: true });
    database.run(
      `UPDATE agent_run_wal_events
       SET payload_json = '{}'
       WHERE request_delivery_id = ? AND event_kind = 'checkpoint'`,
      [accepted.requestDeliveryId],
    );
    database.close();

    const recovery = journal.loadRecoveryHeads().unwrap();
    expect(recovery.heads).toEqual([]);
    expect(recovery.resets).toEqual([
      {
        scope: "run",
        runId: accepted.requestDeliveryId,
        reason: "corrupt-payload",
        errorName: "AgentRunJournalCodecFailure",
      },
    ]);
    journal.close();
  });

  it("resets only runs with malformed, future, or corrupt opened payloads", async () => {
    const { dbPath } = await fixture();
    const malformed = work();
    const future = work({
      requestDeliveryId: "22222222-2222-4222-8222-222222222222",
      requestId: "request-2",
      sessionId: "session-2",
    });
    const corrupt = work({
      requestDeliveryId: "33333333-3333-4333-8333-333333333333",
      requestId: "request-3",
      sessionId: "session-3",
    });
    const valid = work({
      requestDeliveryId: "44444444-4444-4444-8444-444444444444",
      requestId: "request-4",
      sessionId: "session-4",
    });
    const acceptedRuns = [malformed, future, corrupt, valid];
    for (const accepted of acceptedRuns) insertAccepted(dbPath, accepted);
    const journal = new SqliteAgentRunJournal({ dbPath, now: () => 10 });
    for (const accepted of acceptedRuns) {
      journal.openRun(accepted).unwrap();
    }
    const database = new Database(dbPath, { strict: true });
    const updateOpenedPayload = database.query<void, [string, string]>(
      `UPDATE agent_run_wal_events
       SET payload_json = ?
       WHERE request_delivery_id = ? AND event_kind = 'opened'`,
    );
    updateOpenedPayload.run("{", malformed.requestDeliveryId);
    updateOpenedPayload.run(SuperJSON.stringify({ version: 2 }), future.requestDeliveryId);
    updateOpenedPayload.run(
      SuperJSON.stringify({ version: 1, unexpected: true }),
      corrupt.requestDeliveryId,
    );
    database.close();

    const recovery = journal.loadRecoveryHeads().unwrap();
    expect(recovery.heads.map((head) => head.handle.runId)).toEqual([valid.requestDeliveryId]);
    expect(recovery.resets.map((reset) => reset.runId)).toEqual([
      malformed.requestDeliveryId,
      future.requestDeliveryId,
      corrupt.requestDeliveryId,
    ]);
    const ownerDatabase = new Database(dbPath, { strict: true });
    expect(
      ownerDatabase
        .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM request_delivery_records")
        .get()?.count,
    ).toBe(4);
    ownerDatabase.close();
    journal.close();
  });

  it("resets one corrupt run without blocking valid recovery", async () => {
    const { dbPath } = await fixture();
    const first = work();
    const second = work({
      requestDeliveryId: "22222222-2222-4222-8222-222222222222",
      requestId: "request-2",
      sessionId: "session-2",
    });
    insertAccepted(dbPath, first);
    insertAccepted(dbPath, second);
    const journal = new SqliteAgentRunJournal({ dbPath });
    journal.openRun(first);
    journal.openRun(second);
    const database = new Database(dbPath, { strict: true });
    database.run(
      "UPDATE agent_run_wal_heads SET checkpoint_json = '{', checkpoint_sequence = 2 WHERE request_delivery_id = ?",
      [first.requestDeliveryId],
    );
    database.close();

    const recovery = journal.loadRecoveryHeads().unwrap();
    expect(recovery.heads.map((head) => head.handle.runId)).toEqual([second.requestDeliveryId]);
    expect(recovery.resets).toEqual([
      {
        scope: "run",
        runId: first.requestDeliveryId,
        reason: "corrupt-payload",
        errorName: "AgentRunJournalCodecFailure",
      },
    ]);
    const ownerDatabase = new Database(dbPath, { strict: true });
    expect(
      ownerDatabase
        .query<{ state: string }, [string]>(
          "SELECT state FROM request_delivery_records WHERE request_delivery_id = ?",
        )
        .get(first.requestDeliveryId)?.state,
    ).toBe("accepted");
    ownerDatabase.close();
    journal.close();
  });

  it("resets all journal tables for an incompatible schema version", async () => {
    const { dbPath, accepted } = await acceptedFixture();
    const journal = new SqliteAgentRunJournal({ dbPath });
    journal.openRun(accepted);
    const database = new Database(dbPath, { strict: true });
    database.run("UPDATE agent_run_wal_metadata SET schema_version = 99 WHERE singleton = 1");
    database.close();

    const recovery = journal.loadRecoveryHeads().unwrap();
    expect(recovery.heads).toEqual([]);
    expect(recovery.resets).toEqual([
      {
        scope: "all",
        reason: "incompatible-schema",
        errorName: "AgentRunJournalSchemaIncompatible",
      },
    ]);
    journal.close();
  });

  it("keeps every run when the tables cannot be read as it opens", async () => {
    const { dbPath, accepted } = await acceptedFixture();
    const journal = new SqliteAgentRunJournal({ dbPath });
    journal.openRun(accepted).unwrap();
    journal.close();
    const run = Database.prototype.run;
    using failing = spyOn(Database.prototype, "run").mockImplementation(function (
      this: Database,
      ...args: Parameters<typeof run>
    ) {
      if (!args[0].includes("CREATE TABLE")) return run.apply(this, args);
      throw Object.assign(new SQLiteError("disk I/O error"), { code: "SQLITE_IOERR_READ" });
    });

    expect(() => new SqliteAgentRunJournal({ dbPath })).toThrow();

    failing.mockRestore();
    const reopened = new SqliteAgentRunJournal({ dbPath });
    expect(reopened.loadRecoveryHeads().unwrap().heads).toHaveLength(1);
    reopened.close();
  });

  it("recreates drifted journal tables without changing accepted work", async () => {
    const { dbPath, accepted } = await acceptedFixture();
    const database = new Database(dbPath, { strict: true });
    database.run(`
      CREATE TABLE agent_run_wal_heads (
        request_delivery_id TEXT PRIMARY KEY NOT NULL
      ) STRICT
    `);
    database.close();

    const journal = new SqliteAgentRunJournal({ dbPath });
    expect(
      journal.openRun(accepted).match({
        ok: () => true,
        err: () => false,
      }),
    ).toBe(true);
    const ownerDatabase = new Database(dbPath, { strict: true });
    expect(
      ownerDatabase
        .query<{ state: string }, [string]>(
          "SELECT state FROM request_delivery_records WHERE request_delivery_id = ?",
        )
        .get(accepted.requestDeliveryId)?.state,
    ).toBe("accepted");
    ownerDatabase.close();
    journal.close();
  });
});
