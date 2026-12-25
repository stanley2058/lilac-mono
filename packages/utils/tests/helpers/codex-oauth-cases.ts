const CODEX_TOKEN_FIXTURE_PATH = "/fixture/codex.json";
const CODEX_TOKEN_FIXTURE_FIELDS = {
  access: "fixture-access",
  refresh: "fixture-refresh",
  expires: 1,
} as const;

export const codexTokensCodecCases = {
  current: {
    input: {
      serialized: JSON.stringify({ type: "oauth", ...CODEX_TOKEN_FIXTURE_FIELDS }),
      storagePath: CODEX_TOKEN_FIXTURE_PATH,
    },
    outcome: "ok",
    provenance: "current",
  },
  legacy: {
    input: {
      serialized: JSON.stringify(CODEX_TOKEN_FIXTURE_FIELDS),
      storagePath: CODEX_TOKEN_FIXTURE_PATH,
    },
    outcome: "ok",
    provenance: "migrated",
  },
  "missing-defaulted": {
    input: { serialized: null, storagePath: CODEX_TOKEN_FIXTURE_PATH },
    outcome: "ok",
    provenance: "missing-defaulted",
  },
  "unsupported-version": {
    input: {
      serialized: JSON.stringify({ type: "future", ...CODEX_TOKEN_FIXTURE_FIELDS }),
      storagePath: CODEX_TOKEN_FIXTURE_PATH,
    },
    outcome: "error",
  },
  "malformed-serialization": {
    input: { serialized: "{", storagePath: CODEX_TOKEN_FIXTURE_PATH },
    outcome: "error",
  },
  "corrupt-fields": {
    input: {
      serialized: JSON.stringify({ type: "oauth", ...CODEX_TOKEN_FIXTURE_FIELDS, expires: "1" }),
      storagePath: CODEX_TOKEN_FIXTURE_PATH,
    },
    outcome: "error",
  },
} as const;
