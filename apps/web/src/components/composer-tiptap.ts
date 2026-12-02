import { closeHistory } from "@tiptap/pm/history";
import { Extension, Node, getSchema, type Editor, type JSONContent } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import CodeBlock from "@tiptap/extension-code-block";
import Placeholder from "@tiptap/extension-placeholder";
import Heading from "@tiptap/extension-heading";
import Paragraph from "@tiptap/extension-paragraph";
import { Fragment, Slice, type Node as DocumentNode, type Schema } from "@tiptap/pm/model";
import { EditorState, TextSelection, Plugin } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import {
  parseReferenceHref,
  referenceHref,
  citationHref,
  citationInputFits,
  type AssistantCitation,
} from "@stanley2058/lilac-client-protocol";
import {
  BLOCKQUOTE,
  CODE_BLOCK,
  CODE_LINE,
  PARAGRAPH,
  RULE,
  composerBlocksText,
  nodeString,
  readComposerBlocks,
  writeComposerPart,
  writeComposerParts,
  type ComposerBlock,
  type ComposerMarkdownPart,
  type ComposerNode,
} from "./composer-markdown";
import type { Attachment } from "../types";
import { skillMentionPattern } from "./skill-mentions";
import { isWorkflowRunId, splitWorkflowRunIds } from "../workflow-run-id";

export const attachmentNode = Node.create({
  name: "composer_attachment",
  group: "inline",
  inline: true,
  atom: true,
  selectable: false,
  addAttributes: () => ({ attachmentKey: { default: "" }, name: { default: "File" } }),
  parseHTML: () => [{ tag: "span[data-composer-attachment]" }],
  renderHTML: ({ HTMLAttributes }) => [
    "span",
    { ...HTMLAttributes, "data-composer-attachment": "", contenteditable: "false" },
    HTMLAttributes.name,
  ],
});
export const referenceNode = Node.create({
  name: "composer_reference",
  group: "inline",
  inline: true,
  atom: true,
  selectable: false,
  addAttributes: () => ({ url: { default: "" } }),
  parseHTML: () => [{ tag: "span[data-composer-reference]" }],
  renderHTML: ({ HTMLAttributes }) => [
    "span",
    { ...HTMLAttributes, "data-composer-reference": "", contenteditable: "false" },
    HTMLAttributes.url,
  ],
});
/** Saves as the plain id, so the agent receives text it can use directly. */
export const workflowRunNode = Node.create({
  name: "composer_workflow_run",
  group: "inline",
  inline: true,
  atom: true,
  selectable: false,
  addAttributes: () => ({ runId: { default: "" } }),
  parseHTML: () => [{ tag: "span[data-composer-workflow-run]" }],
  renderHTML: ({ HTMLAttributes }) => [
    "span",
    { ...HTMLAttributes, "data-composer-workflow-run": "", contenteditable: "false" },
    HTMLAttributes.runId,
  ],
});
export const citationNode = Node.create({
  name: "composer_citation",
  group: "inline",
  inline: true,
  atom: true,
  selectable: false,
  addAttributes: () => ({ url: { default: "" }, citationKey: { default: "" } }),
  parseHTML: () => [{ tag: "span[data-composer-citation]" }],
  renderHTML: ({ HTMLAttributes }) => [
    "span",
    { ...HTMLAttributes, "data-composer-citation": "", contenteditable: "false" },
    "Assistant quote",
  ],
  addProseMirrorPlugins: () => [
    new Plugin({
      filterTransaction: (transaction) => {
        if (!transaction.docChanged) return true;
        let containsCitation = false;
        transaction.doc.descendants((node) => {
          if (node.type.name === "composer_citation") containsCitation = true;
        });
        return !containsCitation || citationInputFits(writeComposerDocument(transaction.doc));
      },
    }),
  ],
});

