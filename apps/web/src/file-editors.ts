import { createStore } from "zustand/vanilla";
import type { NativeRpcOutputs } from "@stanley2058/lilac-client-protocol";
export type FileDocument = NativeRpcOutputs["files"]["document"];
/** `loadId` identifies one loaded copy; it survives a move and changes on reload. */
export type FileDraft = FileDocument & { savedText: string; loadId: number };
export function fileDraftKey(threadId: string, path: string) {
  return `${threadId}\u0000${path}`;
}
/** Whether any file opened in this conversation has unsaved edits. */
export function hasFileEdits(dirty: ReadonlySet<string>, threadId: string): boolean {
  const prefix = fileDraftKey(threadId, "");
  return [...dirty].some((key) => key.startsWith(prefix));
}
export function createFileEditors() {
  let loads = 0;
  return createStore<{
    drafts: Map<string, FileDraft>;
    dirty: Set<string>;
    load: (key: string, doc: FileDocument) => void;
    edit: (key: string, text: string) => void;
    /** Finds the copy that was saved by `loadId`, since it can move or reload while saving. */
    saved: (loadId: number, doc: FileDocument) => void;
    discard: (key: string) => void;
    discardThread: (threadId: string) => void;
    /** Keeps open edits when a draft conversation becomes a saved one. */
    moveThread: (from: string, to: string) => void;
  }>((set, get) => {
    function put(key: string, draft: FileDraft) {
      const drafts = new Map(get().drafts).set(key, draft);
      const changed = draft.text !== draft.savedText;
      let dirty = get().dirty;
      if (dirty.has(key) !== changed) {
        dirty = new Set(dirty);
        if (changed) dirty.add(key);
        else dirty.delete(key);
      }
      set({ drafts, dirty });
    }
    return {
      drafts: new Map(),
      dirty: new Set(),
      load: (key, doc) => {
        if (!get().drafts.has(key)) put(key, { ...doc, savedText: doc.text, loadId: ++loads });
      },
      edit: (key, text) => {
        const draft = get().drafts.get(key);
        if (draft) put(key, { ...draft, text });
      },
      saved: (loadId, doc) => {
        const entry = [...get().drafts].find(([, draft]) => draft.loadId === loadId);
        if (!entry) return;
        const [key, draft] = entry;
        put(key, { ...draft, ...doc, text: draft.text, savedText: doc.text });
      },
      discard: (key) => {
        const drafts = new Map(get().drafts);
        const dirty = new Set(get().dirty);
        drafts.delete(key);
        dirty.delete(key);
        set({ drafts, dirty });
      },
      discardThread: (threadId) => {
        const prefix = fileDraftKey(threadId, "");
        const kept = (key: string) => !key.startsWith(prefix);
        const { drafts, dirty } = get();
        if ([...drafts.keys()].every(kept)) return;
        set({
          drafts: new Map([...drafts].filter(([key]) => kept(key))),
          dirty: new Set([...dirty].filter(kept)),
        });
      },
      moveThread: (from, to) => {
        const prefix = fileDraftKey(from, "");
        const drafts = new Map(get().drafts);
        const dirty = new Set(get().dirty);
        for (const [key, draft] of get().drafts) {
          if (!key.startsWith(prefix)) continue;
          const target = fileDraftKey(to, key.slice(prefix.length));
          drafts.delete(key);
          const edited = dirty.delete(key);
          // The saved conversation can already have this file open; unsaved edits win over it.
          if (!edited && drafts.has(target)) continue;
          drafts.set(target, draft);
          if (edited) dirty.add(target);
        }
        set({ drafts, dirty });
      },
    };
  });
}
