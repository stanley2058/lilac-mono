export const DISCORD_MERGE_WINDOW_MS = 7 * 60 * 1000;

type DiscordWindowCandidate = {
  authorId: string;
  ts: number;
  /**
   * In Discord a reply starts a distinct visual block even if author/time would otherwise merge.
   */
  hardBreakBefore?: boolean;
};

export function splitByDiscordWindowOldestToNewest<T extends DiscordWindowCandidate>(
  candidates: readonly T[],
): T[][] {
  if (candidates.length === 0) return [];

  const groups: T[][] = [];

  let current: T[] = [candidates[0]!];
  let currentStartTs = candidates[0]!.ts;
  let currentAuthorId = candidates[0]!.authorId;

  for (let i = 1; i < candidates.length; i++) {
    const next = candidates[i]!;

    if (next.hardBreakBefore) {
      groups.push(current);
      current = [next];
      currentStartTs = next.ts;
      currentAuthorId = next.authorId;
      continue;
    }

    const withinWindow = next.ts - currentStartTs <= DISCORD_MERGE_WINDOW_MS;
    const sameAuthor = next.authorId === currentAuthorId;

    if (sameAuthor && withinWindow) {
      current.push(next);
      continue;
    }

    groups.push(current);
    current = [next];
    currentStartTs = next.ts;
    currentAuthorId = next.authorId;
  }

  groups.push(current);
  return groups;
}