export function insertEditorCitation(editor: Editor, citation: AssistantCitation) {
  const key = crypto.randomUUID();
  const { from, to } = editor.state.selection;
  const before = from > 1 && /\S/.test(editor.state.doc.textBetween(from - 1, from));
  const node = editor.schema.nodes.composer_citation!.create({
    url: citationHref(citation),
    citationKey: key,
  });
  const transaction = editor.state.tr;
  const nodes = [...(before ? [editor.schema.text(" ")] : []), node, editor.schema.text(" ")];
  const inserted = editor.schema.nodes.paragraph!.create(null, nodes).content;
  transaction.replaceWith(from, to, inserted);
  if (!citationInputFits(writeComposerDocument(transaction.doc))) return;
  transaction.setSelection(
    TextSelection.create(transaction.doc, from + (before ? 1 : 0) + node.nodeSize + 1),
  );
  editor.view.dispatch(transaction);
  return { key, before };
}
export const skillNode = Node.create({
  name: "composer_skill",
  group: "inline",
  inline: true,
  atom: true,
  selectable: false,
  addAttributes: () => ({ id: { default: "" }, name: { default: "" }, text: { default: "" } }),
  parseHTML: () => [{ tag: "span[data-composer-skill]" }],
  renderHTML: ({ HTMLAttributes }) => [
    "span",
    { ...HTMLAttributes, "data-composer-skill": "", contenteditable: "false" },
    HTMLAttributes.text,
  ],
});

function insertedInlineNode(schema: Schema, text: string, origin: string) {
  if (isWorkflowRunId(text)) return schema.nodes.composer_workflow_run!.create({ runId: text });
  const target = parseReferenceHref(text, origin);
  return target
    ? schema.nodes.composer_reference!.create({ url: referenceHref(target) })
    : undefined;
}

function positionInCode(state: EditorState, position: number) {
  const resolved = state.doc.resolve(position);
  const isCode = (mark: { type: { name: string } }) => mark.type.name === "code";
  return (
    resolved.parent.type.spec.code === true ||
    resolved.marks().some(isCode) ||
    (state.storedMarks?.some(isCode) ?? false)
  );
}

/** Code blocks keep pasted text verbatim; parsing it as Markdown would let its fences end the block. */
function codeBlockPaste(state: EditorState, text: string) {
  if (!state.selection.$from.parent.type.spec.code) return;
  return state.tr.insertText(text.replace(/\r\n?/g, "\n"));
}
export function insertCodeBlockText(view: EditorView, text: string): boolean {
  const transaction = codeBlockPaste(view.state, text);
  if (!transaction) return false;
  view.dispatch(transaction.scrollIntoView());
  return true;
}

/** A chip cannot sit inside code, and placing one there would split the surrounding code apart. */
export function insertLiteralWorkflowRunIds(view: EditorView, text: string): boolean {
  if (!positionInCode(view.state, view.state.selection.from)) return false;
  if (!splitWorkflowRunIds(text).some((part) => part.runId)) return false;
  view.dispatch(view.state.tr.insertText(text).scrollIntoView());
  return true;
}

function chipWorkflowRunIdsInFragment(fragment: Fragment, schema: Schema): Fragment {
  const nodes: DocumentNode[] = [];
  fragment.forEach((node) => {
    if (node.isText && !node.marks.some((mark) => mark.type.name === "code")) {
      for (const part of splitWorkflowRunIds(node.text ?? ""))
        nodes.push(
          part.runId
            ? schema.nodes.composer_workflow_run!.create({ runId: part.text }, null, node.marks)
            : schema.text(part.text, node.marks),
        );
      return;
    }
    nodes.push(
      node.isLeaf || node.type.spec.code
        ? node
        : node.copy(chipWorkflowRunIdsInFragment(node.content, schema)),
    );
  });
  return Fragment.fromArray(nodes);
}

/** Rich-text pastes skip the plain-text reader, so their ids are converted here. */
export function chipWorkflowRunIds(slice: Slice, schema: Schema): Slice {
  return new Slice(
    chipWorkflowRunIdsInFragment(slice.content, schema),
    slice.openStart,
    slice.openEnd,
  );
}

export function insertEditorReference(
  view: EditorView,
  from: number,
  to: number,
  text: string,
  origin: string,
): boolean {
  if (isWorkflowRunId(text.trim()) && positionInCode(view.state, from)) return false;
  const node = insertedInlineNode(view.state.schema, text.trim(), origin);
  if (!node) return false;
  const transaction = view.state.tr;
  if (transaction.selection.from !== from || transaction.selection.to !== to)
    transaction.setSelection(TextSelection.create(transaction.doc, from, to));
  view.dispatch(transaction.replaceSelectionWith(node).scrollIntoView());
  return true;
}

