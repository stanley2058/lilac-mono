import { WORKFLOW_SCHEMA_VERSION } from "../../src/workflow-migrations";
import type { WorkflowPersistedRow } from "../../src/workflow-persistence-codec";

const fixtureArtifactRow = {
  artifact_id: `workflow-value:${"a".repeat(64)}`,
  blob_ref_json: JSON.stringify({
    version: 1,
    objectId: `b1_${"b".repeat(32)}`,
    sha256: "c".repeat(64),
    byteLength: 1,
  }),
  created_at: 1,
};

const fixtureRunRow = {
  run_id: "fixture-run",
  revision_id: "fixture-revision",
  state: "queued",
  input_schema_json: '{"type":"object"}',
  args_json: "{}",
  args_sha256: "a".repeat(64),
  origin_request_id: null,
  origin_session_id: null,
  origin_client: null,
  origin_user_id: null,
  origin_project_cwd: "/fixture",
  completion_target_json: '{"kind":"detached"}',
  progress_target_json: null,
  terminal_detail: null,
  result_json: null,
  result_artifact_id: null,
  claimed_by: null,
  claimed_at: null,
  created_at: 1,
  started_at: null,
  updated_at: 1,
  terminal_at: null,
};

const fixtureActionRow = {
  action_id: "fixture-action",
  token_sha256: "b".repeat(64),
  run_id: "fixture-run",
  kind: "pause",
  expected_platform: "discord",
  expected_user_id: "fixture-user",
  expected_message_ref_json: null,
  expires_at: 10,
  consumed_at: null,
  consumed_by_platform: null,
  consumed_by_user_id: null,
  created_at: 1,
};

const fixtureRevisionRow = {
  revision_id: "fixture-revision",
  canonical_project_id: "fixture-project",
  canonical_workspace_root: "/fixture",
  scope: "project",
  normalized_path: "fixture.ts",
  name: "fixture",
  snapshot_artifact_id: JSON.stringify({
    artifactId: `workflow-source:${"a".repeat(64)}`,
    blobRef: {
      version: 1,
      objectId: `b1_${"b".repeat(32)}`,
      byteLength: 1,
      sha256: "a".repeat(64),
    },
  }),
  source_sha256: "a".repeat(64),
  input_schema_sha256: "b".repeat(64),
  capability_sha256: "c".repeat(64),
  metadata_json: '{"name":"fixture","description":"Fixture workflow"}',
  input_schema_json: "{}",
  capabilities_json:
    '{"agents":{"maxConcurrent":1,"maxTotal":1},"maxNestingDepth":1,"operationIdleTimeoutMs":1000,"waits":[]}',
  limits_json:
    '{"maxSourceBytes":1,"maxInputBytes":1,"maxOperationOutputBytes":1,"maxResultBytes":1}',
  runtime_version: "lilac-workflow-js-v4",
  created_at: 1,
};

const fixtureOperationRow = {
  run_id: "fixture-run",
  operation_id: "fixture-operation",
  call_site_id: "fixture-call-site",
  parent_operation_id: null,
  phase: null,
  label: null,
  kind: "agent",
  input_json: "{}",
  input_sha256: "d".repeat(64),
  state: "queued",
  attempt: 0,
  request_id: null,
  output_json: null,
  result_artifact_id: null,
  error: null,
  usage_json: null,
  claimed_by: null,
  claimed_at: null,
  created_at: 1,
  started_at: null,
  updated_at: 1,
  terminal_at: null,
};

const fixtureWaitRow = {
  run_id: "fixture-run",
  operation_id: "fixture-operation",
  state: "pending",
  match_kind: "sleep",
  match_json: '{"kind":"sleep"}',
  match_key: "sleep:1",
  due_at: 1,
  deadline_at: null,
  resolver_cursor: null,
  result_json: null,
  resolved_by: null,
  claimed_by: null,
  claimed_at: null,
  created_at: 1,
  updated_at: 1,
  resolved_at: null,
  expiry_cutoff_cursor: null,
  expiry_barrier_id: null,
  expiry_barrier_cursor: null,
  expiry_barrier_requested_at: null,
  expiry_barrier_processed_at: null,
};

const fixtureTriggerRow = {
  trigger_id: "fixture-trigger",
  revision_id: "fixture-revision",
  state: "active",
  kind: "immediate",
  definition_json: '{"kind":"immediate"}',
  args_json: "{}",
  args_sha256: "e".repeat(64),
  scheduling_policy_json: '{"skipMissed":true,"overlap":"coalesce"}',
  origin_json:
    '{"requestId":null,"sessionId":null,"client":null,"userId":null,"projectCwd":"/fixture"}',
  completion_target_json: '{"kind":"detached"}',
  progress_target_json: null,
  next_fire_at: 1,
  last_fire_at: null,
  last_run_id: null,
  claimed_by: null,
  claimed_at: null,
  created_at: 1,
  updated_at: 1,
};

const fixtureBindingRow = {
  run_id: "fixture-run",
  target_json: '{"platform":"discord","channelId":"fixture-channel","replyToMessageId":null}',
  message_ref_json: null,
  last_rendered_sha256: null,
  last_error: null,
  retry_count: 0,
  next_attempt_at: null,
  permanent_failure_json: null,
  created_at: 1,
  updated_at: 1,
};

const fixturePolicyJson = JSON.stringify({
  runId: "fixture-run",
  operationId: "fixture-operation",
  dispatchEpoch: "f".repeat(32),
  profile: "general",
  model: null,
  reasoning: null,
  resolvedModelRequest: {
    spec: "fixture/model",
    provider: "fixture",
    modelId: "model",
    reasoningDisplay: "simple",
  },
  cwd: "/fixture",
  originSession: { requestId: null, sessionId: null, client: null, userId: null },
});

