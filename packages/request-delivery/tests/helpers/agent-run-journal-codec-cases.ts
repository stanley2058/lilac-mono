import SuperJSON from "superjson";

const checkpointFixture = SuperJSON.stringify({
  version: 1,
  messages: [{ role: "user", content: "recover" }],
  retainedRequestDeliveries: [],
});

export const agentRunOpenedPayloadCodecCases = {
  current: {
    input: SuperJSON.stringify({ version: 1 }),
    outcome: "ok",
    provenance: "current",
  },
  legacy: {
    input: SuperJSON.stringify({ version: 0 }),
    outcome: "error",
  },
  "missing-defaulted": {
    input: SuperJSON.stringify({}),
    outcome: "error",
  },
  "unsupported-version": {
    input: SuperJSON.stringify({ version: 2 }),
    outcome: "error",
  },
  "malformed-serialization": { input: "{", outcome: "error" },
  "corrupt-fields": {
    input: SuperJSON.stringify({ version: 1, unexpected: true }),
    outcome: "error",
  },
} as const;

export const agentRunCheckpointPayloadCodecCases = {
  current: { input: checkpointFixture, outcome: "ok", provenance: "current" },
  legacy: {
    input: SuperJSON.stringify({ version: 0, messages: [], retainedRequestDeliveries: [] }),
    outcome: "error",
  },
  "missing-defaulted": {
    input: SuperJSON.stringify({ version: 1, messages: [] }),
    outcome: "error",
  },
  "unsupported-version": {
    input: SuperJSON.stringify({ version: 2, messages: [], retainedRequestDeliveries: [] }),
    outcome: "error",
  },
  "malformed-serialization": { input: "{", outcome: "error" },
  "corrupt-fields": {
    input: SuperJSON.stringify({
      version: 1,
      messages: [{ role: "invalid", content: "recover" }],
      retainedRequestDeliveries: [],
    }),
    outcome: "error",
  },
} as const;

export const agentRunCheckpointDeltaPayloadCodecCases = {
  current: {
    input: SuperJSON.stringify({
      version: 2,
      keep: 1,
      append: [{ role: "assistant", content: "continued" }],
      retainedRequestDeliveries: [],
    }),
    outcome: "ok",
    provenance: "current",
  },
  legacy: { input: checkpointFixture, outcome: "error" },
  "missing-defaulted": {
    input: SuperJSON.stringify({ version: 2, keep: 1, append: [] }),
    outcome: "error",
  },
  "unsupported-version": {
    input: SuperJSON.stringify({ version: 3, keep: 1, append: [], retainedRequestDeliveries: [] }),
    outcome: "error",
  },
  "malformed-serialization": { input: "{", outcome: "error" },
  "corrupt-fields": {
    input: SuperJSON.stringify({
      version: 2,
      keep: -1,
      append: [],
      retainedRequestDeliveries: [],
    }),
    outcome: "error",
  },
} as const;

export const agentRunTerminalPayloadCodecCases = {
  current: {
    input: SuperJSON.stringify({ version: 1, outcome: { kind: "completed" } }),
    outcome: "ok",
    provenance: "current",
  },
  legacy: {
    input: SuperJSON.stringify({ version: 0, outcome: { kind: "completed" } }),
    outcome: "error",
  },
  "missing-defaulted": {
    input: SuperJSON.stringify({ version: 1 }),
    outcome: "error",
  },
  "unsupported-version": {
    input: SuperJSON.stringify({ version: 2, outcome: { kind: "completed" } }),
    outcome: "error",
  },
  "malformed-serialization": { input: "{", outcome: "error" },
  "corrupt-fields": {
    input: SuperJSON.stringify({ version: 1, outcome: { kind: "unknown" } }),
    outcome: "error",
  },
} as const;
