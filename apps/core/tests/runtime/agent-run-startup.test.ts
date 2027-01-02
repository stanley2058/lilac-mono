import {
  coreRequestDeliveryCodecs,
  RequestDeliverySqliteFailure,
  SqliteRequestDeliveryStore,
} from "@stanley2058/lilac-request-delivery";
import {
  AgentRunJournalSqliteFailure,
  createAgentRunCheckpoint,
  SqliteAgentRunJournal,
} from "@stanley2058/lilac-request-delivery/agent-run-journal";
import type { StoredMessageV1 } from "@stanley2058/lilac-event-bus";
import { SqliteTranscriptStore } from "@stanley2058/lilac-transcript/transcript-store";
import { Result } from "better-result";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ownsDeferredQuestion } from "../../src/runtime/agent-run-recovery";
import { loadAgentRunStartupRecovery } from "../../src/runtime/agent-run-startup";

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const logger = { warn: () => undefined, error: () => undefined };
function imageMessage(byteLength: number): StoredMessageV1 {
  return {
    role: "user",
    content: [
      {
        type: "blob",
        mediaType: "image/png",
        blob: {
          version: 1,
          objectId: `b1_${"11".repeat(16)}`,
          sha256: "22".repeat(32),
          byteLength,
        },
      },
    ],
  };
}

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "lilac-agent-run-startup-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const dbPath = path.join(directory, "request-delivery.db");
  const store = new SqliteRequestDeliveryStore({ dbPath, codecs: coreRequestDeliveryCodecs });
  cleanups.push(() => store.close());
  let written = 0;
  const journal = new SqliteAgentRunJournal({ dbPath, now: () => (written += 1) });
  cleanups.push(() => journal.close());
  const transcriptStore = new SqliteTranscriptStore(path.join(directory, "transcripts.db"));
  cleanups.push(() => transcriptStore.close());

  function beginRun(name: string, message: StoredMessageV1 = { role: "user", content: name }) {
    const owner = {
      requestDeliveryId: crypto.randomUUID(),
      requestId: `request-${name}`,
      sessionId: `session-${name}`,
    };
    const { requestDeliveryId, requestId, sessionId } = owner;
    const headers = {
      request_id: requestId,
      session_id: sessionId,
      request_client: "discord" as const,
    };
    const data = { requestDeliveryId, queue: "prompt" as const, messages: [] };
    store
      .prepare({
        requestDeliveryId,
        requestId,
        envelope: { headers, data },
        inputHandles: [],
        createdAt: 1,
      })
      .unwrap();
    store
      .accept({
        requestDeliveryId,
        work: { ...owner, requestClient: "discord", headers, data },
        inputReferences: [],
        acceptedAt: 2,
      })
      .unwrap();
    journal
      .writeCheckpoint(
        journal.openRun(owner).unwrap(),
        createAgentRunCheckpoint({ messages: [message] }),
      )
      .unwrap();
    return requestDeliveryId;
  }

  const waits: number[] = [];
  let now = 0;
  const load = () =>
    loadAgentRunStartupRecovery({
      journal,
      requestDeliveryStore: store,
      transcriptStore,
      logger,
      retryClock: {
        now: () => now,
        sleep: async (ms) => {
          now += ms;
          waits.push(ms);
        },
      },
    });
  return { beginRun, journal, load, store, transcriptStore, waits };
}

const journalFailure = new AgentRunJournalSqliteFailure({
  code: "SQLITE_IOERR",
  message: "injected journal read failure",
});

