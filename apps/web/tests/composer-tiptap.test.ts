import { expect, it } from "bun:test";
import { Editor } from "@tiptap/core";
import { EditorState, TextSelection, AllSelection, type Transaction } from "@tiptap/pm/state";
import { history, undo } from "@tiptap/pm/history";
import { Fragment, Slice } from "@tiptap/pm/model";
import {
  readComposerDocument,
  writeComposerDocument,
  composerText,
  composerSchema,
  editorAttachmentKeys,
  remapAttachmentSlice,
  composerExtensions,
  attachmentNode,
  referenceNode,
  workflowRunNode,
  citationNode,
  insertEditorCitation,
  skillNode,
  markEditorSkills,
  editorSkillIds,
  captureEditorPaste,
  composerCompletionPrefix,
  completeEditor,
  chipWorkflowRunIds,
  insertEditorReference,
  insertLiteralWorkflowRunIds,
  insertNewEditorAttachments,
  insertCodeBlockText,
  inlinePasteLength,
  composerDocumentBlocks,
} from "../src/components/composer-tiptap";
import type { Attachment } from "../src/types";
import {
  composerBlocksText,
  readComposerBlocks,
  writeComposerBlocks,
} from "../src/components/composer-markdown";
import {
  serializeCitation,
  collectCitations,
  CITATION_INPUT_LIMIT,
  expandAssistantCitations,
  type AssistantCitation,
} from "@stanley2058/lilac-client-protocol";

const citation: AssistantCitation = {
  version: 1,
  threadId: "thread",
  messageId: "response",
  text: "A saved quote",
  start: 0,
  end: 13,
  prefix: "",
  suffix: "",
};

it("keeps pasted Markdown tables editable as source through draft and submission", () => {
  const table = [
    "| Surface | Input | Output |",
    "| :--- | --- | ---: |",
    "| **Web** | Text and files | [Rich content](https://example.com) |",
    "| TUI | `a\\|b` | Plain text |",
  ].join("\n");
  const text = `Before\n\n${table}\n\nAfter`;
  const doc = readComposerDocument(text);
  expect(composerText(doc)).toContain(table);
  expect(writeComposerDocument(doc)).toBe(text);
  expect(writeComposerDocument(doc, false)).toBe(text);
  expect(writeComposerDocument(readComposerDocument(writeComposerDocument(doc)))).toBe(text);
});

it("preserves a table inside a blockquote without duplicating quote prefixes", () => {
  const text = "> | A | B |\n> | --- | --- |\n> | 1 | 2 |";
  const doc = readComposerDocument(text);
  expect(composerText(doc)).toContain("| A | B |\n| --- | --- |\n| 1 | 2 |");
  expect(writeComposerDocument(doc)).toBe(text);
  expect(writeComposerDocument(readComposerDocument(writeComposerDocument(doc)))).toBe(text);
});

it("preserves definitions needed by literal table references", () => {
  const text =
    '| Name | Link |\n| --- | --- |\n| Earth | [Docs][ref] |\n\n[ref]: https://example.com "Title"';
  const doc = readComposerDocument(text);
  expect(writeComposerDocument(doc)).toBe(text);
  expect(writeComposerDocument(readComposerDocument(writeComposerDocument(doc)))).toBe(text);
});

it("inserts a citation at the caret, round-trips through drafts and submission, and supports undo", () => {
  const editor = headlessEditor("before after");
  editor.registerPlugin(history());
  editor.commands.setTextSelection(7);
  expect(insertEditorCitation(editor, citation)).toBeDefined();
  const markdown = writeComposerDocument(editor.state.doc);
  expect(collectCitations(markdown).map((match) => match.citation)).toEqual([citation]);
  expect(writeComposerDocument(editor.state.doc, false)).toBe(markdown);
  expect(writeComposerDocument(readComposerDocument(markdown))).toBe(markdown);
  expect(composerText(editor.state.doc)).toContain("A saved quote");
  undo(editor.state, editor.view.dispatch);
  expect(writeComposerDocument(editor.state.doc)).toBe("before after");
  editor.destroy();
});