const indentation = Extension.create({
  name: "composerIndentation",
  addGlobalAttributes: () => [
    {
      types: ["bulletList"],
      attributes: { composerListStyle: { default: "disc" } },
    },
    {
      types: ["listItem"],
      attributes: { checked: { default: null } },
    },
    {
      types: ["paragraph", "heading", "blockquote", "codeBlock"],
      attributes: {
        indent: {
          default: 0,
          renderHTML: (attributes) =>
            attributes.indent ? { style: `margin-left: ${attributes.indent * 24}px` } : {},
        },
      },
    },
  ],
  addKeyboardShortcuts() {
    const indent = (delta: number) => {
      if (this.editor.isActive("listItem"))
        return delta > 0
          ? this.editor.commands.sinkListItem("listItem")
          : this.editor.commands.liftListItem("listItem");
      const { $from } = this.editor.state.selection;
      return this.editor.commands.updateAttributes($from.parent.type.name, {
        indent: Math.max(0, Number($from.parent.attrs.indent) + delta),
      });
    };
    return {
      Tab: () => indent(1),
      "Shift-Tab": () => indent(-1),
      "Shift-Enter": () =>
        this.editor.commands.first(({ commands }) => [
          () => openCodeFence(this.editor),
          () => commands.newlineInCode(),
          () => commands.splitListItem("listItem"),
          () => commands.splitBlock(),
        ]),
    };
  },
});

/** Enter sends, so Shift+Enter after a fence line opens the code block that Enter opens elsewhere. */
function openCodeFence(editor: Editor): boolean {
  const { state } = editor;
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.type.name !== "paragraph") return false;
  const line = $from.parent.textContent;
  // Chips and line breaks add size without text; converting would delete them.
  if ($from.parentOffset !== line.length || $from.parent.content.size !== line.length) return false;
  const match = /^```([^\s`]*)$/.exec(line);
  if (!match) return false;
  const codeBlock = state.schema.nodes.codeBlock!;
  const start = $from.start();
  const transaction = state.tr.delete(start, $from.pos);
  transaction.setBlockType(start, start, codeBlock, {
    indent: $from.parent.attrs.indent,
    language: match[1] || null,
  });
  if (transaction.doc.resolve(start).parent.type !== codeBlock) return false;
  editor.view.dispatch(transaction.scrollIntoView());
  return true;
}

const horizontalRule = Node.create({
  name: "horizontalRule",
  group: "block",
  parseHTML: () => [{ tag: "hr" }],
  renderHTML: () => ["hr"],
});

// Mod-Alt-0..6 belong to the thread shortcuts; the editor would otherwise consume them first.
const noShortcuts = { addKeyboardShortcuts: () => ({}) };

const baseExtensions = [
  StarterKit.configure({
    link: false,
    underline: false,
    horizontalRule: false,
    trailingNode: false,
    heading: false,
    paragraph: false,
    codeBlock: false,
  }),
  Paragraph.extend(noShortcuts),
  Heading.extend(noShortcuts).configure({ levels: [1, 2, 3, 4, 5, 6] }),
  indentation,
  horizontalRule,
];
/** Lets the editor register the code block with its node view. */
export function composerExtensionsWith(codeBlock: typeof CodeBlock) {
  return [...baseExtensions, codeBlock];
}
export const composerCodeBlock = CodeBlock;
export const composerExtensions = composerExtensionsWith(composerCodeBlock);
export const composerSchema = getSchema([
  ...composerExtensions,
  attachmentNode,
  referenceNode,
  workflowRunNode,
  skillNode,
  citationNode,
]);
export { Placeholder };

