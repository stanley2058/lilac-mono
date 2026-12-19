import { tmpdir } from "node:os";
import { join } from "node:path";

import { DurableWorkflowStore } from "../../src/workflow/durable-workflow-store";
import { migratedDbTemplate } from "./migrated-db-template";

const copyWorkflowDb = migratedDbTemplate((path) => new DurableWorkflowStore(path).close());

/** Puts an empty, fully migrated workflow database at `path` unless a file is already there. */
export function migratedWorkflowDb(
  path = join(tmpdir(), `workflow-${crypto.randomUUID()}.sqlite`),
): string {
  return copyWorkflowDb(path);
}
