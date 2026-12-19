import {
  createCorePrimaryLineageFreshOnlyV2,
  type CoreLineageManifestV2,
  type CorePrimaryLineageFreshOnlyV2,
} from "@stanley2058/lilac-event-bus";

/**
 * Lineage of a run in memory. Runner intake sets `verifiedHistory` when a surface grouping is the
 * only mismatch. The published and stored schemas reject the field.
 */
export type RunCorePrimaryLineage =
  | CoreLineageManifestV2
  | (CorePrimaryLineageFreshOnlyV2 & {
      readonly verifiedHistory?: {
        /** Provider families that can read the messages without a text handoff. */
        readonly compatibleFamilies: readonly ("claude-code" | "ai-sdk")[];
        readonly loadedCatalogIds: readonly string[];
      };
    });

/**
 * Builds a fresh-only lineage. Construction rejects only an empty reason or an invalid start,
 * which falls back to a fixed fresh-only lineage instead of failing the caller.
 */
export function createFreshOnlyLineage(
  reason: string,
  currentCanonicalStart = 0,
): CorePrimaryLineageFreshOnlyV2 {
  return createCorePrimaryLineageFreshOnlyV2(
    reason,
    currentCanonicalStart,
  ).match<CorePrimaryLineageFreshOnlyV2>({
    ok: (value) => value,
    err: () => ({
      state: "fresh-only",
      lineageVersion: 2,
      currentCanonicalStart: 0,
      reason: "lineage-fallback-construction-failed",
    }),
  });
}
