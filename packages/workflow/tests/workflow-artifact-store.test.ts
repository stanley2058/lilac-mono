import { describe, expect, it } from "bun:test";

import { DurableWorkflowStore } from "../src/durable-workflow-store";
import { decodeWorkflowValueArtifact } from "../src/workflow-artifact-persistence-codec";
import {
  readWorkflowValueArtifact,
  writeWorkflowValueArtifact,
  WorkflowArtifactValueTooLarge,
} from "../src/workflow-artifact-store";
import { createWorkflowTestBlobStore } from "./workflow-test-blob-store";
import type { JsonValue } from "../src/workflow-domain";
import { migratedWorkflowDb } from "./helpers/migrated-workflow-db";
import { workflowValueArtifactCodecCases } from "./helpers/workflow-artifact-persistence-codec-cases";

describe("workflow artifact store", () => {
  it("decodes current, legacy, and defaulted value artifacts and rejects the rest", () => {
    for (const fixture of Object.values(workflowValueArtifactCodecCases)) {
      const decoded = decodeWorkflowValueArtifact(fixture.input);
      expect(decoded.status).toBe(fixture.outcome);
      expect(decoded.map(({ provenance }) => provenance).unwrapOr(undefined)).toBe(
        "provenance" in fixture ? fixture.provenance : undefined,
      );
    }
  });

  it("stores one durable blob for one content-addressed value identity", async () => {
    const blobStore = await createWorkflowTestBlobStore();
    const workflowStore = new DurableWorkflowStore(migratedWorkflowDb());
    const value: JsonValue = { nested: ["same", 1, true] };

    const first = await writeWorkflowValueArtifact({
      blobStore,
      workflowStore,
      value,
      maxBytes: 4_096,
      now: () => 10,
    });
    const second = await writeWorkflowValueArtifact({
      blobStore,
      workflowStore,
      value,
      maxBytes: 4_096,
      now: () => 20,
    });

    expect(first.status).toBe("ok");
    expect(second.status).toBe("ok");
    if (first.status === "error" || second.status === "error") return;
    expect(second.value).toEqual(first.value);
    expect(workflowStore.getWorkflowArtifact(first.value.artifactId).unwrap()).toEqual(first.value);

    const read = await readWorkflowValueArtifact({
      blobStore,
      reference: first.value,
      maxBytes: 4_096,
    });
    expect(read.unwrap()).toEqual(value);
    workflowStore.close();
  });

  it("keeps the canonical value size contract", async () => {
    const blobStore = await createWorkflowTestBlobStore();
    const workflowStore = new DurableWorkflowStore(migratedWorkflowDb());
    const written = await writeWorkflowValueArtifact({
      blobStore,
      workflowStore,
      value: "too large",
      maxBytes: 1,
    });
    expect(written.status).toBe("error");
    if (written.status === "error")
      expect(written.error).toBeInstanceOf(WorkflowArtifactValueTooLarge);
    workflowStore.close();
  });
});
