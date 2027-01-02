import type { HistoryTurn } from "../../models/native-history";

/** Defects of production that are reported and not yet fixed. Each of these goes away with its defect. */

/**
 * The first words of a run bring its card into the turn. When the agent then calls `skip_reply`, `resetAttempt` in
 * packages/surface-native/src/output-projection.ts takes the words back and leaves the card, although a run with nothing
 * to say is to leave no trace.
 */
export function keepsItsCard({ id }: HistoryTurn, spoken: ReadonlySet<string>): boolean {
  return spoken.has(id);
}
