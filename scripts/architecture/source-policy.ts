export interface ProductionExclusion {
  readonly pattern: string;
  readonly reason: string;
}

export const PRODUCTION_FILE_EXCLUSIONS = [
  {
    pattern: "(?:^|/)node_modules(?:/|$)",
    reason: "Installed dependencies and their generated caches are not workspace production source",
  },
  {
    pattern: "(?:^|/)(?:tests?|__tests__)(?:/|$)",
    reason: "Production policy does not apply to test support trees",
  },
  {
    pattern: "\\.(?:spec|test)\\.[cm]?[jt]sx?$",
    reason: "Production policy does not apply to test modules",
  },
  {
    pattern: "(?:^|/)(?:dist|generated)(?:/|$)",
    reason: "Generated output is enforced at its source module",
  },
  {
    pattern: "(?:^|/)vendor(?:/|$)",
    reason: "Vendored third-party source is enforced by its upstream project",
  },
] as const satisfies readonly ProductionExclusion[];

/** Where tests may not wait for a fixed time. */
export const TEST_FILES = {
  roots: ["apps", "packages", "scripts", "examples", "__tests__"],
  patterns: ["(?:^|/)(?:tests?|__tests__)/", "\\.(?:spec|test)\\.[cm]?[jt]sx?$"],
  exclusions: ["(?:^|/)(?:node_modules|dist|generated|vendor|target)(?:/|$)"],
} as const;

/** The record guards that every workspace imports. */
export const CANONICAL_RECORD_GUARDS = [
  { workspace: "packages/utils", module: "runtime-utils", symbol: "isRecord" },
] as const;
