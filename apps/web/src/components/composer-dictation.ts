import { Extension, type Editor } from "@tiptap/core";
import { Slice, type Fragment, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { closeHistory } from "@tiptap/pm/history";
import { Plugin, PluginKey, Selection, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { readComposerDocument } from "./composer-tiptap";

export type DictationMarkState = "pending" | "error";

/** A placeholder that holds the position where a transcript will be inserted. */
export type DictationMark = {
  update(label: string, state: DictationMarkState): void;
  insert(text: string): void;
  remove(): void;
};

type Placeholder = { id: string; label: string; state: DictationMarkState };
type DictationMeta =
  | { kind: "add"; pos: number; placeholder: Placeholder }
  | { kind: "update"; placeholder: Placeholder }
  | { kind: "remove"; id: string };
type PlacedDictation = { pos: number; placeholder: Placeholder };

const dictationKey = new PluginKey<readonly PlacedDictation[]>("composer-dictation");

function widget({ pos, placeholder }: PlacedDictation): Decoration {
  return Decoration.widget(
    pos,
    () => {
      const element = document.createElement("span");
      element.className = "composer-dictation";
      element.dataset.state = placeholder.state;
      element.dataset.ui = "composer-dictation";
      element.contentEditable = "false";
      element.setAttribute("aria-live", "polite");
      element.textContent = placeholder.label;
      if (placeholder.state === "error") return element;
      // Matches the working-text shimmer used for other in-progress labels.
      element.classList.add("working-text");
      const shine = document.createElement("span");
      shine.className = "working-text-shine";
      shine.setAttribute("aria-hidden", "true");
      shine.textContent = placeholder.label;
      element.append(shine);
      return element;
    },
    // Text typed at the same position goes after the placeholder, so the transcript keeps its order.
    { side: -1, ignoreSelection: true, key: JSON.stringify(placeholder) },
  );
}

function applyMeta(placed: readonly PlacedDictation[], meta: DictationMeta) {
  switch (meta.kind) {
    case "add":
      return [...placed, { pos: meta.pos, placeholder: meta.placeholder }];
    case "update":
      return placed.map((entry) =>
        entry.placeholder.id === meta.placeholder.id
          ? { pos: entry.pos, placeholder: meta.placeholder }
          : entry,
      );
    case "remove":
      return placed.filter((entry) => entry.placeholder.id !== meta.id);
  }
}

/**
 * Tracks placeholder positions apart from their widgets. A widget disappears when an edit deletes
 * the text around it, but the mapped position still marks where the transcript belongs.
 */
export function dictationPlugin() {
  return new Plugin<readonly PlacedDictation[]>({
    key: dictationKey,
    state: {
      init: () => [],
      apply(transaction, placed) {
        const mapped = transaction.docChanged
          ? placed.map((entry) => ({ ...entry, pos: transaction.mapping.map(entry.pos, -1) }))
          : placed;
        const meta = transaction.getMeta(dictationKey) as DictationMeta | undefined;
        return meta ? applyMeta(mapped, meta) : mapped;
      },
    },
    props: {
      decorations(state) {
        const placed = dictationKey.getState(state) ?? [];
        if (placed.length === 0) return null;
        return DecorationSet.create(state.doc, placed.map(widget));
      },
    },
  });
}

export const composerDictation = Extension.create({
  name: "composerDictation",
  addProseMirrorPlugins() {
    return [dictationPlugin()];
  },
});

const noSpaceScript = /[　-鿿가-힯＀-￯]/u;

function needsSpace(neighbor: string, edge: string): boolean {
  return (
    /\S/u.test(neighbor) &&
    /\S/u.test(edge) &&
    !noSpaceScript.test(neighbor) &&
    !noSpaceScript.test(edge)
  );
}

function spacing(doc: ProseMirrorNode, pos: number, text: string) {
  const before = pos > 0 ? doc.textBetween(pos - 1, pos, "\n", " ") : "";
  const after = pos < doc.content.size ? doc.textBetween(pos, pos + 1, "\n", " ") : "";
  return {
    lead: needsSpace(before, text.at(0) ?? "") ? " " : "",
    trail: needsSpace(after, text.at(-1) ?? "") ? " " : "",
  };
}

/**
 * Plain paragraphs join the text around the cursor. Lists, code, and other blocks stay closed so
 * they do not absorb the surrounding sentence.
 */
function insertTranscript(transaction: Transaction, pos: number, text: string, content: Fragment) {
  let inline = true;
  content.forEach((node) => {
    if (node.type.name !== "paragraph") inline = false;
  });
  if (!inline) return transaction.replaceRange(pos, pos, new Slice(content, 0, 0));
  const { lead, trail } = spacing(transaction.doc, pos, text);
  // Markdown parsing trims edge whitespace, so the separating spaces go in as plain text.
  if (lead) transaction.insertText(lead, pos);
  const start = pos + lead.length;
  const steps = transaction.steps.length;
  transaction.replaceRange(start, start, Slice.maxOpen(content));
  if (trail) transaction.insertText(trail, transaction.mapping.slice(steps).map(start, 1));
  return transaction;
}

/** Shows a placeholder at the cursor that follows later edits until the transcript replaces it. */
export function markEditorDictation(editor: Editor, label: string): DictationMark {
  const id = crypto.randomUUID();
  const dispatch = (meta: DictationMeta) => {
    if (editor.isDestroyed) return;
    editor.view.dispatch(
      editor.state.tr.setMeta(dictationKey, meta).setMeta("addToHistory", false),
    );
  };
  dispatch({
    kind: "add",
    pos: editor.state.selection.from,
    placeholder: { id, label, state: "pending" },
  });
  return {
    update(nextLabel, state) {
      dispatch({ kind: "update", placeholder: { id, label: nextLabel, state } });
    },
    insert(text) {
      if (editor.isDestroyed) return;
      const { doc } = editor.state;
      const found = dictationKey
        .getState(editor.state)
        ?.find((entry) => entry.placeholder.id === id);
      // A placeholder removed by a reload falls back to the end instead of losing the transcript.
      const pos = found ? Selection.near(doc.resolve(found.pos)).from : Selection.atEnd(doc).from;
      const content = readComposerDocument(text, editor.schema).content;
      const transaction = editor.state.tr.setMeta(dictationKey, {
        kind: "remove",
        id,
      } satisfies DictationMeta);
      // The transcript arrives asynchronously, so it gets its own undo step instead of joining
      // whatever the user typed just before or after it.
      editor.view.dispatch(
        closeHistory(insertTranscript(transaction, pos, text, content)).scrollIntoView(),
      );
      editor.view.dispatch(closeHistory(editor.state.tr));
    },
    remove() {
      dispatch({ kind: "remove", id });
    },
  };
}