it("rejects a citation that would exceed the encoded draft limit without changing the document", () => {
  const editor = headlessEditor("x".repeat(65500));
  const before = writeComposerDocument(editor.state.doc);
  expect(insertEditorCitation(editor, citation)).toBeUndefined();
  expect(writeComposerDocument(editor.state.doc)).toBe(before);
  editor.destroy();
});

function attachment(key: string): Attachment {
  return {
    key,
    file: new File(["contents"], `${key}.txt`),
    reservation: Promise.resolve(undefined),
    progress: 0,
    state: "reserving",
  };
}

it("returns new attachments whose chip would push a cited draft past the citation limit", () => {
  const cited = `${serializeCitation(citation)} `;
  const room = CITATION_INPUT_LIMIT - expandAssistantCitations(cited).length;
  const editor = headlessEditor(`${cited}${"x".repeat(room - 8)}`);
  // An unmounted editor keeps extension plugins on the extension manager, so register the citation filter.
  for (const plugin of editor.extensionManager.plugins)
    if (plugin.spec.filterTransaction) editor.registerPlugin(plugin);
  const before = writeComposerDocument(editor.state.doc);
  const added = attachment("added");
  const rejected = insertNewEditorAttachments(
    editor,
    [attachment("seen"), added],
    new Set(["seen"]),
  );
  expect(rejected).toEqual([added]);
  expect(writeComposerDocument(editor.state.doc)).toBe(before);
  editor.destroy();
});

it("inserts each new attachment chip once and skips attachments already in the draft", () => {
  const editor = headlessEditor(`${serializeCitation(citation)} note`);
  const added = attachment("added");
  expect(insertNewEditorAttachments(editor, [added], new Set())).toEqual([]);
  expect([...editorAttachmentKeys(editor.state.doc)]).toEqual(["added"]);
  const draft = writeComposerDocument(editor.state.doc);
  expect(insertNewEditorAttachments(editor, [added], new Set())).toEqual([]);
  expect(writeComposerDocument(editor.state.doc)).toBe(draft);
  editor.destroy();
});

it("restores copied citation chips and leaves citation examples in code literal", () => {
  const link = serializeCitation(citation);
  const doc = readComposerDocument(`Quote ${link}\n\n\`${link}\``);
  const types: string[] = [];
  doc.descendants((node) => {
    types.push(node.type.name);
  });
  expect(types.filter((type) => type === "composer_citation")).toHaveLength(1);
  expect(writeComposerDocument(doc)).toContain(link);
});

function headlessEditor(text: string) {
  const editor = new Editor({
    element: null,
    extensions: [
      ...composerExtensions,
      attachmentNode,
      referenceNode,
      workflowRunNode,
      skillNode,
      citationNode,
    ],
    content: readComposerDocument(text).toJSON(),
  });
  // Tiptap treats an unmounted editor as destroyed even though its transactions work headlessly.
  Object.defineProperty(editor, "isDestroyed", { get: () => false });
  return editor;
}

it("converts a keyboard-inserted reference at its replacement range and supports undo", () => {
  const editor = headlessEditor("before replace after");
  editor.registerPlugin(history());
  const url = "https://lilac.stw.tw/?ref=discord%3A1556290807915610183&range=first..last";
  expect(insertEditorReference(editor.view, 8, 15, url, "https://lilac.stw.tw")).toBe(true);
  expect(editor.state.doc.firstChild?.child(1).type.name).toBe("composer_reference");
  expect(editor.state.doc.firstChild?.child(1).attrs.url).toBe(
    "/?ref=discord%3A1556290807915610183&range=first..last",
  );
  expect(editor.state.selection.from).toBe(9);
  expect(composerText(editor.state.doc)).toContain("before ");
  expect(composerText(editor.state.doc)).toEndWith(" after");
  undo(editor.state, editor.view.dispatch);
  expect(composerText(editor.state.doc)).toBe("before replace after");
  editor.destroy();
});

const workflowRunId = `wfrun:${"a".repeat(64)}`;

