import { Extension } from "@tiptap/core";
import type { Mark, Node as DocumentNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection, type EditorState } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

/** Marks the selection-only transactions that redraw the caret, so they skip completion updates. */
export const caretRefreshKey = new PluginKey("composerCaretRefresh");

/**
 * Counts explicit line breaks, including newlines inside code blocks. Soft wraps are left out
 * because wrapping moves the caret to a new page position, which Safari redraws on its own.
 */
export function composerLineCount(doc: DocumentNode): number {
  let lines = 0;
  doc.descendants((node) => {
    if (node.isTextblock || node.type.name === "hardBreak") lines++;
    if (node.isText) lines += node.text!.split("\n").length - 1;
  });
  return lines;
}

export function caretRefreshPosition(state: EditorState): number | undefined {
  const { selection } = state;
  if (!(selection instanceof TextSelection) || !selection.empty) return undefined;
  const { $head } = selection;
  if ($head.pos < $head.end()) return $head.pos + 1;
  if ($head.pos > $head.start()) return $head.pos - 1;
  return undefined;
}

function isIOS() {
  return (
    typeof navigator !== "undefined" &&
    (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1))
  );
}

// Only a sticky composer stays in place while its scroll container carries the caret away.
function insideStickyBox(element: HTMLElement) {
  for (let node = element.parentElement; node; node = node.parentElement)
    if (getComputedStyle(node).position === "sticky") return true;
  return false;
}

function selectAt(view: EditorView, position: number, marks: readonly Mark[] | null) {
  view.dispatch(
    view.state.tr
      .setSelection(TextSelection.create(view.state.doc, position))
      .setStoredMarks(marks)
      .setMeta(caretRefreshKey, true)
      .setMeta("addToHistory", false),
  );
}

/*
 * The composer is a sticky footer inside the timeline scroller. Adding or removing a line resizes it,
 * and the timeline scrolls by that height to stay pinned. iOS Safari keeps the caret inside the
 * scroller and does not redraw it when its page position stays the same, so the caret ends up one
 * line off. Moving the selection for one frame and back makes Safari draw it again.
 */
function caretRefreshView(view: EditorView) {
  let lines = composerLineCount(view.state.doc);
  let frame = 0;
  let moved:
    | { home: number; away: number; doc: DocumentNode; marks: readonly Mark[] | null }
    | undefined;
  const restore = () => {
    if (!moved) return;
    cancelAnimationFrame(frame);
    frame = 0;
    const { home, away, doc, marks } = moved;
    moved = undefined;
    const { selection } = view.state;
    if (view.state.doc !== doc || !selection.empty || selection.head !== away) return;
    selectAt(view, home, marks);
  };
  const refresh = () => {
    frame = 0;
    const away = caretRefreshPosition(view.state);
    if (away === undefined || !view.hasFocus() || view.composing) return;
    const home = view.state.selection.head;
    const marks = view.state.storedMarks;
    selectAt(view, away, marks);
    moved = { home, away, doc: view.state.doc, marks };
    frame = requestAnimationFrame(restore);
  };
  const observer = new ResizeObserver(() => {
    const next = composerLineCount(view.state.doc);
    const changed = next !== lines;
    lines = next;
    if (!changed || frame || !view.hasFocus() || view.composing || !insideStickyBox(view.dom))
      return;
    frame = requestAnimationFrame(refresh);
  });
  observer.observe(view.dom);
  // Typing must land at the real caret, so input during the moved frame restores it first.
  const events = ["keydown", "beforeinput", "compositionstart", "paste"] as const;
  for (const event of events) view.dom.addEventListener(event, restore, true);
  return {
    destroy() {
      observer.disconnect();
      cancelAnimationFrame(frame);
      for (const event of events) view.dom.removeEventListener(event, restore, true);
    },
  };
}

export const composerCaretRefresh = Extension.create({
  name: "composerCaretRefresh",
  addProseMirrorPlugins: () =>
    isIOS() ? [new Plugin({ key: caretRefreshKey, view: caretRefreshView })] : [],
});
