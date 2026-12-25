import { beforeEach, afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { NativeStore } from "@stanley2058/lilac-native-store/store";
import {
  NativeSearchStore,
  type NativeSearchHitRow,
  type NativeSearchInput,
} from "@stanley2058/lilac-native-store/store-search";
import { NativeSearchService } from "@stanley2058/lilac-surface-native/search";
import { nativeSearchTool } from "../../../src/tool-server/tools/native-search-tools";
import { Discovery } from "../../../src/tool-server/tools/discovery";
import type { DiscoveryService } from "@stanley2058/lilac-conversation-memory/discovery-service";

let db: Database;
let store: NativeStore;
let search: NativeSearchService;
let messages: NativeSearchStore;
beforeEach(() => {
  db = new Database(":memory:");
  store = new NativeStore(db, () => 1000);
  store.initialize().unwrap();
  for (const id of ["owner", "alice", "bob"])
    store
      .upsertUser({
        id,
        providerId: id,
        displayName: id,
        role: id === "owner" ? "owner" : "participant",
        toolMode: "full",
      })
      .unwrap();
  messages = new NativeSearchStore({ db, store });
  search = new NativeSearchService({ store, searchStore: messages });
});
afterEach(() => db.close());
function thread(userId: string, title: string, text: string) {
  const created = store.createThread(userId, { commandId: `create_${title}`, title }).unwrap();
  const input = store
    .acceptInput(userId, {
      threadId: created.id,
      commandId: `input_${title}`,
      text,
      historyGeneration: 0,
      mode: "prompt",
      attachmentIds: [],
      skillIds: [],
    })
    .unwrap();
  return { id: created.id, turnId: input.turnId! };
}

function readAround(
  reader: NativeSearchStore,
  userId: string,
  hit: NativeSearchHitRow,
  surrounding = 1,
) {
  const { threadId, turnId, messageId, ordinal } = hit;
  return reader.readThread(userId, threadId, { turnId, messageId, ordinal, surrounding });
}

describe("native search authority", () => {
  test("filters thread content before limit, pagination, and snippets", () => {
    thread("alice", "secret", "Private needle secret");
    const allowed = thread("bob", "visible", "Visible needle");
    const result = search.userMessages("bob", { query: "needle", limit: 1 }).unwrap();
    expect(result).toHaveLength(1);
    expect(result[0]!.threadId).toBe(allowed.id);
    expect(search.userMessages("owner", { query: "needle", limit: 10 }).unwrap()).toHaveLength(2);
  });

  test("search rows carry the matched message and its turn position", () => {
    const created = thread("alice", "located", "first turn");
    db.query("INSERT INTO native_records VALUES ('turn', 'turn_later', ?, 1, 1001, 1, ?)").run(
      created.id,
      JSON.stringify({
        version: 1,
        value: {
          turnId: "turn_later",
          messages: [
            { id: "m_later", role: "user", parts: [{ type: "text", text: "later needle" }] },
          ],
        },
      }),
    );
    const location = { turnId: "turn_later", messageId: "m_later", turnPosition: 1 };
    expect(messages.searchMessages("alice", { query: "needle", limit: 10 }).unwrap()).toEqual([
      expect.objectContaining(location),
    ]);
    // A malformed visible turn is left out, and the search still finds the rest.
    db.query("INSERT INTO native_records VALUES ('turn', 'turn_bad', ?, 2, 1002, 1, ?)").run(
      created.id,
      JSON.stringify({
        version: 1,
        value: { turnId: "turn_bad", messages: [{ id: "m_bad", role: "user", parts: [1] }] },
      }),
    );
    expect(messages.searchMessages("alice", { query: "needle", limit: 10 }).unwrap()).toEqual([
      expect.objectContaining(location),
    ]);
    db.query("UPDATE native_records SET data_json = '{malformed' WHERE id = 'turn_bad'").run();
    expect(messages.searchMessages("alice", { query: "needle", limit: 10 }).unwrap()).toEqual([
      expect.objectContaining(location),
    ]);
  });
  test("phraseFirst puts older phrase matches ahead of newer scattered ones on every page", () => {
    const created = thread("alice", "You know", "unrelated");
    const append = (id: string, createdAt: number, text: string) =>
      store
        .appendMessage(created.id, 0, created.turnId, {
          id,
          role: "assistant",
          metadata: { createdAt },
          parts: [{ type: "text", text }],
        })
        .unwrap();
    append("phrase_old", 1001, "as You Know already");
    append("phrase_new", 1002, "you know it");
    append("scattered_old", 1003, "know what you want");
    append("scattered_new", 1004, "your unknown");
    const texts = (input: Partial<NativeSearchInput>) =>
      messages
        .searchMessages("alice", { query: "you  know", limit: 10, ...input })
        .unwrap()
        .map((row) => row.text);
    const byDate = [
      "your unknown",
      "know what you want",
      "you know it",
      "as You Know already",
      "unrelated",
    ];
    // The title also has the phrase, which must not lift the messages that do not.
    const byPhrase = [
      "you know it",
      "as You Know already",
      "your unknown",
      "know what you want",
      "unrelated",
    ];
    expect(texts({})).toEqual(byDate);
    expect(texts({ phraseFirst: true })).toEqual(byPhrase);
    expect(texts({ phraseFirst: true, limit: 2, offset: 1 })).toEqual(byPhrase.slice(1, 3));
    expect(texts({ phraseFirst: true, perThread: 1 })).toEqual(["you know it"]);

    // A malformed visible turn is left out, and the search still finds the rest.
    db.query("INSERT INTO native_records VALUES ('turn', 'turn_bad', ?, 2, 1002, 1, ?)").run(
      created.id,
      JSON.stringify({
        version: 1,
        value: { turnId: "turn_bad", messages: [{ id: "m_bad", role: "user", parts: [1] }] },
      }),
    );
    expect(texts({ limit: 4 })).toEqual(byDate.slice(0, 4));
    expect(texts({ phraseFirst: true, limit: 2, offset: 1 })).toEqual(byPhrase.slice(1, 3));
  });
  test("a per-thread cap leaves room for other threads and keeps text matches", () => {
    const quiet = thread("alice", "quiet", "older needle");
    const busy = thread("alice", "needle log", "the needle itself");
    for (let n = 1; n <= 5; n += 1)
      db.query("INSERT INTO native_records VALUES ('turn', ?, ?, ?, 1001, 1, ?)").run(
        `turn_${n}`,
        busy.id,
        n,
        JSON.stringify({
          version: 1,
          value: {
            turnId: `turn_${n}`,
            messages: [
              {
                id: `m_${n}`,
                role: "user",
                parts: [{ type: "text", text: "unrelated" }],
                metadata: { createdAt: Date.now() + n * 1_000 },
              },
            ],
          },
        }),
      );
    const texts = (perThread?: number, query = "needle") =>
      search
        .memoryMessages({ query, limit: 3, ...(perThread ? { perThread } : {}) })
        .unwrap()
        .map((row) => [row.threadId, row.text]);
    expect(texts()).toEqual(Array(3).fill([busy.id, "unrelated"]));
    // Messages that contain the word come first, then the newest one that matches by title.
    expect(texts(2).slice(0, 2)).toEqual(
      expect.arrayContaining([
        [busy.id, "the needle itself"],
        [quiet.id, "older needle"],
      ]),
    );
    expect(texts(2)[2]).toEqual([busy.id, "unrelated"]);
    for (const query of ["log needle", "needle log"])
      expect(texts(1, query)).toEqual([[busy.id, "the needle itself"]]);
  });
  test("memory search covers every retained thread, whoever owns it", () => {
    const mine = thread("alice", "mine", "needle one");
    const theirs = thread("bob", "theirs", "needle two");
    const deleted = thread("bob", "deleted", "needle three");
    const rewinding = thread("bob", "rewinding", "needle four");
    const set = (id: string, field: string, literal: string) =>
      db
        .query(
          `UPDATE native_records SET data_json=json_set(data_json,'$.value.${field}',json(?)) WHERE kind='thread' AND id=?`,
        )
        .run(literal, id);
    set(deleted.id, "deleted", "true");
    set(rewinding.id, "mutationPending", "true");

    const found = () =>
      search
        .memoryMessages({ query: "needle", limit: 10 })
        .unwrap()
        .map((row) => row.threadId)
        .sort();
    const retained = [mine.id, theirs.id].sort();
    expect(found()).toEqual(retained);
    expect(search.userMessages("alice", { query: "needle", limit: 10 }).unwrap()).toHaveLength(1);
    expect(search.canRead("alice", theirs.id)).toBe(false);

    // A malformed turn is left out, whoever can read its thread.
    db.query("INSERT INTO native_records VALUES ('turn', 'turn_bad', ?, 2, 1002, 1, ?)").run(
      mine.id,
      JSON.stringify({
        version: 1,
        value: { turnId: "turn_bad", messages: [{ id: "m_bad", role: "user", parts: [1] }] },
      }),
    );
    expect(found()).toEqual(retained);
  });

  test("share removal revokes content, metadata, and reads immediately", () => {
    const hidden = thread("alice", "secret", "needle");
    store.shareThread("owner", { threadId: hidden.id, userId: "bob", grant: "read" }).unwrap();
    const [hit] = messages.searchMessages("bob", { query: "needle", limit: 10 }).unwrap();
    expect(readAround(messages, "bob", hit!).unwrap()).toHaveLength(1);
    store.shareThread("owner", { threadId: hidden.id, userId: "bob", grant: null }).unwrap();
    expect(readAround(messages, "bob", hit!).isErr()).toBe(true);
    expect(search.userMessages("bob", { query: "needle", limit: 10 }).unwrap()).toEqual([]);
  });
  test("agent data principal remains starter when owner edits", () => {
    const origin = thread("alice", "origin", "hello");
    thread("owner", "private", "ownerneedle");
    const context = {
      serverOwnedRequest: true,
      requestInitiator: { platform: "native" as const, userId: "owner" },
      requestInitiatorSessionId: origin.id,
    };
    const result = nativeSearchTool(search, context, (service, userId) =>
      service.userMessages(userId, { query: "ownerneedle", limit: 10 }),
    ).unwrap();
    expect(result).toEqual([]);
    expect(
      nativeSearchTool(search, { ...context, serverOwnedRequest: false }, (service, userId) =>
        service.userMessages(userId, { query: "hello", limit: 10 }),
      ).isErr(),
    ).toBe(true);
  });
  test("search uses current turn projection and excludes removed turns", () => {
    const origin = thread("alice", "origin", "needle");
    expect(search.userMessages("alice", { query: "needle", limit: 10 }).unwrap()).toHaveLength(1);
    db.query("DELETE FROM native_records WHERE kind='turn' AND thread_id=?").run(origin.id);
    expect(search.userMessages("alice", { query: "needle", limit: 10 }).unwrap()).toEqual([]);
  });
  test("native discovery surrounds only visible matches and validates time windows", () => {
    thread("owner", "secret", "needle private");
    const origin = thread("alice", "origin", "needle visible");
    const result = search.discovery("alice", { query: "needle", surrounding: 2 }).unwrap();
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]!.origin).toEqual({
      kind: "session",
      platform: "native",
      sessionId: origin.id,
      label: "origin",
    });
    expect(result.groups[0]!.entries.flat()[0]!.text).toBe("needle visible");
    expect(search.discovery("alice", { query: "needle", offsetTime: "1d" }).isErr()).toBe(true);
  });
  test("participant discovery never consults global files or external threads", async () => {
    thread("alice", "origin", "needle");
    const result = await search.discoveryWithExternal(
      "alice",
      { query: "needle" },
      {
        searchResult: () => {
          throw new Error("Unauthorized global source");
        },
      },
    );
    expect(result.unwrap().groups).toHaveLength(1);
  });
  test("native tool context never falls back to global discovery", async () => {
    const tool = new Discovery({
      discovery: {
        searchResult: () => {
          throw new Error("Global search must not run");
        },
      } as unknown as DiscoveryService,
    });
    const result = await tool.call(
      "discovery.search",
      { query: "needle" },
      { context: { requestInitiator: { platform: "native", userId: "alice" } } },
    );
    expect(result.isErr()).toBe(true);
  });
  test("indexed native search handles title/text terms, short terms, substrings, and live mutations", () => {
    const first = thread("alice", "Billing Ops", "First invoice approved");
    for (let i = 1; i <= 4; i++) {
      store
        .appendMessage(first.id, 0, first.turnId, {
          id: `msg_billing_${i}`,
          role: "assistant",
          metadata: { createdAt: 1000 + i },
          parts: [{ type: "text", text: `Followup note ${i} with deploy_marker_${i}` }],
        })
        .unwrap();
    }
    thread("alice", "Other Thread", "go check db");

    const titleAndText = messages
      .searchMessages("alice", { query: "billing invoice", limit: 10 })
      .unwrap();
    expect(titleAndText.map((row) => row.text)).toEqual(["First invoice approved"]);

    const titleOnly = messages.searchMessages("alice", { query: "billing", limit: 10 }).unwrap();
    expect(titleOnly).toHaveLength(5);

    const substring = messages.searchMessages("alice", { query: "ploy_mark", limit: 10 }).unwrap();
    expect(substring).toHaveLength(4);

    // Short (< 3 char) terms fallback
    const shortTerms = messages.searchMessages("alice", { query: "go db", limit: 10 }).unwrap();
    expect(shortTerms.map((row) => row.text)).toEqual(["go check db"]);

    const middle = titleOnly.find((row) => row.ordinal === 2)!;
    const window = readAround(messages, "alice", middle).unwrap();
    expect(window.map((row) => row.ordinal)).toEqual([1, 2, 3]);

    const disc = search.discovery("alice", { query: "deploy_marker_2", surrounding: 1 }).unwrap();
    expect(disc.groups).toHaveLength(1);
    expect(disc.groups[0]!.entries[0]!.map((entry) => entry.text)).toEqual([
      "Followup note 1 with deploy_marker_1",
      "Followup note 2 with deploy_marker_2",
      "Followup note 3 with deploy_marker_3",
    ]);

    const startOfThread = search
      .discovery("alice", { query: "First invoice approved", surrounding: 2 })
      .unwrap();
    expect(startOfThread.groups[0]!.entries[0]!.map((entry) => entry.text)).toEqual([
      "First invoice approved",
      "Followup note 1 with deploy_marker_1",
      "Followup note 2 with deploy_marker_2",
      "Followup note 3 with deploy_marker_3",
      "Followup note 4 with deploy_marker_4",
    ]);

    store
      .updateThread("alice", {
        threadId: first.id,
        commandId: "rename_billing",
        title: "Treasury Ops",
      })
      .unwrap();
    expect(messages.searchMessages("alice", { query: "billing", limit: 10 }).unwrap()).toEqual([]);
    expect(
      messages.searchMessages("alice", { query: "treasury", limit: 10 }).unwrap(),
    ).toHaveLength(5);
  });

  test("finds the text of a running answer, and indexes its turn only when a search needs it", () => {
    const running = thread("alice", "Running", "question");
    store
      .appendMessage(running.id, 0, running.turnId, {
        id: "msg_answer",
        role: "assistant",
        parts: [{ type: "text", text: "first_words" }],
      })
      .unwrap();
    const found = (query: string) =>
      messages
        .searchMessages("alice", { query, limit: 10 })
        .unwrap()
        .map((row) => row.text);
    const write = (before: string, after: string) =>
      db
        .query(
          "UPDATE native_records SET data_json = replace(data_json, ?, ?) WHERE kind = 'turn' AND thread_id = ?",
        )
        .run(before, after, running.id);
    const indexed = () =>
      db
        .query("SELECT text FROM temp.native_search_messages WHERE message_id = 'msg_answer'")
        .all();
    expect(found("first_words")).toEqual(["first_words"]);

    write("first_words", "second_words");
    write("second_words", "third_words");
    expect(indexed()).toEqual([{ text: "first_words" }]);

    expect(found("third_words")).toEqual(["third_words"]);
    expect(found("first_words")).toEqual([]);
    expect(indexed()).toEqual([{ text: "third_words" }]);
    const [question] = messages.searchMessages("alice", { query: "question", limit: 1 }).unwrap();
    write("third_words", "fourth_words");
    expect(
      readAround(messages, "alice", question!)
        .unwrap()
        .map((row) => row.text),
    ).toEqual(["question", "fourth_words"]);
  });

  test("lets an answer go on after a search", () => {
    const running = thread("alice", "Running", "question");
    const append = (word: string) =>
      store
        .appendMessage(running.id, 0, running.turnId, {
          id: `msg_${word}`,
          role: "assistant",
          parts: [{ type: "text", text: word }],
        })
        .unwrap();
    const found = (query: string) =>
      messages
        .searchMessages("alice", { query, limit: 10 })
        .unwrap()
        .map((row) => row.text);
    expect(found("question")).toEqual(["question"]);

    append("second_piece");
    append("third_piece");
    expect(found("_piece").sort()).toEqual(["second_piece", "third_piece"]);
  });

  test("preserves SQLite title case folding, rollback recovery, and malformed-thread isolation", () => {
    const unicodeThread = thread("alice", "AΣ漢字", "unrelated message body");
    const unicodeHits = messages.searchMessages("alice", { query: "Σ漢字", limit: 10 }).unwrap();
    expect(unicodeHits.map((row) => row.threadId)).toEqual([unicodeThread.id]);

    // Rollback on a corrupt cold search must not leave temp index state broken
    const freshDb = new Database(":memory:");
    try {
      const freshStore = new NativeStore(freshDb, () => 1000);
      freshStore.initialize().unwrap();
      freshStore
        .upsertUser({
          id: "alice",
          providerId: "alice",
          displayName: "alice",
          role: "participant",
          toolMode: "full",
        })
        .unwrap();
      const freshSearch = new NativeSearchStore({ db: freshDb, store: freshStore });
      const badThread = freshStore
        .createThread("alice", { commandId: "c_bad", title: "Bad" })
        .unwrap();
      const goodThread = freshStore
        .createThread("alice", { commandId: "c_good", title: "Good" })
        .unwrap();
      freshStore
        .acceptInput("alice", {
          threadId: goodThread.id,
          commandId: "in_good",
          text: "healthy searchable message",
          historyGeneration: 0,
          mode: "prompt",
          attachmentIds: [],
          skillIds: [],
        })
        .unwrap();
      freshDb.query("INSERT INTO native_records VALUES ('turn', 'bad_turn', ?, 0, 1000, 1, ?)").run(
        badThread.id,
        JSON.stringify({
          version: 1,
          value: {
            turnId: "bad_turn",
            messages: [
              {
                id: "m_bad",
                role: "user",
                metadata: { authorId: "alice", createdAt: -1 },
                parts: [{ type: "text", text: "corrupt_ts_needle" }],
              },
            ],
          },
        }),
      );

      expect(
        freshSearch.searchMessages("alice", { query: "corrupt_ts_needle", limit: 10 }).isErr(),
      ).toBe(true);
      expect(
        freshSearch.searchMessages("alice", { query: "healthy", limit: 10 }).unwrap(),
      ).toHaveLength(1);
    } finally {
      freshDb.close();
    }

    // Malformed JSON and non-object nested messages/parts in Bob's inaccessible turns must not break Alice
    const bobThread = thread("bob", "Bob Secret", "bob ok");
    db.query(
      "UPDATE native_records SET data_json = '{malformed' WHERE kind = 'turn' AND thread_id = ?",
    ).run(bobThread.id);
    db.query("INSERT INTO native_records VALUES ('turn', 'bob_bad_msg', ?, 1, 1000, 1, ?)").run(
      bobThread.id,
      JSON.stringify({ version: 1, value: { turnId: "bob_bad_msg", messages: ["oops"] } }),
    );
    db.query("INSERT INTO native_records VALUES ('turn', 'bob_bad_part', ?, 2, 1000, 1, ?)").run(
      bobThread.id,
      JSON.stringify({
        version: 1,
        value: { turnId: "bob_bad_part", messages: [{ id: "m_bad_part", parts: ["oops"] }] },
      }),
    );
    db.query("INSERT INTO native_records VALUES ('turn', 'orphan_turn', NULL, 0, 1000, 1, ?)").run(
      JSON.stringify({
        version: 1,
        value: {
          turnId: "orphan_turn",
          messages: [{ id: "m_orphan", role: "user", parts: [{ type: "text", text: "orphan" }] }],
        },
      }),
    );
    const coldSearch = new NativeSearchStore({ db, store });
    db.run("DROP TABLE IF EXISTS temp.native_search_meta");
    expect(readAround(coldSearch, "alice", unicodeHits[0]!).unwrap()).toHaveLength(1);
    expect(
      coldSearch.searchMessages("alice", { query: "unrelated", limit: 10 }).unwrap(),
    ).toHaveLength(1);
    // Warm trigger must also ignore orphan turns with null thread_id
    db.query(
      "INSERT INTO native_records VALUES ('turn', 'orphan_turn_2', NULL, 1, 1000, 1, ?)",
    ).run(
      JSON.stringify({
        version: 1,
        value: {
          turnId: "orphan_turn_2",
          messages: [{ id: "m_orphan2", role: "user", parts: [{ type: "text", text: "orphan2" }] }],
        },
      }),
    );

    // Column affinity must independently preserve numeric starterId, string deleted, and string createdAt
    store
      .upsertUser({
        id: "123",
        providerId: "123",
        displayName: "numeric-user",
        role: "participant",
        toolMode: "full",
      })
      .unwrap();
    db.query(
      "INSERT INTO native_records VALUES ('thread', 't_num_starter', 't_num_starter', 0, 1000, 1, ?)",
    ).run(
      JSON.stringify({
        version: 1,
        value: {
          id: "t_num_starter",
          title: "Numeric Starter",
          deleted: false,
          starterId: 123,
          createdAt: 1000,
        },
      }),
    );
    db.query(
      "INSERT INTO native_records VALUES ('turn', 'turn_num_starter', 't_num_starter', 0, 1000, 1, ?)",
    ).run(
      JSON.stringify({
        version: 1,
        value: {
          turnId: "turn_num_starter",
          messages: [
            {
              id: "m_num_starter",
              role: "user",
              metadata: { authorId: "123", createdAt: 1000 },
              parts: [{ type: "text", text: "affinity_numeric_starter_needle" }],
            },
          ],
        },
      }),
    );
    expect(
      coldSearch
        .searchMessages("123", { query: "affinity_numeric_starter_needle", limit: 10 })
        .unwrap(),
    ).toEqual([]);

    db.query(
      "INSERT INTO native_records VALUES ('thread', 't_str_deleted', 't_str_deleted', 0, 1000, 1, ?)",
    ).run(
      JSON.stringify({
        version: 1,
        value: {
          id: "t_str_deleted",
          title: "String Deleted",
          deleted: "0",
          starterId: "123",
          createdAt: 1000,
        },
      }),
    );
    db.query(
      "INSERT INTO native_records VALUES ('turn', 'turn_str_deleted', 't_str_deleted', 0, 1000, 1, ?)",
    ).run(
      JSON.stringify({
        version: 1,
        value: {
          turnId: "turn_str_deleted",
          messages: [
            {
              id: "m_str_deleted",
              role: "user",
              metadata: { authorId: "123", createdAt: 1000 },
              parts: [{ type: "text", text: "affinity_string_deleted_needle" }],
            },
          ],
        },
      }),
    );
    expect(
      coldSearch
        .searchMessages("123", { query: "affinity_string_deleted_needle", limit: 10 })
        .unwrap(),
    ).toEqual([]);

    const strTsThread = thread("alice", "String Ts", "seed");
    db.query("INSERT INTO native_records VALUES ('turn', 'turn_str_ts', ?, 1, 1001, 1, ?)").run(
      strTsThread.id,
      JSON.stringify({
        version: 1,
        value: {
          turnId: "turn_str_ts",
          messages: [
            {
              id: "m_str_ts",
              role: "user",
              metadata: { authorId: "alice", createdAt: "1001" },
              parts: [{ type: "text", text: "string_ts_needle" }],
            },
          ],
        },
      }),
    );
    expect(
      coldSearch.searchMessages("alice", { query: "string_ts_needle", limit: 10 }).isErr(),
    ).toBe(true);
  });
});
