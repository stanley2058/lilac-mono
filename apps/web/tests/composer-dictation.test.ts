import { expect, it } from "bun:test";
import { Editor } from "@tiptap/core";
import { history, undo } from "@tiptap/pm/history";
import { TextSelection } from "@tiptap/pm/state";
import {
  composerExtensions,
  composerText,
  readComposerDocument,
} from "../src/components/composer-tiptap";
import { dictationPlugin, markEditorDictation } from "../src/components/composer-dictation";

function headlessEditor(text: string, cursor: number) {
  const editor = new Editor({
    element: null,
    extensions: composerExtensions,
    content: readComposerDocument(text).toJSON(),
  });
  // Tiptap treats an unmounted editor as destroyed even though its transactions work headlessly.
  Object.defineProperty(editor, "isDestroyed", { get: () => false });
  editor.registerPlugin(dictationPlugin());
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, cursor)),
  );
  return editor;
}

it("separates a transcript from the words around the placeholder", () => {
  const editor = headlessEditor("Notes: river.Next", 14);
  markEditorDictation(editor, "Listening…").insert("So, meet at five.");
  expect(composerText(editor.state.doc)).toBe("Notes: river. So, meet at five. Next");
  editor.destroy();
});

it("keeps CJK text and existing spaces unpadded", () => {
  const cjk = headlessEditor("備忘：", 4);
  markEditorDictation(cjk, "Listening…").insert("五點見");
  expect(composerText(cjk.state.doc)).toBe("備忘：五點見");
  cjk.destroy();

  const spaced = headlessEditor("Notes: ", 8);
  markEditorDictation(spaced, "Listening…").insert("Meet at five.");
  expect(composerText(spaced.state.doc)).toBe("Notes: Meet at five.");
  spaced.destroy();
});

it("inserts at the placeholder after the cursor moves", () => {
  const editor = headlessEditor("first last", 6);
  const mark = markEditorDictation(editor, "Listening…");
  editor.view.dispatch(editor.state.tr.insertText("!", editor.state.doc.content.size - 1));
  mark.insert("middle");
  expect(composerText(editor.state.doc)).toBe("first middle last!");
  editor.destroy();
});

it("keeps the insertion point when an edit deletes the text around the placeholder", () => {
  const editor = headlessEditor("one two three", 6);
  const mark = markEditorDictation(editor, "Listening…");
  editor.view.dispatch(editor.state.tr.delete(4, 9));
  mark.insert("middle");
  expect(composerText(editor.state.doc)).toBe("one middle three");
  editor.destroy();
});

it("inserts a dictated list as its own block without absorbing the surrounding text", () => {
  const editor = headlessEditor("first last", 7);
  markEditorDictation(editor, "Listening…").insert("- one\n- two");
  const blocks: string[] = [];
  editor.state.doc.forEach((node) => blocks.push(`${node.type.name}:${node.textContent}`));
  expect(blocks).toEqual(["paragraph:first ", "bulletList:onetwo", "paragraph:last"]);
  editor.destroy();
});

it("gives the transcript its own undo step", () => {
  const editor = headlessEditor("first", 6);
  editor.registerPlugin(history());
  const mark = markEditorDictation(editor, "Listening…");
  editor.view.dispatch(editor.state.tr.insertText(" last", 6));
  mark.insert("middle");
  editor.view.dispatch(editor.state.tr.insertText("!", editor.state.doc.content.size - 1));
  expect(composerText(editor.state.doc)).toBe("first middle last!");
  undo(editor.state, editor.view.dispatch);
  expect(composerText(editor.state.doc)).toBe("first middle last");
  undo(editor.state, editor.view.dispatch);
  expect(composerText(editor.state.doc)).toBe("first last");
  editor.destroy();
});
