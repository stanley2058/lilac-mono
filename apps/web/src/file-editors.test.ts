import { expect, test } from "bun:test";
import { createDraftStore } from "./draft-store";
import { hasDraftContent } from "./draft-thread";
import { createFileEditors, fileDraftKey, hasFileEdits } from "./file-editors";
test("a completed save retains edits made while the save was pending", () => {
  const store = createFileEditors();
  const actions = store.getState();
  actions.load("file", { path: "/file", text: "first", revision: "1" });
  actions.edit("file", "second");
  actions.edit("file", "third");
  actions.saved(store.getState().drafts.get("file")!.loadId, {
    path: "/file",
    text: "second",
    revision: "2",
  });
  expect(store.getState().drafts.get("file")).toMatchObject({
    path: "/file",
    text: "third",
    savedText: "second",
    revision: "2",
  });
  expect(store.getState().dirty.has("file")).toBe(true);
  actions.edit("file", "second");
  expect(store.getState().dirty.has("file")).toBe(false);
});
test("background reads cannot replace a draft and discarding releases it", () => {
  const store = createFileEditors();
  const actions = store.getState();
  actions.load("file", { path: "/file", text: "first", revision: "1" });
  actions.edit("file", "draft");
  actions.load("file", { path: "/file", text: "external", revision: "2" });
  expect(store.getState().drafts.get("file")?.text).toBe("draft");
  actions.discard("file");
  expect(store.getState().drafts.size).toBe(0);
  expect(store.getState().dirty.size).toBe(0);
});

test("unsaved edits follow a draft conversation to its saved thread", () => {
  const editors = createFileEditors();
  const document = { path: "/work/a.ts", text: "before", revision: "1" };
  const draft = fileDraftKey("draft:a", document.path);
  const other = fileDraftKey("other", document.path);
  editors.getState().load(draft, document);
  editors.getState().load(other, document);
  editors.getState().edit(draft, "after");
  editors.getState().moveThread("draft:a", "saved");
  const saved = fileDraftKey("saved", document.path);
  expect(new Set(editors.getState().drafts.keys())).toEqual(new Set([saved, other]));
  expect(editors.getState().drafts.get(saved)?.text).toBe("after");
  expect([...editors.getState().dirty]).toEqual([saved]);
});

test("a save that finishes after the move updates the moved edits", () => {
  const editors = createFileEditors();
  const draft = fileDraftKey("draft:a", "/work/a.ts");
  const saved = fileDraftKey("saved", "/work/a.ts");
  editors.getState().load(draft, { path: "/work/a.ts", text: "before", revision: "1" });
  editors.getState().edit(draft, "after");
  const { loadId } = editors.getState().drafts.get(draft)!;
  editors.getState().moveThread("draft:a", "saved");
  editors.getState().edit(saved, "after that");
  editors.getState().saved(loadId, { path: "/work/a.ts", text: "after", revision: "2" });
  expect(editors.getState().drafts.get(saved)).toMatchObject({
    path: "/work/a.ts",
    text: "after that",
    savedText: "after",
    revision: "2",
  });
  editors.getState().edit(saved, "after");
  expect(editors.getState().dirty.size).toBe(0);
});

test("a draft with only unsaved file edits stays listed until they are gone", () => {
  const editors = createFileEditors();
  const drafts = createDraftStore();
  const id = [...drafts.getState().localDrafts.keys()][0]!;
  const mark = () =>
    drafts.getState().markFileEdits((threadId) => hasFileEdits(editors.getState().dirty, threadId));
  const key = fileDraftKey(id, "/work/a.ts");
  editors.getState().load(key, { path: "/work/a.ts", text: "before", revision: "1" });
  mark();
  expect(drafts.getState().ids).toEqual([]);
  editors.getState().edit(key, "after");
  mark();
  expect(drafts.getState().ids).toEqual([id]);
  expect(hasDraftContent(drafts.getState().localDrafts.get(id)!)).toBe(true);
  editors.getState().discardThread(id);
  mark();
  expect(drafts.getState().ids).toEqual([]);
  expect(editors.getState().drafts.size).toBe(0);
});

test("a late save leaves a file that was loaded again alone", () => {
  const editors = createFileEditors();
  const draft = fileDraftKey("draft:a", "/work/a.ts");
  const saved = fileDraftKey("saved", "/work/a.ts");
  editors.getState().load(draft, { path: "/work/a.ts", text: "before", revision: "1" });
  const { loadId } = editors.getState().drafts.get(draft)!;
  editors.getState().moveThread("draft:a", "saved");
  editors.getState().discard(saved);
  editors.getState().load(saved, { path: "/work/a.ts", text: "before", revision: "1" });
  editors.getState().saved(loadId, { path: "/work/a.ts", text: "after", revision: "2" });
  expect(editors.getState().drafts.get(saved)?.revision).toBe("1");
  expect(editors.getState().dirty.size).toBe(0);
});

test("moving a draft keeps whichever copy of an open file has unsaved edits", () => {
  for (const edited of ["draft:a", "saved"]) {
    const editors = createFileEditors();
    for (const thread of ["draft:a", "saved"])
      editors.getState().load(fileDraftKey(thread, "/work/a.ts"), {
        path: "/work/a.ts",
        text: "before",
        revision: "1",
      });
    editors.getState().edit(fileDraftKey(edited, "/work/a.ts"), "after");
    editors.getState().moveThread("draft:a", "saved");
    const saved = fileDraftKey("saved", "/work/a.ts");
    expect([...editors.getState().drafts.keys()]).toEqual([saved]);
    expect(editors.getState().drafts.get(saved)?.text).toBe("after");
    expect([...editors.getState().dirty]).toEqual([saved]);
  }
});