const markKeys = ["bold", "italic", "strikethrough", "code"] as const;
const marks = { bold: "bold", italic: "italic", strikethrough: "strike", code: "code" };
function inline(nodes: ComposerNode[]): JSONContent[] {
  return nodes.flatMap<JSONContent>((node) => {
    if ("text" in node) {
      const nodeMarks = markKeys.filter((key) => node[key]).map((key) => ({ type: marks[key] }));
      return node.text
        .split("\n")
        .flatMap<JSONContent>((text, index) => [
          ...(index ? [{ type: "hardBreak" }] : []),
          ...(node.code
            ? [{ type: "text", text, marks: nodeMarks }].filter(() => text)
            : splitWorkflowRunIds(text).map((part) =>
                part.runId
                  ? { type: workflowRunNode.name, attrs: { runId: part.text }, marks: nodeMarks }
                  : { type: "text", text: part.text, marks: nodeMarks },
              )),
        ]);
    }
    if (node.type === "composer_attachment")
      return [{ type: node.type, attrs: { attachmentKey: node.attachmentKey, name: node.name } }];
    if (node.type === "composer_reference") return [{ type: node.type, attrs: { url: node.url } }];
    if (node.type === "composer_citation")
      return [{ type: node.type, attrs: { url: node.url, citationKey: crypto.randomUUID() } }];
    return inline(node.children);
  });
}
function block(node: ComposerBlock): JSONContent {
  const attrs = {
    indent: typeof node.indent === "number" && !node.listStyleType ? node.indent : 0,
  };
  if (node.type === CODE_BLOCK) {
    const text = node.children.map(nodeString).join("\n");
    return {
      type: "codeBlock",
      attrs: { ...attrs, language: node.lang ?? null },
      content: text ? [{ type: "text", text }] : [],
    };
  }
  if (node.type === BLOCKQUOTE) {
    const children = node.children.filter((child): child is ComposerBlock => !("text" in child));
    return {
      type: "blockquote",
      attrs,
      content: children.length
        ? blocks(children)
        : [{ type: "paragraph", content: inline(node.children) }],
    };
  }
  if (/^h[1-6]$/.test(node.type))
    return {
      type: "heading",
      attrs: { ...attrs, level: Number(node.type.slice(1)) },
      content: inline(node.children),
    };
  if (node.type === RULE) return { type: "horizontalRule" };
  return { type: "paragraph", attrs, content: inline(node.children) };
}
function blocks(nodes: ComposerBlock[]): JSONContent[] {
  const result: JSONContent[] = [];
  let index = 0;
  function list(depth: number): JSONContent {
    const first = nodes[index]!;
    const style = first.listStyleType;
    const content: JSONContent[] = [];
    while (index < nodes.length) {
      const node = nodes[index]!;
      const level = Number(node.indent ?? 1);
      if (!node.listStyleType || level < depth || (level === depth && node.listStyleType !== style))
        break;
      if (level > depth && content.length) {
        content.at(-1)!.content!.push(list(level));
        continue;
      }
      index++;
      content.push({
        type: "listItem",
        attrs: { checked: node.checked ?? null },
        content: [block(node)],
      });
    }
    return {
      type: style === "decimal" ? "orderedList" : "bulletList",
      attrs: style === "decimal" ? { start: first.listStart ?? 1 } : { composerListStyle: style },
      content,
    };
  }
  while (index < nodes.length) {
    const node = nodes[index]!;
    if (node.listStyleType) {
      result.push(list(Number(node.indent ?? 1)));
      continue;
    }
    result.push(block(node));
    index++;
  }
  return result.length ? result : [{ type: "paragraph" }];
}

