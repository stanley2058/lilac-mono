import type { SearchHit } from "@stanley2058/lilac-client-protocol";
import { memo } from "react";
import { Kbd } from "./ui/kbd";
import { useThreadShortcut } from "../shortcuts";
import { SearchHighlight } from "./search-highlight";
import { Button } from "./ui/button";

export function keyedSearchHits(hits: readonly SearchHit[]) {
  const seen = new Map<string, number>();
  return hits.map((hit) => {
    const base = `${hit.threadId}:${hit.turnId ?? hit.excerpt}`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return { hit, key: count ? `${base}:${count}` : base };
  });
}

export const SearchThreadButton = memo(function SearchThreadButton({
  hit,
  query,
  onSelect,
}: {
  hit: SearchHit;
  query: string;
  onSelect: (hit: SearchHit) => void;
}) {
  const shortcut = useThreadShortcut(hit.threadId);
  return (
    <Button
      type="button"
      variant="ghost"
      className="search-result relative flex w-full min-w-0 gap-1 p-3 text-left rounded-sm h-auto flex-col items-start whitespace-normal wrap-anywhere"
      aria-keyshortcuts={shortcut.aria}
      onClick={() => onSelect(hit)}
    >
      <strong className="w-full min-w-0">
        <SearchHighlight text={hit.title} query={query} />
      </strong>
      <span className="w-full min-w-0">
        <SearchHighlight text={hit.excerpt} query={query} />
      </span>
      {shortcut.held && shortcut.label ? (
        <Kbd className="absolute bottom-2 right-2 bg-popover px-2 text-popover-foreground shadow-sm">
          {shortcut.label}
        </Kbd>
      ) : null}
    </Button>
  );
});
