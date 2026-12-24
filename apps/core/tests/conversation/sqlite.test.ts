import { Database } from "bun:sqlite";
import { afterEach, beforeEach, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConversationThreadStore } from "@stanley2058/lilac-conversation-memory/thread-store";
import { DiscoveryService } from "@stanley2058/lilac-conversation-memory/discovery-service";
import { NativeStore } from "@stanley2058/lilac-native-store/store";
import { DiscordSearchStore } from "@stanley2058/lilac-discord-store/discord-search-store";
import { DiscordSurfaceStore } from "@stanley2058/lilac-discord-store/discord-surface-store";
import { SqliteTranscriptStore } from "@stanley2058/lilac-transcript/transcript-store";
import { DurableWorkflowStore } from "@stanley2058/lilac-workflow/durable-workflow-store";

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "lilac-sqlite-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const stores: Record<string, (dbPath: string) => { close(): unknown }> = {
  native: (dbPath) => {
    const store = new NativeStore(new Database(dbPath));
    store.initialize().unwrap();
    return store;
  },
  transcripts: (dbPath) => new SqliteTranscriptStore(dbPath),
  workflows: (dbPath) => new DurableWorkflowStore(dbPath),
  "discord search": (dbPath) => new DiscordSearchStore(dbPath),
  "discord surface": (dbPath) => new DiscordSurfaceStore(dbPath),
  "conversation threads": (dbPath) => new ConversationThreadStore(dbPath),
  discovery: (dbPath) => {
    const service = new DiscoveryService({ dbPath, dataDir: directory });
    return { close: () => service.closeResult().unwrap() };
  },
};

for (const [name, open] of Object.entries(stores)) {
  test(`an open read does not block a write to the ${name} store`, () => {
    const dbPath = path.join(directory, "store.db");
    // An existing file keeps its journal mode until a store changes it.
    new Database(dbPath).close();
    const store = open(dbPath);
    try {
      using reader = new Database(dbPath);
      reader.run("BEGIN");
      reader.query("SELECT name FROM sqlite_master").all();
      using writer = new Database(dbPath);
      writer.run("CREATE TABLE written_during_read (value)");
      reader.run("COMMIT");
    } finally {
      store.close();
    }
  });
}
