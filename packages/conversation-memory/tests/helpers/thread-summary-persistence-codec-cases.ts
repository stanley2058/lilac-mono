import type { PersistedConversationThreadSummaryRow } from "../../src/thread-summary-persistence-codec";

const fixtureCurrentRow = {
  thread_id: "thread-current",
  title: "Current",
  brief: "Current brief",
  topics_json: '["runtime"]',
  retrieval_hints_json: "[]",
  aboutness_json:
    '{"domains":[],"situations":[],"complaintTargets":[],"entities":[],"userWouldAskForThisAs":[]}',
  importance: "medium",
  importance_reasons_json: "[]",
  created_at: 1,
  updated_at: 2,
  summary_format_version: 1,
} as const satisfies PersistedConversationThreadSummaryRow;

export const conversationThreadSummaryRowCodecCases = {
  current: { input: fixtureCurrentRow, outcome: "ok", provenance: "current" },
  legacy: {
    input: { ...fixtureCurrentRow, thread_id: "thread-legacy", summary_format_version: null },
    outcome: "error",
    errorTag: "CorruptPersistedFields",
    issueCode: "invalid-row-version",
  },
  "missing-defaulted": {
    input: { ...fixtureCurrentRow, thread_id: "thread-missing", retrieval_hints_json: null },
    outcome: "ok",
    provenance: "missing-defaulted",
  },
  "unsupported-version": {
    input: { ...fixtureCurrentRow, thread_id: "thread-unsupported", summary_format_version: 2 },
    outcome: "error",
    errorTag: "UnsupportedVersion",
    issueCode: "unsupported-version",
  },
  "malformed-serialization": {
    input: { ...fixtureCurrentRow, thread_id: "thread-malformed", topics_json: "{" },
    outcome: "error",
    errorTag: "MalformedSerialization",
    issueCode: "malformed-json",
  },
  "corrupt-fields": {
    input: { ...fixtureCurrentRow, thread_id: "thread-corrupt", topics_json: '["runtime",1]' },
    outcome: "error",
    errorTag: "CorruptPersistedFields",
    issueCode: "mixed-string-array",
  },
} as const;