function workflowRunNodes(doc: ReturnType<typeof readComposerDocument>) {
  const found: string[] = [];
  doc.descendants((node) => {
    if (node.type.name === "composer_workflow_run") found.push(node.attrs.runId);
  });
  return found;
}

it("reads a workflow id into a chip and writes it back as the same plain text", () => {
  const text = `Check ${workflowRunId} and tell me.`;
  const doc = readComposerDocument(text);
  expect(workflowRunNodes(doc)).toEqual([workflowRunId]);
  expect(writeComposerDocument(doc)).toBe(text);
});

it("keeps workflow ids in inline code and code blocks as code", () => {
  for (const text of [`Use \`${workflowRunId}\` here`, `\`\`\`\n${workflowRunId}\n\`\`\``]) {
    const doc = readComposerDocument(text);
    expect(workflowRunNodes(doc)).toEqual([]);
    expect(writeComposerDocument(doc)).toBe(text);
  }
});

it("keeps marks on a workflow id through a draft round trip", () => {
  const text = `**${workflowRunId}** and ~~${workflowRunId}~~`;
  const doc = readComposerDocument(text);
  expect(workflowRunNodes(doc)).toHaveLength(2);
  expect(writeComposerDocument(doc)).toBe(text);
});

it("pastes a workflow id into code as literal text without splitting the code", () => {
  const block = headlessEditor("```\nhello\n```");
  block.commands.setTextSelection(3);
  expect(insertLiteralWorkflowRunIds(block.view, workflowRunId)).toBe(true);
  expect(block.state.doc.childCount).toBe(1);
  expect(block.state.doc.firstChild?.type.name).toBe("codeBlock");
  expect(block.state.doc.textContent).toBe(`he${workflowRunId}llo`);
  expect(insertEditorReference(block.view, 3, 3, workflowRunId, "https://l.example")).toBe(false);
  block.destroy();

  const inlineCode = headlessEditor("`hello`");
  inlineCode.commands.setTextSelection(3);
  expect(insertLiteralWorkflowRunIds(inlineCode.view, workflowRunId)).toBe(true);
  expect(workflowRunNodes(inlineCode.state.doc)).toEqual([]);
  expect(writeComposerDocument(inlineCode.state.doc)).toBe(`\`he${workflowRunId}llo\``);
  inlineCode.destroy();

  const prose = headlessEditor("hello");
  prose.commands.setTextSelection(3);
  expect(insertLiteralWorkflowRunIds(prose.view, workflowRunId)).toBe(false);
  prose.destroy();
});

it("converts workflow ids in a rich-text paste and leaves code literal", () => {
  const doc = composerSchema.nodes.paragraph!.create(null, [
    composerSchema.text(`See ${workflowRunId} `, [composerSchema.marks.bold!.create()]),
    composerSchema.text(workflowRunId, [composerSchema.marks.code!.create()]),
  ]);
  const block = composerSchema.nodes.codeBlock!.create(null, composerSchema.text(workflowRunId));
  const slice = chipWorkflowRunIds(
    new Slice(Fragment.fromArray([doc, block]), 0, 0),
    composerSchema,
  );
  const found: string[] = [];
  slice.content.descendants((node) => {
    if (node.type.name === "composer_workflow_run") found.push(node.marks[0]!.type.name);
  });
  expect(found).toEqual(["bold"]);
  expect(slice.content.child(1).textContent).toBe(workflowRunId);
});

it("converts a pasted workflow id at its replacement range and supports undo", () => {
  const editor = headlessEditor("before replace after");
  editor.registerPlugin(history());
  expect(insertEditorReference(editor.view, 8, 15, ` ${workflowRunId} `, "https://l.example")).toBe(
    true,
  );
  expect(workflowRunNodes(editor.state.doc)).toEqual([workflowRunId]);
  expect(composerText(editor.state.doc)).toBe(`before ${workflowRunId} after`);
  undo(editor.state, editor.view.dispatch);
  expect(composerText(editor.state.doc)).toBe("before replace after");
  editor.destroy();
});

