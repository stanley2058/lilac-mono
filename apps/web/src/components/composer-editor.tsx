import { closeHistory, isHistoryTransaction } from "@tiptap/pm/history";
import { Kbd } from "./ui/kbd";
import { toast } from "./ui/toast";
import { createPortal } from "react-dom";
import { shortcutOverlayOpen } from "../shortcuts";
import { shouldFocusComposer } from "../composer-focus";
import { formatBinding, ariaBinding } from "../keybindings";
import {
  parseReferenceHref,
  parseCitationHref,
  citationHref,
  citationInputFits,
  withCitationComment,
} from "@stanley2058/lilac-client-protocol";
import { registerCitationComposer } from "../citation-store";
import type { CitationAnchor } from "../assistant-selection";
import { CitationChip } from "./CitationChip";
import { ConversationBadge } from "./ConversationReference";
import { WorkflowRunChip } from "./WorkflowRunChip";
import { FileIcon } from "./FileIcon";
import { SkillBadge } from "./SkillBadge";
import { CodeLanguagePicker } from "./CodeLanguagePicker";
import { FileActions } from "./FileActions";
import { FileTargetPreview } from "./FileViewer";
import type { FileTarget } from "../file-target";
import { useOptionalWorkspace } from "../workspace-context";
import {
  memo,
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useImperativeHandle,
  useRef,
  useState,
  type Ref,
} from "react";
import {
  Bold,
  Italic,
  Strikethrough,
  Code,
  Heading2,
  Quote,
  List,
  ListOrdered,
  SquareCode,
  X,
  RotateCcw,
} from "lucide-react";
import { IconButton } from "./ui";
import { Button, inlineChipStyles } from "./ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import type { Attachment } from "../types";

