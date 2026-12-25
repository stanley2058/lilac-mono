import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SqliteTranscriptStore } from "../../src/transcript-store";
import { migratedDbTemplate } from "../../../utils/tests/helpers/migrated-db-template";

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

  [Symbol.dispose](): void {
    this.close();
  }
}
