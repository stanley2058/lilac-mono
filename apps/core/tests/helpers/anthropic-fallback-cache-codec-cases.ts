import { ANTHROPIC_FALLBACK_CACHE_TTL_MS } from "../../src/agent/anthropic-fallback-cache-codec";

const fixtureCachedAt = 1_000;
const fixtureBlob = {
  version: 1,
  objectId: `b1_${"1".repeat(32)}`,
  sha256: "0".repeat(64),
  byteLength: 3,
  expiresAt: fixtureCachedAt + ANTHROPIC_FALLBACK_CACHE_TTL_MS,
} as const;
const fixtureCurrent = JSON.stringify({
  version: 1,
  status: "ok",
  mediaType: "application/pdf",
  byteLength: 3,
  cachedAt: fixtureCachedAt,
  blob: fixtureBlob,
});

export const anthropicFallbackCacheCodecCases = {
  current: { input: fixtureCurrent, outcome: "ok", provenance: "current" },
  legacy: {
    input: JSON.stringify({
      status: "ok",
      mediaType: "application/pdf",
      byteLength: 3,
      cachedAt: fixtureCachedAt,
    }),
    outcome: "error",
  },
  "missing-defaulted": {
    input: JSON.stringify({
      version: 1,
      status: "ok",
      cachedAt: fixtureCachedAt,
      blob: fixtureBlob,
    }),
    outcome: "error",
  },
  "unsupported-version": {
    input: JSON.stringify({
      version: 2,
      status: "ok",
      byteLength: 3,
      cachedAt: fixtureCachedAt,
      blob: fixtureBlob,
    }),
    outcome: "error",
  },
  "malformed-serialization": { input: "{", outcome: "error" },
  "corrupt-fields": {
    input: JSON.stringify({
      version: 1,
      status: "ok",
      byteLength: 3,
      cachedAt: fixtureCachedAt,
      blob: { ...fixtureBlob, expiresAt: fixtureBlob.expiresAt + 1 },
    }),
    outcome: "error",
  },
} as const;
