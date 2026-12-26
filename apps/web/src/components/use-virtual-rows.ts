import { useLayoutEffect } from "react";
import type { Virtualizer } from "@tanstack/react-virtual";

type RowVirtualizer = Pick<
  Virtualizer<HTMLDivElement, HTMLDivElement>,
  "getVirtualItems" | "measureElement" | "scrollOffset"
>;

export function readRows(virtual: RowVirtualizer, readingOffset?: number) {
  if (readingOffset === undefined) return virtual.getVirtualItems();
  // Choose rows for the restored position. Synchronous measurements still need the
  // actual offset until the layout effect applies the shift.
  const actual = virtual.scrollOffset;
  virtual.scrollOffset = readingOffset;
  const rows = virtual.getVirtualItems();
  virtual.scrollOffset = actual;
  return rows;
}

export function useVirtualRows(virtual: RowVirtualizer, readingOffset?: number) {
  // The virtualizer changes its rows without changing its identity.
  "use no memo";
  const rows = readRows(virtual, readingOffset);
  useLayoutEffect(() => {
    // React clears refs before detaching rows. Check again after removal so ResizeObserver
    // can stop tracking discarded rows before it reports their zero height.
    virtual.measureElement(null);
  }, [virtual, rows]);
  return rows;
}
