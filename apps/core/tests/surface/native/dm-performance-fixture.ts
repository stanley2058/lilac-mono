import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { NativeStore } from "../../../src/surface/native/store";

type SeedThread = ReturnType<ReturnType<NativeStore["createThread"]>["unwrap"]>;

/**
 * Replaces each thread's records with `count` completed turns. SQLite expands one JSON template per kind:
 * a quoted "$i" becomes a number and $id, inside a longer string, a zero-padded suffix. Kinds and threads
 * go in key order, so most index inserts append. Seeded turns hold no questions, so the question trigger stays out of the bulk insert.
 */
function seedTurns(db: Database, store: NativeStore, threads: SeedThread[], count: number) {
  const seeds = threads.map((thread) => {
    const receipt = store
      .acceptInput("owner", {
        threadId: thread.id,
        commandId: `seed-${thread.id}`,
        historyGeneration: 0,
        text: "seed",
        mode: "prompt",
        attachmentIds: [],
        skillIds: [],
      })
      .unwrap();
    const input = store.getInput(receipt.inputId).unwrap();
    const window = store.sync("owner", thread.id).unwrap();
    if (window.kind !== "window" || window.slots[0]?.kind !== "ready")
      throw new Error("Missing seed turn");
    return { threadId: thread.id, input, turn: window.slots[0] };
  });
  const trigger = db
    .query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_temp_schema WHERE name='native_questions_insert'",
    )
    .get();
  if (!trigger) throw new Error("Missing question trigger");
  db.transaction(() => {
    db.run("DROP TRIGGER temp.native_questions_insert");
    for (const { threadId } of seeds)
      db.query("DELETE FROM native_records WHERE thread_id=? AND kind IN ('input','turn')").run(
        threadId,
      );
    const templates = seeds.flatMap(({ threadId, input, turn }) => {
      const prefix = threadId.slice(0, 8);
      const turnId = `${prefix}-turn-$id`;
      return [
        {
          kind: "input",
          threadId,
          value: {
            ...input,
            id: `${prefix}-input-$id`,
            turnId,
            requestId: `${prefix}-request-$id`,
            position: "$i",
            createdAt: "$i",
            completedAt: "$completed",
            state: "admitted",
          },
        },
        {
          kind: "turn",
          threadId,
          value: {
            ...turn,
            slotId: turnId,
            turnId,
            position: "$i",
            messages: turn.messages.map((message) => ({
              ...message,
              metadata: { ...message.metadata, createdAt: "$i" },
            })),
            state: "complete",
          },
        },
      ];
    });
    const key = (template: (typeof templates)[number]) => `${template.kind} ${template.threadId}`;
    templates.sort((left, right) => (key(left) < key(right) ? -1 : 1));
    for (const { kind, threadId, value } of templates) {
      const json = JSON.stringify({ kind, value })
        .replaceAll('"$completed"', `',iif(i<${count - 10},i,i+1),'`)
        .replaceAll('"$i"', "',i,'")
        .replaceAll("$id", "',id,'");
      db.run(`
        WITH RECURSIVE
          digits(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM digits WHERE i<999),
          rows(i) AS NOT MATERIALIZED (
            SELECT high.i*1000+low.i FROM digits high CROSS JOIN digits low WHERE high.i<${count / 1000}
          ),
          turns(i,id) AS NOT MATERIALIZED (SELECT i,substr(1000000+i,2) FROM rows)
        INSERT INTO native_records(kind,id,thread_id,position,format_version,data_json,updated_at)
        SELECT '${kind}','${threadId.slice(0, 8)}-${kind}-'||id,'${threadId}',i,1,concat('${json}'),i FROM turns`);
    }
    db.run(trigger.sql.replace("CREATE TRIGGER", "CREATE TEMP TRIGGER"));
  })();
}

/** Registers the bounded-read test for one history size. Each size runs in its own file or group. */
export function testDmPerformance(count: number) {
  test(`DM recent-history reads stay bounded at ${count} retained turns`, () => {
    const db = new Database(":memory:");
    const store = new NativeStore(db, () => count + 1);
    store.initialize().unwrap();
    store
      .upsertUser({
        id: "owner",
        providerId: "owner",
        displayName: "Owner",
        role: "owner",
        toolMode: "full",
      })
      .unwrap();
    const dm = store.ensureDirectThread("owner").unwrap();
    const ordinary = store.createThread("owner", { commandId: "ordinary" }).unwrap();
    const threads = [dm, ordinary];
    seedTurns(db, store, threads, count);
    const times: Record<
      string,
      {
        selectionP95: number;
        windowP95: number;
        cancelMs: number;
        submitMs: number;
        receiptsMs: number;
        bytes: number;
      }
    > = {};
    for (const thread of threads) {
      const selection: number[] = [];
      const sessionSelection: number[] = [];
      const windows: number[] = [];
      let bytes = 0;
      for (let run = 0; run < 21; run++) {
        const start = performance.now();
        expect(store.selectCanonicalInput(thread.id, { since: count - 3 }).unwrap()?.position).toBe(
          count - 3,
        );
        selection.push(performance.now() - start);
        if (thread.kind === "dm") {
          const sessionStart = performance.now();
          expect(
            store.selectSessionStartInput(thread.id, { gapMs: 0, at: count - 1 }).unwrap()
              ?.position,
          ).toBe(count - 10);
          sessionSelection.push(performance.now() - sessionStart);
        }
        const opened = performance.now();
        const reply = store.sync("owner", thread.id).unwrap();
        windows.push(performance.now() - opened);
        if (reply.kind !== "window") throw new Error("Expected recent window");
        expect(reply.slots).toHaveLength(6);
        expect(reply.slots[0]?.kind).toBe("deferred");
        bytes = new TextEncoder().encode(JSON.stringify(reply)).length;
        expect(bytes).toBeLessThan(16_000);
      }
      if (thread.kind === "dm") {
        expect(sessionSelection.slice(1).sort((a, b) => a - b)[18]!).toBeLessThan(50);
        const outlineStart = performance.now();
        expect(
          store.outline("owner", thread.id, { dmContextGapMs: 0 }).unwrap().positions,
        ).toHaveLength(256);
        expect(performance.now() - outlineStart).toBeLessThan(200);
      }
      const sent = performance.now();
      const pending = store
        .acceptInput("owner", {
          threadId: thread.id,
          commandId: `stop-${thread.id}`,
          historyGeneration: 0,
          text: "pending",
          mode: "prompt",
          attachmentIds: [],
          skillIds: [],
        })
        .unwrap();
      const submitMs = performance.now() - sent;
      const receiptStart = performance.now();
      expect(
        store.listInputReceipts("owner", thread.id, { afterRevision: 0 }).unwrap(),
      ).toHaveLength(1);
      const receiptsMs = performance.now() - receiptStart;
      const stopped = performance.now();
      store.cancelRun("owner", thread.id).unwrap();
      const cancelMs = performance.now() - stopped;
      expect(store.getInput(pending.inputId).unwrap().state).toBe("canceled");
      expect(store.selectCanonicalInput(thread.id, { since: count - 3 }).unwrap()?.position).toBe(
        count - 3,
      );
      times[thread.kind ?? "ordinary"] = {
        selectionP95: selection.slice(1).sort((a, b) => a - b)[18]!,
        windowP95: windows.slice(1).sort((a, b) => a - b)[18]!,
        bytes,
        cancelMs,
        submitMs,
        receiptsMs,
      };
    }
    console.info(JSON.stringify({ retainedTurns: count, ...times }));
    store.close();
  }, 30_000);
}
