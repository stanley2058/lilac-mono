import { tmpdir } from "node:os";
import { join } from "node:path";

import { DurableWorkflowStore } from "../../src/workflow/durable-workflow-store";
import { migratedDbTemplate } from "../../../../packages/utils/tests/helpers/migrated-db-template";

const copyWorkflowDb = migratedDbTemplate((path) => new DurableWorkflowStore(path).close());

export function migratedWorkflowDb(
  path = join(tmpdir(), `workflow-${crypto.randomUUID()}.sqlite`),
): string {
  return copyWorkflowDb(path);
}
