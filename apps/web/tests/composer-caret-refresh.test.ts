import { expect, it } from "bun:test";
import type { Node as DocumentNode } from "@tiptap/pm/model";
import { EditorState, NodeSelection, TextSelection } from "@tiptap/pm/state";
import { caretRefreshPosition, composerLineCount } from "../src/components/composer-caret-refresh";
import { composerSchema } from "../src/components/composer-tiptap";

const { nodes } = composerSchema;
const chip = () => nodes.composer_reference!.create({ url: "/?ref=native%3Aabc" });
const line = (...content: (string | DocumentNode)[]) =>
  nodes.paragraph!.create(
    null,
    content.map((part) => (typeof part === "string" ? composerSchema.text(part) : part)),
  );
const document = (...lines: DocumentNode[]) => nodes.doc!.create(null, lines);
const caret = (doc: DocumentNode, position: number) =>
  EditorState.create({ doc, selection: TextSelection.create(doc, position) });

it("counts the lines that Enter, Shift-Enter, and Backspace add or remove", () => {
  expect(composerLineCount(document(line("hello")))).toBe(1);
  expect(composerLineCount(document(line(), line("hello")))).toBe(2);
  expect(composerLineCount(document(line(), line(chip())))).toBe(2);
  expect(composerLineCount(document(line("one", nodes.hardBreak!.create(), "two")))).toBe(2);
  const code = (text: string) => nodes.codeBlock!.create(null, composerSchema.text(text));
  expect(composerLineCount(document(code("one")))).toBe(1);
  expect(composerLineCount(document(code("\none\ntwo")))).toBe(3);
});

it("moves the caret to a neighboring position within its textblock", () => {
  // After Return before "hello": an empty line, then the caret at the start of "hello".
  const text = document(line(), line("hello"));
  expect(caretRefreshPosition(caret(text, 3))).toBe(4);
  expect(caretRefreshPosition(caret(text, 8))).toBe(7);

  // The original report: the caret before a chip that starts the second line.
  expect(caretRefreshPosition(caret(document(line(), line(chip())), 3))).toBe(4);
});

it("skips empty lines and selections that are not a caret", () => {
  const chips = document(line(), line(chip()));
  expect(caretRefreshPosition(caret(chips, 1))).toBeUndefined();
  expect(
    caretRefreshPosition(
      EditorState.create({ doc: chips, selection: NodeSelection.create(chips, 3) }),
    ),
  ).toBeUndefined();

  const text = document(line("hello"));
  expect(
    caretRefreshPosition(
      EditorState.create({ doc: text, selection: TextSelection.create(text, 1, 3) }),
    ),
  ).toBeUndefined();
});
