const current = {
  format_version: 1,
  data_json: JSON.stringify({
    kind: "user",
    value: {
      id: "owner",
      providerId: "local",
      displayName: "Owner",
      role: "owner",
      toolMode: "full",
    },
  }),
};
export const nativeRecordCodecCases = {
  current: { input: current, outcome: "ok", provenance: "current" },
  legacy: {
    input: { ...current, format_version: 0 },
    outcome: "error",
    errorTag: "UnsupportedVersion",
    issueCode: "unsupported-version",
  },
  "missing-defaulted": {
    input: { ...current, data_json: null },
    outcome: "error",
    errorTag: "CorruptPersistedFields",
    issueCode: "missing-required-field",
  },
  "unsupported-version": {
    input: { ...current, format_version: 2 },
    outcome: "error",
    errorTag: "UnsupportedVersion",
    issueCode: "unsupported-version",
  },
  "malformed-serialization": {
    input: { ...current, data_json: "{" },
    outcome: "error",
    errorTag: "MalformedSerialization",
    issueCode: "malformed-json",
  },
  "corrupt-fields": {
    input: { ...current, data_json: '{"kind":"user","value":{}}' },
    outcome: "error",
    errorTag: "CorruptPersistedFields",
    issueCode: "invalid-row-field",
  },
} as const;
