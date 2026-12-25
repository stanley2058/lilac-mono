import { encodeWorkflowValueArtifact } from "../../src/workflow-artifact-persistence-codec";
import { canonicalJson, sha256 } from "../../src/workflow-definition";
import type { JsonValue } from "../../src/workflow-domain";

const fixtureValue: JsonValue = { nested: ["fixture", 1, true] };
const fixturePayload = canonicalJson(fixtureValue);
const fixtureHash = sha256(fixturePayload);
const fixtureCurrent = encodeWorkflowValueArtifact(fixtureValue).encoded;
const fixtureMissingEncoding = canonicalJson({
  format: "lilac-workflow-value",
  value: fixtureValue,
  version: 1,
});

export const workflowValueArtifactCodecCases = {
  current: {
    input: {
      encoded: fixtureCurrent,
      expectedHash: fixtureHash,
      maxValueBytes: 1024,
    },
    outcome: "ok",
    provenance: "current",
  },
  legacy: {
    input: {
      encoded: fixturePayload,
      expectedHash: fixtureHash,
      maxValueBytes: 1024,
    },
    outcome: "ok",
    provenance: "migrated",
  },
  "missing-defaulted": {
    input: {
      encoded: fixtureMissingEncoding,
      expectedHash: fixtureHash,
      maxValueBytes: 1024,
    },
    outcome: "ok",
    provenance: "missing-defaulted",
  },
  "unsupported-version": {
    input: {
      encoded: canonicalJson({
        encoding: "canonical-json",
        format: "lilac-workflow-value",
        value: fixtureValue,
        version: 2,
      }),
      expectedHash: fixtureHash,
      maxValueBytes: 1024,
    },
    outcome: "error",
  },
  "malformed-serialization": {
    input: {
      encoded: "{",
      expectedHash: fixtureHash,
      maxValueBytes: 1024,
    },
    outcome: "error",
  },
  "corrupt-fields": {
    input: {
      encoded: canonicalJson({
        encoding: "unknown",
        format: "lilac-workflow-value",
        value: fixtureValue,
        version: 1,
      }),
      expectedHash: fixtureHash,
      maxValueBytes: 1024,
    },
    outcome: "error",
  },
} as const;
