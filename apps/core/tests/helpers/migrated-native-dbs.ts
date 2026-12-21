import { Database } from "bun:sqlite";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { NativeStore } from "../../src/surface/native/store";
import { NativeSurfaceStore } from "../../src/surface/native/store-surface";
import { SqliteTranscriptStore } from "../../src/transcript/transcript-store";
import { migratedDbTemplate } from "./migrated-db-template";

export const migratedTranscriptDb = migratedDbTemplate((path) =>
  new SqliteTranscriptStore(path).close(),
);

export class TemporaryTranscriptStore extends SqliteTranscriptStore {
  private readonly path: string;

  constructor() {
    const path = migratedTranscriptDb(join(tmpdir(), `transcripts-${crypto.randomUUID()}.sqlite`));
    super(path);
    this.path = path;
  }

  override close(): void {
    super.close();
    rmSync(this.path, { force: true });
  }
}

export const migratedNativeDb = migratedDbTemplate((path) => {
  const database = new Database(path);
  const store = new NativeStore(database);
  store.initialize().unwrap();
  new NativeSurfaceStore(database, store).initialize().unwrap();
  store.close();
});