it("leaves ordinary keyboard text and foreign-origin references unchanged", () => {
  const editor = headlessEditor("before after");
  for (const text of [
    "hello",
    "h",
    "https://example.com/?ref=discord%3Atest",
    "https://lilac.stw.tw/",
  ]) {
    expect(insertEditorReference(editor.view, 8, 8, text, "https://lilac.stw.tw")).toBe(false);
    expect(composerText(editor.state.doc)).toBe("before after");
  }
  editor.destroy();
});

it("keeps reference insertion selections valid after fitting the document", () => {
  const editor = headlessEditor("before\n\nafter");
  editor.view.dispatch(editor.state.tr.setSelection(new AllSelection(editor.state.doc)));
  insertEditorReference(
    editor.view,
    0,
    editor.state.doc.content.size,
    "/?ref=discord%3Atest",
    "https://lilac.stw.tw",
  );
  expect(editor.state.selection.from).toBe(2);
  expect(editor.state.selection.$from.nodeBefore?.type.name).toBe("composer_reference");
  editor.destroy();

  const code = headlessEditor("```\nabc\n```");
  insertEditorReference(code.view, 2, 2, "/?ref=discord%3Atest", "https://lilac.stw.tw");
  expect(code.state.selection.$from.parent.inlineContent).toBe(true);
  expect(code.state.selection.$from.nodeBefore?.type.name).toBe("composer_reference");
  expect(code.state.selection.$from.nodeAfter?.text).toBe("bc");
  code.destroy();
});

it("preserves active marks when inserting a reference", () => {
  const editor = headlessEditor("**abc**");
  insertEditorReference(editor.view, 2, 2, "/?ref=discord%3Atest", "https://lilac.stw.tw");
  expect(editor.state.selection.$from.nodeBefore?.marks.map((mark) => mark.type.name)).toEqual([
    "bold",
  ]);
  editor.view.dispatch(editor.state.tr.insertText("next"));
  expect(editor.state.selection.$from.nodeBefore?.marks.map((mark) => mark.type.name)).toEqual([
    "bold",
  ]);
  editor.destroy();
});

it("pastes copied message fragments inline at a tracked position", () => {
  const editor = headlessEditor("before after");
  editor.commands.setTextSelection(8);
  const paste = captureEditorPaste(editor);
  editor.view.dispatch(editor.state.tr.insertText("typed "));
  paste.insert("**middle** [file](attachment:key)");
  expect(writeComposerDocument(editor.state.doc)).toBe(
    "before typed **middle** [file](attachment:key)after",
  );
  expect(editor.state.doc.childCount).toBe(1);
  const cancelled = captureEditorPaste(editor);
  cancelled.cancel();
  cancelled.insert("discarded");
  expect(composerText(editor.state.doc)).not.toContain("discarded");
  editor.destroy();
});

it("completes a mention after a soft line break without deleting preceding text", () => {
  const editor = headlessEditor("hello\n$sk");
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  expect(composerCompletionPrefix(editor)).toBe("hello\n$sk");
  completeEditor(editor, "$skill", 3);
  expect(writeComposerDocument(editor.state.doc)).toBe("hello\n$skill ");
  editor.destroy();
});

it("replaces the rest of a command argument token after the cursor", () => {
  const editor = headlessEditor("/tarot 3 single more");
  editor.commands.setTextSelection(12);
  expect(composerCompletionPrefix(editor)).toBe("/tarot 3 si");
  completeEditor(editor, "spread=single", 2, undefined, { after: 4 });
  expect(composerText(editor.state.doc)).toBe("/tarot 3 spread=single  more");
  completeEditor(editor, "mode=", 0, undefined, { space: false });
  expect(composerText(editor.state.doc)).toContain("spread=single mode= more");
  editor.destroy();
});

it("completes a skill as a badge that keeps its mention syntax", () => {
  const editor = headlessEditor("use $ag");
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  completeEditor(editor, "$my_skill", 3, { id: "skill-1", name: "my_skill" });
  const badge = editor.state.doc.firstChild?.child(1);
  expect(badge?.type.name).toBe("composer_skill");
  expect(badge?.attrs).toMatchObject({ id: "skill-1", name: "my_skill" });
  expect(composerText(editor.state.doc)).toBe("use $my_skill ");
  expect(writeComposerDocument(editor.state.doc)).toBe("use $my\\_skill ");
  expect(editor.state.selection.from).toBe(editor.state.doc.content.size - 1);
  editor.destroy();
});