describe("recovery of the stored progress of runs at the start", () => {
  it("keeps deferred questions only for the same accepted, nonterminal turn", async () => {
    const { beginRun, journal, store } = await fixture();
    const requestDeliveryId = beginRun("one");
    const call = { requestDeliveryId, requestId: "request-one", sessionId: "session-one" };
    const owns = () => ownsDeferredQuestion(store, journal, call);
    expect(owns().unwrap()).toBe(true);
    expect(ownsDeferredQuestion(store, journal, { ...call, sessionId: "other" }).unwrap()).toBe(
      false,
    );
    expect(ownsDeferredQuestion(store, journal, { ...call, requestId: "other" }).unwrap()).toBe(
      false,
    );
    spyOn(journal, "isTerminal").mockReturnValueOnce(Result.err(journalFailure));
    expect(owns().match({ ok: () => undefined, err: (error) => error.code })).toBe("SQLITE_IOERR");
    spyOn(store, "load").mockReturnValueOnce(
      Result.err(new RequestDeliverySqliteFailure({ code: "SQLITE_BUSY", message: "busy" })),
    );
    expect(owns().match({ ok: () => undefined, err: (error) => error.code })).toBe("SQLITE_BUSY");
    const [head] = journal.loadRecoveryHeads().unwrap().heads;
    journal.markTerminal(head!.handle, { outcome: { kind: "cancelled" } }).unwrap();
    expect(owns().unwrap()).toBe(false);
  });

  it("reads the journal again after a failed read, and keeps every run", async () => {
    const { beginRun, journal, load, waits } = await fixture();
    const runs = [beginRun("one"), beginRun("two")];
    spyOn(journal, "loadRecoveryHeads").mockReturnValueOnce(Result.err(journalFailure));

    const recovery = (await load()).unwrap();

    expect(new Set(recovery.join.heads.keys())).toEqual(new Set(runs));
    expect(recovery.join.heads.get(runs[0]!)?.checkpoint?.messages).toHaveLength(1);
    expect(waits).toHaveLength(1);
  });

  it("reads a request again whose record could not be read, and keeps its run", async () => {
    const { beginRun, journal, load, store } = await fixture();
    const run = beginRun("one");
    spyOn(store, "load").mockReturnValueOnce(
      Result.err(new RequestDeliverySqliteFailure({ code: "SQLITE_IOERR", message: "injected" })),
    );

    expect([...(await load()).unwrap().join.heads.keys()]).toEqual([run]);
    expect(journal.loadRecoveryHeads().unwrap().heads).toHaveLength(1);
  });

  it("fails while the journal stays unreadable, and leaves the stored progress alone", async () => {
    const { beginRun, journal, load } = await fixture();
    beginRun("one");
    const reads = spyOn(journal, "loadRecoveryHeads").mockReturnValue(Result.err(journalFailure));

    expect((await load()).match({ ok: () => null, err: (error) => error })).toBe(journalFailure);

    expect(reads.mock.calls.length).toBeGreaterThan(2);
    reads.mockRestore();
    expect(journal.loadRecoveryHeads().unwrap().heads).toHaveLength(1);
  });

  it("goes on with every other run when one cannot be reset", async () => {
    const { beginRun, journal, load } = await fixture();
    const kept = beginRun("kept");
    const damaged = beginRun("damaged");
    const heads = journal
      .loadRecoveryHeads()
      .unwrap()
      .heads.map((head) =>
        head.handle.runId === damaged
          ? { ...head, handle: { ...head.handle, requestId: "another-request" } }
          : head,
      );
    spyOn(journal, "loadRecoveryHeads").mockReturnValue(Result.ok({ heads, resets: [] }));
    spyOn(journal, "resetRun").mockReturnValue(Result.err(journalFailure));

    const recovery = (await load()).unwrap();

    expect(recovery.journal).toBe(journal);
    expect([...recovery.join.heads.keys()]).toEqual([kept]);
  });

  it("discards only the run whose checkpoint blobs are unusable", async () => {
    const { beginRun, journal, load, transcriptStore } = await fixture();
    const kept = beginRun("kept", imageMessage(4));
    beginRun("damaged", imageMessage(5));

    expect([...(await load()).unwrap().join.heads.keys()]).toEqual([kept]);
    expect(
      journal
        .loadRecoveryHeads()
        .unwrap()
        .heads.map((head) => head.handle.runId),
    ).toEqual([kept]);
    expect(transcriptStore.releaseAgentRunCheckpointBlobs({ requestDeliveryId: kept }).isOk()).toBe(
      true,
    );
  });
});