export function readComposerDocument(text: string, schema: Schema = composerSchema): DocumentNode {
  return schema.nodeFromJSON({ type: "doc", content: blocks(readComposerBlocks(text)) });
}
function leafMarks(node: DocumentNode) {
  return Object.fromEntries(
    node.marks.map((mark) => [
      mark.type.name === "strike" ? "strikethrough" : mark.type.name,
      true,
    ]),
  );
}
function leaves(node: DocumentNode): ComposerNode[] {
  const result: ComposerNode[] = [];
  node.forEach((child) => {
    if (child.isText) {
      result.push({ text: child.text ?? "", ...leafMarks(child) });
      return;
    }
    if (child.type.name === "hardBreak") {
      result.push({ text: "\n" });
      return;
    }
    if (child.type.name === "composer_skill") {
      result.push({ text: child.attrs.text });
      return;
    }
    if (child.type.name === workflowRunNode.name) {
      result.push({ text: child.attrs.runId, ...leafMarks(child) });
      return;
    }
    result.push({ type: child.type.name, ...child.attrs, children: [{ text: "" }] });
  });
  const merged: ComposerNode[] = [];
  for (const child of result) {
    const previous = merged.at(-1);
    if (
      previous &&
      "text" in previous &&
      "text" in child &&
      markKeys.every((key) => previous[key] === child[key])
    ) {
      previous.text += child.text;
      continue;
    }
    merged.push(child);
  }
  return merged.length ? merged : [{ text: "" }];
}
function plateList(list: DocumentNode, depth: number): ComposerBlock[] {
  const result: ComposerBlock[] = [];
  list.forEach((item, _, index) => {
    item.forEach((part) => {
      if (part.type.name === "bulletList" || part.type.name === "orderedList") {
        result.push(...plateList(part, depth + 1));
        return;
      }
      result.push({
        ...plateBlock(part),
        indent: depth + 1,
        listStyleType: list.type.name === "orderedList" ? "decimal" : list.attrs.composerListStyle,
        ...(typeof item.attrs.checked === "boolean" ? { checked: item.attrs.checked } : {}),
        ...(list.type.name === "orderedList"
          ? { listStart: Number(list.attrs.start) + index }
          : {}),
      });
    });
  });
  return result;
}
function isListNode(node: DocumentNode) {
  return node.type.name === "bulletList" || node.type.name === "orderedList";
}
function plateNode(node: DocumentNode): ComposerBlock[] {
  return isListNode(node) ? plateList(node, 0) : [plateBlock(node)];
}
/** The document as the flat block list that `writeComposerBlocks` writes in one pass. */
export function composerDocumentBlocks(doc: DocumentNode): ComposerBlock[] {
  return plateBlocks(doc);
}
function plateBlocks(node: DocumentNode): ComposerBlock[] {
  const result: ComposerBlock[] = [];
  node.forEach((child) => result.push(...plateNode(child)));
  return result;
}
function plateBlock(node: DocumentNode): ComposerBlock {
  const name = node.type.name;
  if (name === "horizontalRule") return { type: RULE, children: [{ text: "" }] };
  if (name === "blockquote")
    return { type: BLOCKQUOTE, children: plateBlocks(node), indent: node.attrs.indent };
  if (name === "codeBlock")
    return {
      type: CODE_BLOCK,
      lang: node.attrs.language ?? undefined,
      children: node.textContent
        .split("\n")
        .map((text) => ({ type: CODE_LINE, children: [{ text }] })),
      indent: node.attrs.indent,
    };
  return {
    type: name === "heading" ? `h${node.attrs.level}` : PARAGRAPH,
    children: leaves(node),
    indent: node.attrs.indent,
  };
}
type CachedPart = { nodes: readonly DocumentNode[]; part: ComposerMarkdownPart };
// Edits replace only the top-level nodes they touch, so the other parts stay cached by identity.
const markdownParts = {
  draft: new WeakMap<DocumentNode, CachedPart>(),
  sent: new WeakMap<DocumentNode, CachedPart>(),
};

function cachedPart(nodes: readonly DocumentNode[], references: boolean) {
  const cache = references ? markdownParts.draft : markdownParts.sent;
  const cached = cache.get(nodes[0]!);
  if (
    cached?.nodes.length === nodes.length &&
    cached.nodes.every((node, index) => node === nodes[index])
  )
    return cached.part;
  const part = writeComposerPart(nodes.flatMap(plateNode), references);
  cache.set(nodes[0]!, { nodes, part });
  return part;
}

function documentParts(doc: DocumentNode, references: boolean): ComposerMarkdownPart[] {
  const parts: ComposerMarkdownPart[] = [];
  let index = 0;
  while (index < doc.childCount) {
    const nodes = [doc.child(index++)];
    // Adjacent lists can write one Markdown list, so they share a part.
    while (isListNode(nodes[0]!) && index < doc.childCount && isListNode(doc.child(index)))
      nodes.push(doc.child(index++));
    parts.push(cachedPart(nodes, references));
  }
  return parts;
}