it("restores badges only for exact selected skill mentions outside code", () => {
  const text =
    "$review /skill:review $reviewer $review-next `$review` **x**$review $Better Result, $a+b\n\n```\n$review\n```";
  const editor = headlessEditor(text);
  const before = writeComposerDocument(editor.state.doc);
  markEditorSkills(editor, [
    { id: "r", name: "review" },
    { id: "b", name: "Better Result" },
    { id: "a", name: "a+b" },
  ]);
  const badges: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name === "composer_skill") badges.push(node.attrs.text);
  });
  expect(badges).toEqual(["$review", "/skill:review", "$Better Result", "$a+b"]);
  expect(editorSkillIds(editor.state.doc)).toEqual(["r", "b", "a"]);
  expect(writeComposerDocument(editor.state.doc)).toBe(before);
  editor.destroy();
});

it("remaps pasted file chips without losing selected skills or formatting", () => {
  const source = headlessEditor("**Review** $review [notes.txt](attachment:old)");
  const target = headlessEditor("");
  markEditorSkills(source, [{ id: "skill", name: "review" }]);
  const slice = new AllSelection(source.state.doc).content();
  const pasted = remapAttachmentSlice(slice, target.schema, new Map([["old", "new"]]));
  const transaction = target.state.tr.replaceSelection(pasted);
  expect(editorAttachmentKeys(transaction.doc)).toEqual(new Set(["new"]));
  expect(editorSkillIds(transaction.doc)).toEqual(["skill"]);
  expect(writeComposerDocument(transaction.doc)).toContain("**Review**");
  source.destroy();
  target.destroy();
});

it("preserves existing draft and submission syntax through the Tiptap document", () => {
  for (const text of [
    "",
    "first\n\n\nlast",
    "\nfirst",
    "first\n",
    "first\n\n",
    "**first**\n_last_",
    "# Heading\n\n**bold** _italic_ ~~strike~~ `code`\n\n* one\n* two\n\n1. first\n2. second\n\n> quote\n\n[link](https://example.com)\n\n```ts\nconst x = 1;\n```",
    "* one\n  * nested\n* two",
    "#### Fourth\n\n##### Fifth\n\n###### Sixth",
    "* [x] done\n* [ ] pending\n  * [x] nested",
    "before\n\n---\n\nafter",
    "3. third\n4. fourth",
    "> first\n> next\n>\n> paragraph",
    "**注意：**粗體 ~~刪除：~~文字",
    "https://example.com/a_b?q=one&next=two",
    '[example](https://example.com/a_(b) "A title")',
    "Before [**label**](https://example.com) after",
    "[line\nbreak](https://example.com)",
    "Before \uE0000\uE000 [example](https://example.com) after",
    "$my_skill",
    "/fixture-status ",
    "Compare [my_\\[draft\\].txt](attachment:file) after",
    "[x](attachment:a) [x](attachment:b)",
    "[Discussion](/?ref=discord%3Achannel&range=first..last)",
    "[#native:thread](/?ref=native%3Athread&message=message)",
  ]) {
    const expected = writeComposerBlocks(readComposerBlocks(text));
    const actual = writeComposerDocument(readComposerDocument(text));
    expect(actual).toBe(expected);
    expect(writeComposerDocument(readComposerDocument(actual))).toBe(actual);
    expect(actual).not.toContain("\uFEFF");
  }
});