import {
  EditorContent,
  NodeViewContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  useEditor,
  type NodeViewProps,
} from "@tiptap/react";
import { type Editor } from "@tiptap/core";
import { Slice } from "@tiptap/pm/model";
import { Selection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import {
  composerCodeBlock,
  composerExtensionsWith,
  attachmentNode,
  referenceNode,
  workflowRunNode,
  citationNode,
  insertEditorCitation,
  skillNode,
  markEditorSkills,
  readComposerDocument,
  writeComposerDocument,
  composerText,
  composerCompletionPrefix,
  insertNewEditorAttachments,
  captureEditorPaste,
  inlinePasteLength,
  plainTextPasteSlice,
  Placeholder,
  editorAttachmentKeys,
  remapAttachmentSlice,
  editorSkillIds,
  type ComposerSkill,
  completeEditor,
  replaceEditorDocument,
  updateEditorDocument,
  applyEditorRewind,
  type ComposerReplacement,
  chipWorkflowRunIds,
  insertEditorReference,
  insertLiteralWorkflowRunIds,
  insertCodeBlockText,
  type CompletionRange,
} from "./composer-tiptap";
import { caretRefreshKey, composerCaretRefresh } from "./composer-caret-refresh";
import { composerDictation, markEditorDictation, type DictationMark } from "./composer-dictation";
import { isHeicImage } from "../attachment-image";
import { displayImageUrl } from "../http";
import { useImageFailure } from "../image-retry";
import { useImageThumbnail, type ThumbnailCache } from "../image-thumbnail";
export {
  composerSubmission,
  remapComposerAttachments,
  resolveComposerAttachments,
  restoreMessageAttachments,
} from "./composer-markdown";
const emptyAttachments: readonly Attachment[] = [];
const emptySkills: readonly ComposerSkill[] = [];
type OpenCitation = { key: string; anchor?: CitationAnchor; fresh?: { before: boolean } };
const CitationEditorContext = createContext<{
  open?: OpenCitation;
  setOpen: (open: OpenCitation | undefined) => void;
  send: () => void;
}>({ setOpen() {}, send() {} });

function CitationElement(props: NodeViewProps) {
  const context = useContext(CitationEditorContext);
  const citation = parseCitationHref(props.node.attrs.url as string);
  const key = props.node.attrs.citationKey as string;
  if (!citation) return <NodeViewWrapper as="span">Assistant quote</NodeViewWrapper>;
  const open = context.open?.key === key ? context.open : undefined;
  const position = () => props.getPos();
  const save = (comment: string): boolean => {
    const pos = position();
    if (!props.editor.isEditable || pos === undefined) return false;
    const node = props.editor.state.doc.nodeAt(pos);
    if (!node || node.type.name !== "composer_citation") return false;
    const transaction = props.editor.state.tr.setNodeMarkup(pos, undefined, {
      ...node.attrs,
      url: citationHref(withCitationComment(citation, comment)),
    });
    if (!citationInputFits(writeComposerDocument(transaction.doc))) return false;
    props.editor.view.dispatch(transaction);
    return true;
  };
  return (
    <NodeViewWrapper as="span" className="inline" data-composer-badge="" contentEditable={false}>
      <CitationChip
        citation={citation}
        editing={{
          open: !!open,
          anchor: open?.anchor,
          discardOnCancel: !!open?.fresh,
          onOpen: (opened) => context.setOpen(opened ? { key } : undefined),
          onSave: save,
          onSaveAndSend: (comment) => {
            if (!save(comment)) return false;
            context.send();
            return true;
          },
          onCancel: () => {
            const pos = position();
            if (open?.fresh && props.editor.isEditable && pos !== undefined) {
              const { doc } = props.editor.state;
              const end = pos + props.node.nodeSize;
              const from =
                open.fresh.before && pos > 0 && doc.textBetween(pos - 1, pos) === " "
                  ? pos - 1
                  : pos;
              const to =
                end < doc.content.size && doc.textBetween(end, end + 1) === " " ? end + 1 : end;
              props.editor.commands.deleteRange({ from, to });
            }
            context.setOpen(undefined);
          },
          onRestoreFocus: () => {
            const pos = position();
            if (props.editor.isEditable)
              props.editor.commands.focus(
                pos === undefined ? undefined : pos + props.node.nodeSize,
              );
          },
        }}
      />
    </NodeViewWrapper>
  );
}
const AttachmentContext = createContext<{
  attachments: readonly Attachment[];
  disabled: boolean;
  retry?: (key: string) => void;
  available?: (attachment: Attachment) => boolean;
  thumbnails: ThumbnailCache;
}>({ attachments: emptyAttachments, disabled: false, thumbnails: new Map() });

function AttachmentElement(props: NodeViewProps) {
  const workspace = useOptionalWorkspace();
  const context = useContext(AttachmentContext);
  const metadata = {
    key: props.node.attrs.attachmentKey as string,
    name: props.node.attrs.name as string,
  };
  const key = metadata.key ?? "";
  const attachment = context.attachments.find((item) => item.key === key);
  const file = attachment?.file ?? attachment?.reference;
  const name = file?.name ?? metadata.name;
  const [preview, setPreview] = useState(false);
  const unavailable = attachment && context.available?.(attachment) === false;
  const state = unavailable ? "missing" : (attachment?.state ?? "missing");
  const [failedThumbnail, failThumbnail] = useImageFailure<string>();
  const heic = isHeicImage(file?.type, name);
  const localPreview = attachment?.preview;
  const ready =
    state === "ready" &&
    !!(attachment?.resourceId || (localPreview && (!heic || localPreview !== failedThumbnail)));
  const target: FileTarget = {
    type: "resource",
    href: attachment?.resourceId
      ? (workspace?.resourceUrl(attachment.resourceId) ??
        attachment.preview ??
        `/api/resources/${encodeURIComponent(attachment.resourceId)}`)
      : (attachment?.preview ?? ""),
    name,
    mediaType: file?.type || "application/octet-stream",
    resourceId: attachment?.resourceId,
  };
  const thumbnail = useImageThumbnail(
    ready && attachment?.resourceId && heic ? displayImageUrl(target.href) : attachment?.preview,
    context.thumbnails,
  );
  return (
    <NodeViewWrapper as="span" className="composer-attachment-node inline">
      <FileActions disabled={!ready} target={target} onPreview={() => setPreview(true)}>
        <Tooltip>
          <TooltipTrigger
            render={
              <span
                data-ui="composer-attachment-chip"
                className={`composer-attachment-chip ${inlineChipStyles}`}
                data-state={state}
              />
            }
          >
            <Button
              variant="ghost"
              className="composer-attachment-preview min-w-0 shrink gap-1 p-0 h-auto rounded-sm text-[length:inherit] font-normal disabled:opacity-100"
              aria-label={`Preview ${name}`}
              disabled={!ready}
              onClick={() => setPreview(true)}
            >
              {thumbnail && thumbnail !== failedThumbnail ? (
                <img
                  src={thumbnail}
                  alt=""
                  onError={heic ? () => failThumbnail(thumbnail) : undefined}
                />
              ) : (
                <FileIcon name={name} mediaType={file?.type} />
              )}
              <span className="composer-attachment-name overflow-hidden text-ellipsis">{name}</span>
              <small>
                {file && state !== "missing" ? attachmentSize(file.size) : "Reattach file"}
              </small>
            </Button>
            {state === "reserving" ? <span className="sr-only">Preparing upload</span> : null}
            {state === "uploading" ? (
              <progress value={attachment?.progress} max={1} aria-label={`Uploading ${name}`} />
            ) : null}
            {state === "failed" || (unavailable && !!attachment?.file) ? (
              <IconButton
                label={`Retry ${name}`}
                disabled={context.disabled}
                onClick={() => context.retry?.(key)}
              >
                <RotateCcw />
              </IconButton>
            ) : null}
            <IconButton
              label={`Remove ${name}`}
              disabled={context.disabled}
              onClick={() => {
                props.deleteNode();
                props.editor.commands.focus();
              }}
            >
              <X />
            </IconButton>
          </TooltipTrigger>
          <TooltipContent>{attachment?.error ?? name}</TooltipContent>
        </Tooltip>
      </FileActions>
      {preview ? <FileTargetPreview target={target} onClose={() => setPreview(false)} /> : null}
    </NodeViewWrapper>
  );
}

export function attachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function ReferenceElement(props: NodeViewProps) {
  const href = props.node.attrs.url as string;
  const target = parseReferenceHref(href);
  return (
    <NodeViewWrapper as="span">
      {target ? <ConversationBadge target={target} /> : href}
    </NodeViewWrapper>
  );
}

function WorkflowRunElement(props: NodeViewProps) {
  return (
    <NodeViewWrapper as="span">
      <WorkflowRunChip runId={props.node.attrs.runId as string} />
    </NodeViewWrapper>
  );
}

function SkillElement(props: NodeViewProps) {
  const context = useContext(AttachmentContext);
  const name = props.node.attrs.name as string;
  return (
    <NodeViewWrapper as="span" className="inline">
      <SkillBadge name={name}>
        <IconButton
          label={`Remove ${name}`}
          disabled={context.disabled}
          onClick={() => {
            props.deleteNode();
            props.editor.commands.focus();
          }}
        >
          <X />
        </IconButton>
      </SkillBadge>
    </NodeViewWrapper>
  );
}
// Code blocks read only this flag, so attachment updates do not rerender their pickers.
const EditorDisabledContext = createContext(false);

function CodeBlockElement(props: NodeViewProps) {
  const disabled = useContext(EditorDisabledContext);
  const indent = Number(props.node.attrs.indent);
  return (
    <NodeViewWrapper
      className="max-w-full rounded-block bg-muted"
      style={indent ? { marginLeft: indent * 24 } : undefined}
    >
      <div
        className="flex px-(--ui-inset-block) pt-(--ui-inset-block) whitespace-normal"
        contentEditable={false}
      >
        <CodeLanguagePicker
          language={(props.node.attrs.language as string | null) ?? null}
          disabled={disabled}
          onChange={(language) => props.updateAttributes({ language })}
          onClose={() => {
            const position = props.getPos();
            if (position === undefined) return;
            props.editor.commands.focus(position + props.node.nodeSize - 1);
          }}
        />
      </div>
      <pre className="max-w-full px-2 pt-1 pb-2">
        <NodeViewContent<"code"> as="code" />
      </pre>
    </NodeViewWrapper>
  );
}

export type ComposerEditorHandle = {
  capturePaste: () => ReturnType<typeof captureEditorPaste>;
  complete: (
    text: string,
    replaceLength: number,
    skill?: ComposerSkill,
    range?: CompletionRange,
  ) => void;
  submissionText: () => string;
  draftText: () => string;
  inlinePasteLength: (text: string) => number;
  hasMissingAttachments: () => boolean;
  markDictation: (label: string) => DictationMark | undefined;
};
export type ComposerEditorProps = {
  ref?: Ref<ComposerEditorHandle>;
  draft: { readonly text: string };
  documentKey?: string;
  replacement?: ComposerReplacement;
  onReplacementApplied?: () => void;
  loadingDraft?: boolean;
  autoFocus?: boolean;
  typeToFocus?: boolean;
  attachments?: readonly Attachment[];
  skills?: readonly ComposerSkill[];
  onRemoveAttachment?: (key: string) => void;
  onRetryAttachment?: (key: string) => void;
  onPasteAttachments?: (
    attachments: readonly Attachment[],
    restoreKeys?: boolean,
  ) => Attachment[] | undefined;
  attachmentAvailable?: (attachment: Attachment) => boolean;
  attachmentDisabled?: boolean;
  disabled: boolean;
  placeholder: string;
  onText: (text: string, plainText: string, skillIds: string[]) => void;
  onPlainText: (text: string, markdown: string) => void;
  onPrefix: (prefix: string) => void;
  onKeyDown: (event: globalThis.KeyboardEvent) => void;
  onPaste: (event: ClipboardEvent) => void;
  onSubmit?: () => void;
  expanded: boolean;
  activeDescendant?: string;
  formattingTarget?: HTMLElement | null;
};
const composerClipboardType = "application/x-lilac-composer";
// The system clipboard carries a token. Local files stay scoped to the workspace that cut them.
const composerClipboards = new WeakMap<
  object,
  { token: string; slice: Slice; attachments: readonly Attachment[] }
>();

function cutComposerAttachments(
  view: EditorView,
  event: ClipboardEvent,
  props: ComposerEditorProps,
  workspace: object | undefined,
) {
  const { state } = view;
  const data = event.clipboardData;
  if (!data || !workspace || props.disabled || !props.onPasteAttachments || state.selection.empty)
    return false;
  const slice = state.selection.content();
  const keys = editorAttachmentKeys(slice.content);
  const attachments = props.attachments?.filter((item) => keys.has(item.key));
  if (!attachments?.length) {
    composerClipboards.delete(workspace);
    return false;
  }
  const { dom, text } = view.serializeForClipboard(slice);
  const token = crypto.randomUUID();
  composerClipboards.set(workspace, { token, slice, attachments });
  data.clearData();
  data.setData("text/html", dom.innerHTML);
  data.setData("text/plain", text);
  data.setData(composerClipboardType, token);
  event.preventDefault();
  view.dispatch(
    closeHistory(state.tr).deleteSelection().scrollIntoView().setMeta("uiEvent", "cut"),
  );
  return true;
}

function pasteComposerAttachments(
  view: EditorView,
  event: ClipboardEvent,
  props: ComposerEditorProps,
  workspace: object | undefined,
) {
  const clip = workspace && composerClipboards.get(workspace);
  if (
    !clip ||
    !props.onPasteAttachments ||
    event.clipboardData?.getData(composerClipboardType) !== clip.token
  )
    return false;
  event.preventDefault();
  if (props.disabled || props.attachmentDisabled) return true;
  const added = props.onPasteAttachments(clip.attachments);
  if (!added) return true;
  const keys = new Map(clip.attachments.map((item, index) => [item.key, added[index]!.key]));
  view.dispatch(
    closeHistory(view.state.tr)
      .replaceSelection(remapAttachmentSlice(clip.slice, view.state.schema, keys))
      .scrollIntoView()
      .setMeta("uiEvent", "paste"),
  );
  return true;
}

// TipTap mounts React node views with flushSync. A document write during React's own
// commit would nest that flush. Cancel the write if a newer draft wins before it runs.
function afterEditorCommit(editor: Editor, write: () => void) {
  let canceled = false;
  queueMicrotask(() => {
    if (!canceled && !editor.isDestroyed) write();
  });
  return () => {
    canceled = true;
  };
}

// A hidden <Activity> runs effect cleanups, and TipTap then destroys its editor. The new key remounts
// the editor from the current draft when the composer is revealed, before stale effects can run.
const ComposerEditor = memo(function ComposerEditor(props: ComposerEditorProps) {
  const [generation, setGeneration] = useState(0);
  useLayoutEffect(() => () => setGeneration((value) => value + 1), []);
  return <ComposerEditorInstance key={generation} {...props} />;
});
const ComposerEditorInstance = memo(function ComposerEditorInstance(props: ComposerEditorProps) {
  // TipTap builds the editor once, and its callbacks read the latest props through a ref.
  "use no memo";
  const workspace = useOptionalWorkspace();
  const localClipboard = useRef({});
  const clipboardScope = workspace?.drafts ?? localClipboard.current;
  const [openCitation, setOpenCitation] = useState<OpenCitation>();
  const current = useRef(props);
  current.current = props;
  const lastText = useRef(props.draft.text);
  const documentKey = useRef(props.documentKey);
  const replacementId = useRef<symbol>(undefined);
  const seenAttachments = useRef(new Set<string>());
  const referencedAttachments = useRef(new Set<string>());
  const historyAttachments = useRef(new WeakMap<object, Attachment>());
  const [thumbnails] = useState<ThumbnailCache>(() => new Map());
  const pasting = useRef(false);
  const attachments = props.attachments ?? emptyAttachments;
  const skills = props.skills ?? emptySkills;
  const [initialDocument] = useState(() => readComposerDocument(props.draft.text).toJSON());
  const editor = useEditor({
    immediatelyRender: false,
    shouldRerenderOnTransaction: false,
    extensions: [
      ...composerExtensionsWith(
        composerCodeBlock.extend({
          addNodeView: () =>
            ReactNodeViewRenderer(CodeBlockElement, { contentDOMElementTag: "span" }),
        }),
      ),
      citationNode.extend({
        addNodeView: () =>
          ReactNodeViewRenderer(CitationElement, {
            attrs: { contenteditable: "false", "data-composer-badge": "" },
          }),
      }),
      Placeholder.configure({ placeholder: () => current.current.placeholder }),
      composerCaretRefresh,
      composerDictation,
      attachmentNode.extend({
        addNodeView: () =>
          ReactNodeViewRenderer(AttachmentElement, {
            attrs: { contenteditable: "false", "data-composer-badge": "" },
          }),
      }),
      referenceNode.extend({
        addNodeView: () =>
          ReactNodeViewRenderer(ReferenceElement, {
            attrs: { contenteditable: "false", "data-composer-badge": "" },
          }),
      }),
      workflowRunNode.extend({
        addNodeView: () =>
          ReactNodeViewRenderer(WorkflowRunElement, {
            attrs: { contenteditable: "false", "data-composer-badge": "" },
          }),
      }),
      skillNode.extend({
        addNodeView: () =>
          ReactNodeViewRenderer(SkillElement, {
            attrs: { contenteditable: "false", "data-composer-badge": "" },
          }),
      }),
    ],
    content: initialDocument,
    editable: !props.disabled,
    editorProps: {
      handleTextInput: (view, from, to, text) =>
        insertEditorReference(view, from, to, text, location.origin),
      attributes: {
        class: "composer-editor",
        "data-ui": "composer-input",
        "aria-label": "Message",
        role: "textbox",
        "aria-multiline": "true",
        "aria-autocomplete": "list",
        "aria-haspopup": "listbox",
      },
      // ProseMirror filters IME confirmation keys before calling handleKeyDown.
      handleKeyDown: (_view, event) => {
        current.current.onKeyDown(event);
        return event.defaultPrevented;
      },
      handleDOMEvents: {
        cut: (view, event) => cutComposerAttachments(view, event, current.current, clipboardScope),
        paste: (view, event) => {
          if (pasteComposerAttachments(view, event, current.current, clipboardScope)) {
            pasting.current = false;
            return true;
          }
          current.current.onPaste(event);
          pasting.current = !event.defaultPrevented;
          return event.defaultPrevented;
        },
      },
      // ProseMirror also runs this for drops, where a chip could land inside code.
      transformPasted: (slice, view) =>
        pasting.current ? chipWorkflowRunIds(slice, view.state.schema) : slice,
      handlePaste: (view, event) => {
        pasting.current = false;
        const clipboard = event.clipboardData;
        if (!clipboard) return false;
        const text = clipboard.getData("text/plain");
        const { from, to } = view.state.selection;
        if (text && insertCodeBlockText(view, text)) return true;
        if (insertLiteralWorkflowRunIds(view, text)) return true;
        if (insertEditorReference(view, from, to, text, location.origin)) return true;
        if (clipboard.getData("text/html")) return false;
        if (!text) return false;
        view.dispatch(
          view.state.tr
            .replaceSelection(plainTextPasteSlice(text, view.state.schema))
            .scrollIntoView(),
        );
        return true;
      },
      transformPastedHTML: (html) => {
        const root = new DOMParser().parseFromString(html, "text/html");
        for (const link of root.querySelectorAll("a")) {
          const url = link.getAttribute("href");
          const label = link.textContent ?? "";
          link.replaceWith(
            root.createTextNode(!url || label === url ? label : `[${label}](${url})`),
          );
        }
        return root.body.innerHTML;
      },
      clipboardTextSerializer: (slice) => {
        const schema = readComposerDocument("").type.schema;
        const content = slice.content;
        const doc = schema.topNodeType.create(
          null,
          content.firstChild?.isInline ? schema.nodes.paragraph!.create(null, content) : content,
        );
        return writeComposerDocument(doc);
      },
    },
    onUpdate: ({ editor, transaction }) => {
      const p = current.current;
      if (p.loadingDraft) return;
      const references = editorAttachmentKeys(editor.state.doc);
      if (isHistoryTransaction(transaction) && p.onPasteAttachments) {
        const restored = new Map<string, Attachment>();
        editor.state.doc.descendants((node) => {
          if (node.type.name !== "composer_attachment") return;
          const attachment = historyAttachments.current.get(node);
          if (!attachment || p.attachments?.some((item) => item.key === attachment.key)) return;
          restored.set(attachment.key, attachment);
        });
        if (restored.size) p.onPasteAttachments([...restored.values()], true);
      }
      const removed = p.attachments?.filter(
        (item) => referencedAttachments.current.has(item.key) && !references.has(item.key),
      );
      if (removed?.length) {
        transaction.before.descendants((node) => {
          if (node.type.name !== "composer_attachment") return;
          const attachment = removed.find((item) => item.key === node.attrs.attachmentKey);
          // History keeps the original atom, so its file can be collected with its last undo step.
          if (attachment) historyAttachments.current.set(node, attachment);
        });
        for (const attachment of removed) p.onRemoveAttachment?.(attachment.key);
      }
      referencedAttachments.current = references;
      const text = writeComposerDocument(editor.state.doc);
      const plain = composerText(editor.state.doc);
      const previousText = lastText.current;
      lastText.current = text;
      const skillIds = editorSkillIds(editor.state.doc);
      // Safari confirms IME text by deleting and reinserting it before React renders.
      // The rendered draft can still contain the value before the deletion.
      if (
        text !== previousText ||
        skillIds.join("\n") !== (p.skills ?? []).map((skill) => skill.id).join("\n")
      )
        p.onText(text, plain, skillIds);
      p.onPlainText(plain, text);
      p.onPrefix(composerCompletionPrefix(editor));
    },
    onSelectionUpdate: ({ editor, transaction }) => {
      // Autofocus can move the old draft's caret before the new document is installed.
      if (current.current.documentKey !== documentKey.current) return;
      if (transaction.getMeta(caretRefreshKey)) return;
      current.current.onPrefix(composerCompletionPrefix(editor));
    },
  });
  useEffect(() => {
    if (!editor || !props.documentKey || props.disabled || props.loadingDraft) return;
    return registerCitationComposer(props.documentKey, (citation, anchor) => {
      if (!editor.isEditable) return false;
      const inserted = insertEditorCitation(editor, citation);
      if (!inserted) return false;
      setOpenCitation({
        key: inserted.key,
        anchor,
        fresh: { before: inserted.before },
      });
      return true;
    });
  }, [editor, props.documentKey, props.disabled, props.loadingDraft]);
  useEffect(() => setOpenCitation(undefined), [props.documentKey]);
  function syncAttachments(editor: Editor) {
    const keys = new Set(attachments.map((attachment) => attachment.key));
    const transaction = editor.state.tr;
    editor.state.doc.descendants((node, pos) => {
      const key = node.attrs.attachmentKey;
      if (
        node.type.name === "composer_attachment" &&
        seenAttachments.current.has(key) &&
        !keys.has(key)
      ) {
        transaction.delete(
          transaction.mapping.map(pos),
          transaction.mapping.map(pos + node.nodeSize),
        );
      }
    });
    if (transaction.docChanged) editor.view.dispatch(transaction);
    const rejected = insertNewEditorAttachments(editor, attachments, seenAttachments.current);
    for (const attachment of rejected) {
      current.current.onRemoveAttachment?.(attachment.key);
      const name = (attachment.file ?? attachment.reference).name;
      toast.add({
        title: `Couldn't add ${name} because the message is too long.`,
        type: "error",
      });
    }
    seenAttachments.current = keys;
    referencedAttachments.current = editorAttachmentKeys(editor.state.doc);
  }
  const applied = useRef<{
    editor: Editor;
    skills: readonly ComposerSkill[];
    attachments: readonly Attachment[];
  }>(undefined);
  function installRewind(editor: Editor, replacement: ComposerReplacement, switched: boolean) {
    if (switched) replaceEditorDocument(editor, props.draft.text);
    replacementId.current = replacement.id;
    documentKey.current = replacement.documentKey;
    lastText.current = replacement.text;
    applyEditorRewind(editor, replacement, skills);
    props.onPlainText(composerText(editor.state.doc), replacement.text);
    props.onReplacementApplied?.();
  }
  function switchDocument(editor: Editor) {
    documentKey.current = props.documentKey;
    seenAttachments.current.clear();
    referencedAttachments.current.clear();
    historyAttachments.current = new WeakMap();
    thumbnails.clear();
    replaceEditorDocument(editor, props.draft.text);
  }
  useLayoutEffect(() => {
    if (!editor || props.loadingDraft) return;
    const switched = documentKey.current !== props.documentKey;
    const replacement = props.replacement;
    if (replacement && replacementId.current !== replacement.id) {
      return afterEditorCommit(editor, () => installRewind(editor, replacement, switched));
    }
    const previous = applied.current;
    const reset = switched || previous?.editor !== editor;
    const changed = props.draft.text !== lastText.current;
    const refreshSkills = reset || changed || previous.skills !== skills;
    const refreshFiles = reset || previous.attachments !== attachments;
    if (!refreshSkills && !refreshFiles) {
      props.onPlainText(composerText(editor.state.doc), props.draft.text);
      return;
    }
    return afterEditorCommit(editor, () => {
      if (switched) switchDocument(editor);
      else if (changed) {
        updateEditorDocument(editor, props.draft.text);
      }
      // Paste can finish its transaction between the file update and this microtask.
      // Only a document replacement can supersede the text reported by onUpdate.
      if (switched || changed) lastText.current = props.draft.text;
      applied.current = { editor, skills, attachments };
      if (refreshSkills) markEditorSkills(editor, skills);
      props.onPlainText(composerText(editor.state.doc), lastText.current);
      if (refreshFiles) syncAttachments(editor);
    });
  }, [
    editor,
    props.documentKey,
    props.replacement,
    props.onReplacementApplied,
    props.loadingDraft,
    props.draft,
    props.onPlainText,
    skills,
    attachments,
  ]);
  useEffect(() => {
    if (!editor) return;
    editor.setEditable(!props.disabled, false);
    const element = editor.view.dom;
    for (const [name, value] of Object.entries({
      "aria-controls": props.expanded ? "composer-completions" : undefined,
      "aria-activedescendant": props.activeDescendant,
    })) {
      if (value) element.setAttribute(name, value);
      else element.removeAttribute(name);
    }
    editor.view.dispatch(editor.state.tr);
  }, [editor, props.disabled, props.expanded, props.activeDescendant, props.placeholder]);
  useImperativeHandle(
    props.ref,
    () => ({
      capturePaste: () => (editor ? captureEditorPaste(editor) : { cancel() {}, insert() {} }),
      submissionText: () =>
        editor ? writeComposerDocument(editor.state.doc, false) : props.draft.text,
      draftText: () => (editor ? writeComposerDocument(editor.state.doc) : props.draft.text),
      inlinePasteLength: (text) =>
        editor ? inlinePasteLength(editor, text) : props.draft.text.length + text.length,
      hasMissingAttachments: () =>
        !!editor &&
        [...editorAttachmentKeys(editor.state.doc)].some(
          (key) =>
            !attachments.some(
              (attachment) =>
                attachment.key === key &&
                current.current.attachmentAvailable?.(attachment) !== false,
            ),
        ),
      markDictation: (label) =>
        editor && !editor.isDestroyed ? markEditorDictation(editor, label) : undefined,
      complete(text, length, skill, range) {
        if (!editor) return;
        completeEditor(editor, text, length, skill, range);
        editor.commands.focus();
      },
    }),
    [editor, attachments, props.draft.text],
  );
  useEffect(() => {
    if (!editor || !props.typeToFocus || props.disabled || props.loadingDraft) return;
    const focus = (event: KeyboardEvent) => {
      if (!shouldFocusComposer(event)) return;
      // Focus synchronously so the browser delivers this key's native text input to the editor.
      editor.view.focus();
    };
    window.addEventListener("keydown", focus);
    return () => window.removeEventListener("keydown", focus);
  }, [editor, props.typeToFocus, props.disabled, props.loadingDraft]);
  const focusedDocument = useRef<string>(undefined);
  useEffect(() => {
    if (
      !editor ||
      !props.documentKey ||
      props.loadingDraft ||
      props.disabled ||
      focusedDocument.current === props.documentKey
    )
      return;
    return afterEditorCommit(editor, () => {
      focusedDocument.current = props.documentKey;
      if (
        !props.autoFocus ||
        window.matchMedia("(pointer: coarse)").matches ||
        shortcutOverlayOpen()
      )
        return;
      const focused = document.activeElement;
      if (
        focused instanceof Element &&
        focused.closest('input, textarea, [contenteditable="true"]')
      )
        return;
      // TipTap's focus command schedules a frame that can steal focus from a newly selected input.
      const { state, view } = editor;
      const end = Selection.atEnd(state.doc);
      if (!state.selection.eq(end)) view.dispatch(state.tr.setSelection(end));
      view.focus();
      editor.commands.scrollIntoView();
    });
  }, [editor, props.documentKey, props.loadingDraft, props.disabled, props.autoFocus]);
  return (
    <AttachmentContext
      value={{
        attachments,
        disabled: props.disabled,
        retry: props.onRetryAttachment,
        available: props.attachmentAvailable,
        thumbnails,
      }}
    >
      <CitationEditorContext
        value={{
          open: openCitation,
          setOpen: setOpenCitation,
          send: () => current.current.onSubmit?.(),
        }}
      >
        {props.formattingTarget
          ? createPortal(
              <ComposerFormatting editor={editor} disabled={props.disabled} />,
              props.formattingTarget,
            )
          : null}
        <EditorDisabledContext value={props.disabled}>
          {editor ? <EditorContent editor={editor} /> : <div className="composer-editor" />}
        </EditorDisabledContext>
      </CitationEditorContext>
    </AttachmentContext>
  );
});
export default ComposerEditor;
const ComposerFormatting = memo(function ComposerFormatting({
  editor,
  disabled,
}: {
  editor: Editor | null;
  disabled: boolean;
}) {
  function mark(key: string) {
    editor?.chain().focus().toggleMark(key).run();
  }
  function block(type: string) {
    if (!editor) return;
    if (type === "heading") editor.chain().focus().toggleHeading({ level: 2 }).run();
    else editor.chain().focus().toggleBlockquote().run();
  }
  function list(style: string) {
    if (style === "disc") editor?.chain().focus().toggleBulletList().run();
    else editor?.chain().focus().toggleOrderedList().run();
  }
  return (
    <div
      className="composer-formatting flex min-w-0 shrink items-center gap-0.5 overflow-x-auto [scrollbar-width:none]"
      role="toolbar"
      aria-label="Text formatting"
      onMouseDown={(event) => event.preventDefault()}
    >
      <IconButton
        tooltip={
          <>
            Bold <Kbd>{formatBinding({ code: "KeyB", mod: true, alt: false, shift: false })}</Kbd>
          </>
        }
        aria-keyshortcuts={ariaBinding({ code: "KeyB", mod: true, alt: false, shift: false })}
        label="Bold"
        disabled={disabled}
        onClick={() => mark("bold")}
      >
        <Bold />
      </IconButton>
      <IconButton
        tooltip={
          <>
            Italic <Kbd>{formatBinding({ code: "KeyI", mod: true, alt: false, shift: false })}</Kbd>
          </>
        }
        aria-keyshortcuts={ariaBinding({ code: "KeyI", mod: true, alt: false, shift: false })}
        label="Italic"
        disabled={disabled}
        onClick={() => mark("italic")}
      >
        <Italic />
      </IconButton>
      <IconButton label="Strikethrough" disabled={disabled} onClick={() => mark("strike")}>
        <Strikethrough />
      </IconButton>
      <IconButton label="Inline code" disabled={disabled} onClick={() => mark("code")}>
        <Code />
      </IconButton>
      <IconButton label="Heading" disabled={disabled} onClick={() => block("heading")}>
        <Heading2 />
      </IconButton>
      <IconButton label="Quote" disabled={disabled} onClick={() => block("blockquote")}>
        <Quote />
      </IconButton>
      <IconButton label="Bulleted list" disabled={disabled} onClick={() => list("disc")}>
        <List />
      </IconButton>
      <IconButton label="Numbered list" disabled={disabled} onClick={() => list("decimal")}>
        <ListOrdered />
      </IconButton>
      <IconButton
        label="Code block"
        disabled={disabled}
        onClick={() => {
          editor?.chain().focus().toggleCodeBlock().run();
        }}
      >
        <SquareCode />
      </IconButton>
    </div>
  );
});