/** Writes the draft Markdown, or with `references: false` the Markdown a send delivers. */
export function writeComposerDocument(doc: DocumentNode, references = true): string {
  return writeComposerParts(documentParts(doc, references));
}
const nodeTexts = new WeakMap<DocumentNode, string>();
export function composerText(doc: DocumentNode): string {
  const texts: string[] = [];
  doc.forEach((node) => {
    let text = nodeTexts.get(node);
    if (text === undefined) {
      text = composerBlocksText(plateNode(node));
      nodeTexts.set(node, text);
    }
    texts.push(text);
  });
  return texts.join("\n\n");
}
export function composerCompletionPrefix(editor: Editor): string {
  const { empty, $from } = editor.state.selection;
  if (!empty || $from.parent.type.name === "codeBlock") return "";
  return $from.parent.textBetween(0, $from.parentOffset, "", (node) =>
    node.type.name === "hardBreak" ? "\n" : "",
  );
}
export function editorAttachmentKeys(doc: DocumentNode | Fragment): Set<string> {
  const keys = new Set<string>();
  doc.descendants((node) => {
    if (node.type.name === "composer_attachment" && typeof node.attrs.attachmentKey === "string")
      keys.add(node.attrs.attachmentKey);
  });
  return keys;
}

function remapAttachmentFragment(fragment: Fragment, keys: ReadonlyMap<string, string>): Fragment {
  const nodes: DocumentNode[] = [];
  fragment.forEach((node) => {
    const key =
      node.type.name === "composer_attachment" ? keys.get(node.attrs.attachmentKey) : undefined;
    if (key) {
      nodes.push(node.type.create({ ...node.attrs, attachmentKey: key }, node.content, node.marks));
      return;
    }
    nodes.push(node.isLeaf ? node : node.copy(remapAttachmentFragment(node.content, keys)));
  });
  return Fragment.fromArray(nodes);
}