it("keeps attachment identity and position through deletion and undo", () => {
  let state = EditorState.create({
    schema: composerSchema,
    doc: readComposerDocument(
      "**Before** [same.png](attachment:first) [same.png](attachment:second) after",
    ),
    plugins: [history()],
  });
  let position = 0;
  state.doc.descendants((node, pos) => {
    if (node.attrs.attachmentKey === "first") position = pos;
  });
  state = state.apply(state.tr.delete(position, position + 1));
  expect([...editorAttachmentKeys(state.doc)]).toEqual(["second"]);
  expect(writeComposerDocument(state.doc, false)).toBe("**Before**  same.png after");
  expect(
    undo(state, (transaction) => {
      state = state.apply(transaction);
    }),
  ).toBe(true);
  expect([...editorAttachmentKeys(state.doc)]).toEqual(["first", "second"]);
  expect(writeComposerDocument(state.doc)).toBe(
    "**Before** [same.png](attachment:first) [same.png](attachment:second) after",
  );
});

it("clears text and chips with select all and restores a valid empty paragraph", () => {
  let state = EditorState.create({
    schema: composerSchema,
    doc: readComposerDocument("**Text** [file](attachment:key)\n\nlast"),
  });
  state = state.apply(state.tr.setSelection(new AllSelection(state.doc)).deleteSelection());
  expect(writeComposerDocument(state.doc)).toBe("");
  expect([...editorAttachmentKeys(state.doc)]).toEqual([]);
  expect(state.doc.firstChild?.type.name).toBe("paragraph");
  state = state.apply(state.tr.insertText("hello"));
  expect(composerText(state.doc)).toBe("hello");
});

it("inserts a pasted reference into an empty document without a leading space", () => {
  let state = EditorState.create({ schema: composerSchema, doc: readComposerDocument("") });
  state = state.apply(
    state.tr
      .setSelection(TextSelection.create(state.doc, 1))
      .replaceSelectionWith(
        composerSchema.nodes.composer_reference!.create({ url: "/?ref=native%3Athread" }),
      ),
  );
  expect(writeComposerDocument(state.doc)).toBe("[#native:thread](/?ref=native%3Athread)");
});

it("leaves Ctrl+Alt+digit to the thread shortcuts", () => {
  const editor = headlessEditor("text");
  const press = (digit: string, key: string, modifiers: Partial<KeyboardEvent>) => {
    const keyCode = 48 + Number(digit);
    const event = { key, keyCode, ctrlKey: true, altKey: false, shiftKey: false, ...modifiers };
    // An unmounted editor keeps its keymaps on the extension manager, not on the state.
    return editor.extensionManager.plugins.some((plugin) =>
      plugin.props.handleKeyDown?.call(plugin, editor.view, event as KeyboardEvent),
    );
  };
  for (const digit of ["0", "1", "2", "3", "4", "5", "6"])
    expect(press(digit, digit, { altKey: true })).toBe(false);
  expect(editor.state.doc.firstChild?.type.name).toBe("paragraph");
  expect(press("7", "&", { shiftKey: true })).toBe(true);
  expect(editor.state.doc.firstChild?.type.name).toBe("orderedList");
});

function pressShiftEnter(editor: Editor) {
  const event = { key: "Enter", keyCode: 13, shiftKey: true, ctrlKey: false, altKey: false };
  return editor.extensionManager.plugins.some((plugin) =>
    plugin.props.handleKeyDown?.call(plugin, editor.view, event as KeyboardEvent),
  );
}

it("opens a code block when Shift+Enter follows a fence line", () => {
  const editor = headlessEditor("");
  // Typed rather than seeded: a seeded fence already parses as a code block.
  editor.view.dispatch(editor.state.tr.insertText("```ts", 1));
  expect(pressShiftEnter(editor)).toBe(true);
  const block = editor.state.doc.lastChild!;
  expect(block.type.name).toBe("codeBlock");
  expect(block.attrs.language).toBe("ts");
  expect(block.textContent).toBe("");
  editor.view.dispatch(editor.state.tr.insertText("let a = 1;"));
  expect(writeComposerDocument(editor.state.doc)).toBe("```ts\nlet a = 1;\n```");
  editor.destroy();
});

it("keeps fence text beside chips when Shift+Enter splits the line", () => {
  const editor = headlessEditor("");
  editor.commands.insertContent([
    { type: "composer_reference", attrs: { url: "/?ref=discord%3A1" } },
    { type: "text", text: "```" },
  ]);
  expect(pressShiftEnter(editor)).toBe(true);
  expect(editor.state.doc.firstChild?.type.name).toBe("paragraph");
  expect(editor.state.doc.firstChild?.child(0).type.name).toBe("composer_reference");
  editor.destroy();
});