const fixtureDispatchRow = {
  request_id: "fixture-request",
  run_id: "fixture-run",
  operation_id: "fixture-operation",
  dispatch_epoch: "f".repeat(32),
  session_id: "fixture-session",
  platform: "unknown",
  policy_json: fixturePolicyJson,
  owner_id: null,
  owner_heartbeat_at: null,
  active: 1,
  created_at: 1,
  updated_at: 1,
  prompt_published_at: null,
};

const fixtureReceiptRow = {
  request_id: "fixture-request",
  run_id: "fixture-run",
  operation_id: "fixture-operation",
  dispatch_epoch: "f".repeat(32),
  state: "resolved",
  detail: null,
  output_json: '"fixture-output"',
  result_artifact_id: null,
  usage_json: null,
  created_at: 1,
};

const fixtureOutboxRow = {
  outbox_id: "fixture-outbox",
  action_id: "fixture-action",
  run_id: "fixture-run",
  event_type: "evt.workflow.progress.requested",
  payload_json: "{}",
  published_at: null,
  projected_at: null,
  attempt_count: 0,
  next_attempt_at: null,
  last_error: null,
  created_at: 1,
  updated_at: 1,
};

type WorkflowFixtureKind =
  | "artifact"
  | "revision"
  | "run"
  | "operation"
  | "wait"
  | "trigger"
  | "binding"
  | "action"
  | "dispatch"
  | "receipt"
  | "outbox";

function familyFixtureInputs<TKind extends WorkflowFixtureKind>(
  kind: TKind,
  row: WorkflowPersistedRow,
  jsonField: string,
  requiredField: string,
  missingOutcome: "missing-defaulted" | "missing-rejected" = "missing-rejected",
  missingRow: WorkflowPersistedRow = { ...row, [requiredField]: null },
) {
  return {
    current: {
      input: { kind, row, schemaVersion: WORKFLOW_SCHEMA_VERSION },
    },
    legacy: {
      input: { kind, row, schemaVersion: WORKFLOW_SCHEMA_VERSION - 1 },
    },
    [missingOutcome]: {
      input: { kind, row: missingRow, schemaVersion: WORKFLOW_SCHEMA_VERSION },
    },
    "unsupported-version": {
      input: { kind, row, schemaVersion: WORKFLOW_SCHEMA_VERSION + 1 },
    },
    "malformed-serialization": {
      input: { kind, row: { ...row, [jsonField]: "{" }, schemaVersion: WORKFLOW_SCHEMA_VERSION },
    },
    "corrupt-fields": {
      input: { kind, row: { ...row, unexpected_field: 1 }, schemaVersion: WORKFLOW_SCHEMA_VERSION },
    },
  } as const;
}

export const workflowPersistenceRowFamilyFixtures = {
  artifact: familyFixtureInputs("artifact", fixtureArtifactRow, "blob_ref_json", "artifact_id"),
  revision: familyFixtureInputs("revision", fixtureRevisionRow, "metadata_json", "revision_id"),
  run: familyFixtureInputs("run", fixtureRunRow, "args_json", "run_id"),
  operation: familyFixtureInputs("operation", fixtureOperationRow, "input_json", "operation_id"),
  wait: familyFixtureInputs("wait", fixtureWaitRow, "match_json", "operation_id"),
  trigger: familyFixtureInputs("trigger", fixtureTriggerRow, "definition_json", "trigger_id"),
  binding: familyFixtureInputs("binding", fixtureBindingRow, "target_json", "run_id"),
  action: familyFixtureInputs(
    "action",
    {
      ...fixtureActionRow,
      expected_message_ref_json:
        '{"platform":"discord","channelId":"fixture-channel","messageId":"fixture-message"}',
    },
    "expected_message_ref_json",
    "action_id",
    "missing-defaulted",
    fixtureActionRow,
  ),
  dispatch: familyFixtureInputs("dispatch", fixtureDispatchRow, "policy_json", "request_id"),
  receipt: familyFixtureInputs("receipt", fixtureReceiptRow, "output_json", "request_id"),
  outbox: familyFixtureInputs("outbox", fixtureOutboxRow, "payload_json", "outbox_id"),
} as const;

export const workflowPersistenceRowCodecCases = {
  current: {
    input: { kind: "run", row: fixtureRunRow, schemaVersion: WORKFLOW_SCHEMA_VERSION },
    outcome: "ok",
    provenance: "current",
  },
  legacy: {
    input: { kind: "run", row: fixtureRunRow, schemaVersion: WORKFLOW_SCHEMA_VERSION - 1 },
    outcome: "ok",
    provenance: "migrated",
  },
  "missing-defaulted": {
    input: { kind: "action", row: fixtureActionRow, schemaVersion: WORKFLOW_SCHEMA_VERSION },
    outcome: "ok",
    provenance: "missing-defaulted",
  },
  "unsupported-version": {
    input: { kind: "run", row: fixtureRunRow, schemaVersion: WORKFLOW_SCHEMA_VERSION + 1 },
    outcome: "error",
  },
  "malformed-serialization": {
    input: {
      kind: "run",
      row: { ...fixtureRunRow, args_json: "{" },
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
    },
    outcome: "error",
  },
  "corrupt-fields": {
    input: {
      kind: "run",
      row: { ...fixtureRunRow, state: "invalid" },
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
    },
    outcome: "error",
  },
} as const;