export function remapAttachmentSlice(
  slice: Slice,
  schema: Schema,
  keys: ReadonlyMap<string, string>,
): Slice {
  const remapped = new Slice(
    remapAttachmentFragment(slice.content, keys),
    slice.openStart,
    slice.openEnd,
  );
  return Slice.fromJSON(schema, remapped.toJSON());
}
export type ComposerSkill = { id: string; name: string };
export function editorSkillIds(doc: DocumentNode): string[] {
  const ids = new Set<string>();
  doc.descendants((node) => {
    if (node.type.name === "composer_skill") ids.add(node.attrs.id);
  });
  return [...ids];
}
export function insertEditorAttachment(
  editor: Editor,
  attachment: Pick<Attachment, "key"> &
    (
      | { file: Pick<File, "name">; reference?: never }
      | { file?: never; reference: Pick<NonNullable<Attachment["reference"]>, "name"> }
    ),
) {
  const { from } = editor.state.selection;
  const previous = editor.state.doc.textBetween(Math.max(0, from - 1), from, "", "x");
  editor.commands.insertContent([
    ...(/\S/.test(previous) ? [{ type: "text", text: " " }] : []),
    {
      type: "composer_attachment",
      attrs: {
        attachmentKey: attachment.key,
        name: (attachment.file ?? attachment.reference).name,
      },
    },
    { type: "text", text: " " },
  ]);
}
export function insertNewEditorAttachments(
  editor: Editor,
  attachments: readonly Attachment[],
  seen: ReadonlySet<string>,
): Attachment[] {
  const references = editorAttachmentKeys(editor.state.doc);
  const rejected: Attachment[] = [];
  for (const attachment of attachments) {
    if (seen.has(attachment.key) || references.has(attachment.key)) continue;
    insertEditorAttachment(editor, attachment);
    // The citation filter drops a chip that would push the draft past the citation input limit.
    if (!editorAttachmentKeys(editor.state.doc).has(attachment.key)) rejected.push(attachment);
  }
  return rejected;
}
export function plainTextPasteSlice(text: string, schema: Schema) {
  return Slice.maxOpen(readComposerDocument(text, schema).content);
}
/** Serialized draft length after pasting `text` inline over the current selection. */
export function inlinePasteLength(editor: Editor, text: string): number {
  const { state } = editor;
  const transaction =
    codeBlockPaste(state, text) ??
    state.tr.replaceSelection(plainTextPasteSlice(text, state.schema));
  return writeComposerDocument(transaction.doc).length;
}
export function captureEditorPaste(editor: Editor) {
  let range: { from: number; to: number } | undefined = {
    from: editor.state.selection.from,
    to: editor.state.selection.to,
  };
  const map = ({ transaction }: { transaction: import("@tiptap/pm/state").Transaction }) => {
    if (range)
      range = {
        from: transaction.mapping.map(range.from, 1),
        to: transaction.mapping.map(range.to, 1),
      };
  };
  editor.on("transaction", map);
  const cancel = () => {
    range = undefined;
    editor.off("transaction", map);
  };
  return {
    cancel,
    insert(text: string) {
      const at = range;
      cancel();
      if (!at || editor.isDestroyed) return;
      editor.view.dispatch(
        editor.state.tr
          .setSelection(TextSelection.create(editor.state.doc, at.from, at.to))
          .replaceSelection(Slice.maxOpen(readComposerDocument(text, editor.schema).content))
          .scrollIntoView(),
      );
    },
  };
}
/** `after` extends the replacement past the cursor; `space` appends a separating space. */
export type CompletionRange = { space?: boolean; after?: number };
export function completeEditor(
  editor: Editor,
  text: string,
  length: number,
  skill?: ComposerSkill,
  { space = true, after = 0 }: CompletionRange = {},
) {
  const { from } = editor.state.selection;
  const start = Math.max(1, from - length);
  const end = Math.min(from + after, editor.state.selection.$from.end());
  const { schema, tr } = editor.state;
  if (!skill) {
    editor.view.dispatch(tr.insertText(space ? `${text} ` : text, start, end).scrollIntoView());
    return;
  }
  editor.view.dispatch(
    tr
      .replaceWith(start, from, [
        schema.nodes.composer_skill!.create({ ...skill, text }),
        schema.text(" "),
      ])
      .scrollIntoView(),
  );
}
// Drafts store skill mentions as text. Restore badges for mentions of skills the draft selected.
export function markEditorSkills(
  editor: Editor,
  skills: readonly ComposerSkill[],
  emitUpdate = true,
) {
  if (!skills.length) return;
  const pattern = skillMentionPattern(skills.map((skill) => skill.name));
  const { schema, tr } = editor.state;
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === "codeBlock") return false;
    if (!node.isText || node.marks.some((mark) => mark.type.name === "code")) return;
    const before = editor.state.doc.resolve(pos).nodeBefore;
    const boundary = !before || before.type.name === "hardBreak";
    for (const match of node.text!.matchAll(pattern)) {
      if (match.index === 0 && !match[1] && !boundary) continue;
      const from = pos + match.index + match[1]!.length;
      tr.replaceWith(
        tr.mapping.map(from),
        tr.mapping.map(from + match[2]!.length),
        schema.nodes.composer_skill!.create({
          id: skills.find((skill) => skill.name === match[3])!.id,
          name: match[3],
          text: match[2],
        }),
      );
    }
  });
  if (tr.docChanged)
    editor.view.dispatch(tr.setMeta("addToHistory", false).setMeta("preventUpdate", !emitUpdate));
}
export function replaceEditorDocument(editor: Editor, text: string) {
  const doc = readComposerDocument(text, editor.schema);
  editor.view.updateState(
    EditorState.create({
      schema: editor.schema,
      doc,
      plugins: editor.state.plugins,
      selection: TextSelection.atEnd(doc),
    }),
  );
}

function updateEditorContent(editor: Editor, content: JSONContent) {
  editor.view.dispatch(closeHistory(editor.state.tr));
  editor.commands.setContent(content, { emitUpdate: false });
  editor.view.dispatch(closeHistory(editor.state.tr));
}

export function updateEditorDocument(editor: Editor, text: string) {
  updateEditorContent(editor, readComposerDocument(text, editor.schema).toJSON());
}

export type ComposerReplacement = {
  id: symbol;
  text: string;
  documentKey: string;
  previous?: { text: string; skills: readonly ComposerSkill[] };
};

export function applyEditorRewind(
  editor: Editor,
  replacement: ComposerReplacement,
  skills: readonly ComposerSkill[],
) {
  markEditorSkills(editor, skills, false);
  if (replacement.previous?.text.trim()) {
    const visible = editor.state.doc.toJSON();
    updateEditorDocument(editor, replacement.previous.text);
    markEditorSkills(editor, replacement.previous.skills, false);
    updateEditorContent(editor, visible);
  }
  updateEditorDocument(editor, replacement.text);
}