it("pastes fences into a code block as literal text", () => {
  const editor = headlessEditor("````md\nbefore\n````");
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  const pasted = "\r\n```js\r\nconst a = `x`;\r```";
  const expected = writeComposerDocument(
    editor.state.tr.insertText(pasted.replace(/\r\n?/g, "\n")).doc,
  );
  expect(inlinePasteLength(editor, pasted)).toBe(expected.length);
  expect(insertCodeBlockText(editor.view, pasted)).toBe(true);
  expect(editor.state.doc.childCount).toBe(1);
  expect(editor.state.doc.firstChild?.textContent).toBe("before\n```js\nconst a = `x`;\n```");
  expect(writeComposerDocument(editor.state.doc)).toBe(
    "````md\nbefore\n```js\nconst a = `x`;\n```\n````",
  );
  editor.commands.setContent({ type: "doc", content: [{ type: "paragraph" }] });
  expect(insertCodeBlockText(editor.view, "```")).toBe(false);
  editor.destroy();
});

it("writes an edited draft the same as writing all of its blocks at once", () => {
  const draft = [
    "## Plan",
    "Ask $agent-browser to read [the notes](https://example.com/notes), [the plan], and www.example.com.",
    "[the plan]: https://example.com/plan",
    "* one\n* two\n  * nested",
    "between",
    "* three",
    "- dash",
    "> * quoted first",
    "1. first\n2. second",
    "> quote\n> * quoted item",
    "```ts\nconst day = 1;\n```",
    "| Item | Cost |\n| --- | --- |\n| Train | 3 |",
    "[file.txt](attachment:file)",
    "trailing&#x20;&#x20;",
    "",
  ].join("\n\n");
  let state = EditorState.create({ schema: composerSchema, doc: readComposerDocument(draft) });
  const edits = [
    (tr: Transaction) => tr.insertText("x", 3),
    (tr: Transaction) => tr.insertText(" [a](https://a.test)", tr.doc.child(1).nodeSize),
    (tr: Transaction) => tr.split(tr.doc.child(0).nodeSize + 4),
    (tr: Transaction) => tr.delete(1, 4),
    (tr: Transaction) => {
      // Removing the paragraph between two lists makes them adjacent.
      let range: [number, number] | undefined;
      tr.doc.forEach((node, offset) => {
        if (node.textContent === "between") range = [offset, offset + node.nodeSize];
      });
      return tr.delete(...range!);
    },
    (tr: Transaction) => tr.insertText("|", tr.doc.content.size - 1),
    (tr: Transaction) => {
      // A quote that opens with a list writes a different bullet after a list than after a paragraph.
      let quote = 0;
      tr.doc.forEach((node, offset) => {
        if (node.textContent === "quoted first") quote = offset;
      });
      return tr.insert(
        quote,
        composerSchema.nodes.paragraph!.create(null, composerSchema.text("gap")),
      );
    },
  ];
  for (const edit of edits) {
    state = state.apply(edit(state.tr));
    const blocks = composerDocumentBlocks(state.doc);
    for (const references of [true, false])
      expect(writeComposerDocument(state.doc, references)).toBe(
        writeComposerBlocks(blocks, references),
      );
    expect(composerText(state.doc)).toBe(composerBlocksText(blocks));
  }
});

it("keeps an attachment key that contains the syntax marker", () => {
  const doc = readComposerDocument("[file](attachment:\uE0000\uE000) https://a.test\n\n\uE000");
  const blocks = composerDocumentBlocks(doc);
  expect(writeComposerDocument(doc)).toContain("[file](attachment:\uE0000\uE000)");
  expect(writeComposerDocument(doc)).toBe(writeComposerBlocks(blocks));
  expect(writeComposerBlocks(blocks.slice(0, 1))).toContain("[file](attachment:\uE0000\uE000)");
});
