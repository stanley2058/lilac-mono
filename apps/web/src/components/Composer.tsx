import type { ComposerReplacement } from "./composer-tiptap";
import { ModelSelector } from "./ModelSelector";
import type { ModelReasoning } from "@stanley2058/lilac-client-protocol";
import { toast } from "./ui/toast";
import { isConnectionFailure } from "../connection-lifecycle";
import { Kbd } from "./ui/kbd";
import { useEventCallback } from "../use-event-callback";
import { Result } from "better-result";
import { useOptionalWorkspace } from "../workspace-context";
import "./composer-rich.css";
import {
  memo,
  lazy,
  Suspense,
  useMemo,
  useEffect,
  useLayoutEffect,
  useContext,
  useCallback,
  useRef,
  useState,
  useSyncExternalStore,
  type DragEvent,
  type ReactNode,
} from "react";
import {
  ALargeSmall,
  ArrowRight,
  ArrowUp,
  CircleAlert,
  Forward,
  ListPlus,
  Paperclip,
  Plus,
  Square,
  Upload,
} from "lucide-react";
import { createStore } from "zustand/vanilla";
import { useStore } from "zustand";
import { createPortal } from "react-dom";
import { hasFileDrag, installWindowFileDrop } from "../window-file-drop";
import "./composer-drop.css";
import { completeCatalog, type Completion } from "@stanley2058/lilac-client";
import type { CommandArgument } from "@stanley2058/lilac-client-protocol";
import {
  commandArgumentStep,
  tokenRemainder,
  validateCommandArguments,
  type ArgumentError,
  type ArgumentStep,
  type ArgumentSuggestion,
} from "../command-arguments";
import type { ChatCommon, ComposerSubmission, Attachment } from "../types";
import { readMessageClipboard, type MessageClipboard } from "../message-clipboard";
import {
  MESSAGE_TEXT_LIMIT,
  attachesPastedText,
  isPasteAsTextShortcut,
  namePastedImage,
  pastedTextFile,
} from "../pasted-file";
import { isMacKeyboard } from "../keybindings";
import { IconButton, VirtualList, attempt } from "./ui";
import type { ComposerEditorHandle } from "./composer-editor";
import { ComposerDictation, RecordingSignal } from "./ComposerDictation";
import { cleanupTranscript, createDictation } from "../voice-dictation";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Popover, PopoverTrigger, PopoverContent } from "./ui/popover";

// The compiler cannot memoize a component that contains `import()`.
const loadComposerEditor = () => import("./composer-editor");
const ComposerEditor = lazy(loadComposerEditor);
// The formatting buttons stay open across conversations until the viewer closes them.
const formattingStore = createStore(() => ({ open: false }));
const toggleFormatting = () => formattingStore.setState(({ open }) => ({ open: !open }));

// ModelSelector narrows its popover at the same width; keep the two queries in step.
const NARROW_COMPOSER_QUERY = "(max-width: 600px)";
function subscribeToComposerWidth(onChange: () => void) {
  const media = window.matchMedia(NARROW_COMPOSER_QUERY);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}
const isNarrowComposer = () => window.matchMedia(NARROW_COMPOSER_QUERY).matches;

import { MessageIdentityContext } from "./message-identity";
import { inputDeliveryOptions } from "../input-mode";

export type ComposerProps = Partial<Pick<ChatCommon, "client" | "scope" | "catalog">> & {
  text: string;
  documentKey?: string;
  replacement?: ComposerReplacement;
  onReplacementApplied?: () => void;
  loadingDraft?: boolean;
  autoFocus?: boolean;
  typeToFocus?: boolean;
  skillIds: string[];
  onSkills: (ids: string[]) => void;
  commandId?: string;
  onCommand: (id: string | undefined) => void;
  onText: (text: string) => void;
  attachments: readonly Attachment[];
  onAttach: (files: File[], requireAll?: boolean) => Attachment[] | void;
  onPasteAttachments?: (
    attachments: readonly Attachment[],
    restoreKeys?: boolean,
  ) => Attachment[] | undefined;
  attachmentAvailable?: (attachment: Attachment) => boolean;
  attachmentDisabled?: boolean;
  onRemoveAttachment: (key: string) => void;
  onRetryAttachment: (key: string) => void;
  active: boolean;
  canCancel: boolean;
  disabled: boolean;
  windowDrop?: boolean;
  submitting?: boolean;
  offline?: boolean;
  modelId?: string;
  reasoning?: ModelReasoning;
  onModelChange: (modelId: string, reasoning?: ModelReasoning) => void;
  onSubmit: (value: ComposerSubmission) => void;
  onCancel: () => void;
  /** Shown above the editor inside the composer, such as the question being answered. */
  header?: ReactNode;
  placeholder?: string;
  /** Answering a question: send moves to the next prompt or submits every answer. */
  answer?: { label: string; last: boolean; ready: boolean; onAdvance: () => void };
};

export const Composer = memo(function Composer(props: ComposerProps) {
  const formatting = useStore(formattingStore, (state) => state.open);
  const [formattingSlot, setFormattingSlot] = useState<HTMLElement | null>(null);
  const narrow = useSyncExternalStore(subscribeToComposerWidth, isNarrowComposer);
  const workspace = useOptionalWorkspace();
  const client = props.client ?? workspace?.client;
  const scope = props.scope ?? workspace?.scope;
  const { agent } = useContext(MessageIdentityContext);
  const { text, onText, attachments, active, disabled, catalog } = props;
  const placeholder =
    props.placeholder ??
    (active
      ? `Steer ${agent.displayName}, or queue a follow-up…`
      : `Message ${agent.displayName}…`);
  const input = useRef<ComposerEditorHandle>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const pasteAsText = useRef(false);
  const insertingCompletion = useRef<"hide" | "keep">(undefined);
  const commandId = props.commandId;
  const setCommandId = props.onCommand;
  const skillIds = props.skillIds;
  const setSkills = props.onSkills;
  const skills = useMemo(
    () => catalog?.skills.filter((skill) => skillIds.includes(skill.id)) ?? [],
    [skillIds, catalog],
  );
  const [editorValue, setEditorValue] = useState<{
    text: string;
    plainText: string;
    documentKey?: string;
    replacement?: ComposerReplacement;
    onReplacementApplied?: () => void;
  }>();
  const plainText = editorValue?.plainText ?? "";
  // Text the editor emits reaches `text` a tick later for query-backed drafts. Waiting for it would
  // disable Send on every keystroke, so validation reads the editor's text instead. External text
  // changes reach the editor in a layout effect, before paint.
  const editorReady = !!editorValue && editorValue.documentKey === props.documentKey;
  const currentText = editorReady ? editorValue.text : text;
  const updatePlainText = useCallback(
    (plainText: string, text: string) =>
      setEditorValue((current) =>
        current?.text === text &&
        current.plainText === plainText &&
        current.documentKey === props.documentKey
          ? current
          : { text, plainText, documentKey: props.documentKey },
      ),
    [props.documentKey],
  );
  const [prefix, setPrefix] = useState("");
  const [selected, setSelected] = useState(0);
  const [navigated, setNavigated] = useState(false);
  const [menuHidden, setMenuHidden] = useState(false);
  const [argumentError, setArgumentError] = useState<ArgumentError>();
  const [dragging, setDragging] = useState(false);
  const [documentKey, setDocumentKey] = useState(props.documentKey);
  if (documentKey !== props.documentKey) {
    setDocumentKey(props.documentKey);
    setPrefix("");
    setSelected(0);
    setNavigated(false);
    setMenuHidden(false);
    setArgumentError(undefined);
    setDragging(false);
  }
  const dropProps = useRef(props);
  const dictationClient = useRef(client);
  useLayoutEffect(() => {
    dropProps.current = props;
    dictationClient.current = client;
  });
  const [dictation] = useState(() =>
    createDictation(() => ({
      mark: (label) => input.current?.markDictation(label),
      cleanup: (text, signal) => cleanupTranscript(dictationClient.current, text, signal),
      // Hosts that return nothing add attachments themselves; an empty list means the draft is full.
      attach: (file) => dropProps.current.onAttach([file])?.length !== 0,
      canAttach: () => !dropProps.current.attachmentDisabled && !dropProps.current.disabled,
      notify: (message) => toast.add({ title: message, type: "info" }),
    })),
  );
  const dictating = useStore(dictation.store, (state) => state.phase !== "idle");
  const [dictated, setDictated] = useState(false);
  if (dictating && !dictated) setDictated(true);
  // A transcript belongs to the draft it was recorded for; leaving that draft discards it.
  useEffect(() => () => dictation.dispose(), [dictation, props.documentKey]);
  useEffect(() => {
    if (!props.windowDrop) return;
    return installWindowFileDrop(window, {
      canAttach: () => !dropProps.current.disabled && !dropProps.current.attachmentDisabled,
      show: setDragging,
      attach: (files) => dropProps.current.onAttach(files),
    });
  }, [props.windowDrop]);
  const match = /(?:^|\s)([$/])([^$/\n]*)$/.exec(prefix);
  const trigger = match?.[1] === "$" ? "$" : "/";
  const query = match?.[2] ?? "";
  const matching =
    catalog?.commands.filter(
      (entry) => plainText.trim() === `/${entry.name}` || plainText.startsWith(`/${entry.name} `),
    ) ?? [];
  const unambiguous = matching.length === 1 ? matching[0] : undefined;
  const command = commandId ? matching.find((entry) => entry.id === commandId) : unambiguous;
  const custom = command?.kind === "custom" ? command : undefined;
  const queueOnly = !!custom || command?.id === "compact";
  const commandArguments = custom?.arguments?.length ? custom.arguments : undefined;
  const argumentText =
    commandArguments &&
    custom &&
    prefix.startsWith(`/${custom.name} `) &&
    plainText.startsWith(prefix)
      ? prefix.slice(custom.name.length + 2)
      : undefined;
  const argumentStep = useMemo(
    () =>
      commandArguments && argumentText !== undefined
        ? commandArgumentStep(commandArguments, argumentText)
        : undefined,
    [commandArguments, argumentText],
  );
  const guideOpen = !menuHidden && !!commandArguments && (!!argumentStep || !!argumentError);
  const matched = !!match;
  const typingArguments = argumentText !== undefined;
  const completions = useMemo(() => {
    if (!matched || menuHidden || typingArguments) return [];
    if (catalog) return completeCatalog(catalog, trigger, query, 100);
    return client && scope ? client.catalogs.complete(scope, trigger, query, 100) : [];
  }, [client, scope, trigger, query, matched, menuHidden, catalog, typingArguments]);
  const suggestions = guideOpen ? (argumentStep?.suggestions ?? []) : [];
  const menuSize = guideOpen ? suggestions.length : completions.length;
  // An optional argument can be skipped, so Enter sends until the user types or navigates.
  const autoHighlight =
    !argumentStep ||
    argumentStep.token !== "" ||
    (argumentStep.active !== undefined && !!commandArguments?.[argumentStep.active]?.required);
  const highlighted =
    menuSize && (navigated || autoHighlight) ? Math.min(selected, menuSize - 1) : -1;

  function choose(item: Completion) {
    const continues = item.kind === "custom" && !!catalogCommand(item.id)?.arguments?.length;
    insertingCompletion.current = continues ? "keep" : "hide";
    input.current?.complete(
      item.insertText,
      (match?.[2]?.length ?? 0) + 1,
      item.kind === "skill" ? { id: item.id, name: item.name } : undefined,
    );
    if (item.kind === "skill") setSkills([...new Set([...skillIds, item.id])].slice(0, 32));
    if (item.kind !== "skill") setCommandId(item.id);
  }

  function catalogCommand(id: string) {
    return catalog?.commands.find((entry) => entry.id === id);
  }

  function chooseArgument(item: ArgumentSuggestion) {
    insertingCompletion.current = "keep";
    // Replace the whole token, including any part after the cursor.
    const after = tokenRemainder(argumentText ?? "", plainText.slice(prefix.length));
    input.current?.complete(item.insertText, argumentStep?.token.length ?? 0, undefined, {
      space: !item.continues,
      after,
    });
  }

  function chooseAt(index: number) {
    const suggestion = guideOpen ? suggestions[index] : undefined;
    if (suggestion) return chooseArgument(suggestion);
    const completion = guideOpen ? undefined : completions[index];
    if (completion) choose(completion);
  }

  function moveHighlight(down: boolean) {
    // Without a highlight, Down starts at the first item and Up at the last.
    const start = down ? menuSize - 1 : 0;
    const from = highlighted >= 0 ? highlighted : start;
    setNavigated(true);
    setSelected((from + (down ? 1 : menuSize - 1)) % menuSize);
  }

  const answer = props.answer;
  const hasDraft = currentText.length > 0 || attachments.length > 0;
  const empty = !currentText.trim() && attachments.length === 0;
  function submit(followup = false) {
    if (disabled || props.offline || !editorReady || props.submitting) return;
    if (dictating) {
      toast.add({ title: "Finish voice input before sending.", type: "error" });
      return;
    }
    if (answer ? empty && !answer.ready : empty) return;
    if (input.current?.hasMissingAttachments()) {
      toast.add({ title: "Reattach or remove the missing files before sending.", type: "error" });
      return;
    }
    if (attachments.length > 32) {
      toast.add({ title: "A message can contain at most 32 attachments.", type: "error" });
      return;
    }
    if (currentText.length > MESSAGE_TEXT_LIMIT) {
      toast.add({
        title: `Messages can contain up to ${MESSAGE_TEXT_LIMIT.toLocaleString("en-US")} characters.`,
        type: "error",
      });
      return;
    }
    if (answer) {
      answer.onAdvance();
      return;
    }
    if (!commandId && matching.length > 1) {
      toast.add({ title: "Choose the command from the menu to resolve its name.", type: "error" });
      return;
    }
    if (commandId && !command) {
      setCommandId(undefined);
      toast.add({ title: "The selected command changed. Choose it again.", type: "error" });
      return;
    }
    const invalidArgument =
      custom && commandArguments
        ? validateCommandArguments(commandArguments, plainText.slice(custom.name.length + 2))
        : undefined;
    if (invalidArgument) {
      setArgumentError(invalidArgument);
      setMenuHidden(false);
      return;
    }
    if (command?.kind === "builtin" && command.id === "cancel") {
      props.onCancel();
      onText("");
      setCommandId(undefined);
      return;
    }
    if (command?.kind === "builtin" && command.id === "model") {
      document.getElementById("composer-model")?.focus();
      onText("");
      setCommandId(undefined);
      return;
    }
    let submittedCommand: { id: string; arguments: string } | undefined;
    if (custom)
      submittedCommand = { id: custom.id, arguments: plainText.slice(custom.name.length + 2) };
    if (command?.id === "compact")
      submittedCommand = { id: "compact", arguments: plainText.slice("/compact".length).trim() };
    const requested = followup ? "followup" : "steer";
    const delivery = inputDeliveryOptions(active, requested, props.modelId, queueOnly);
    props.onSubmit({
      text: input.current?.submissionText() ?? text,
      ...(attachments.length ? { attachmentText: input.current?.draftText() ?? text } : {}),
      skillIds,
      mode: delivery.mode === "prompt" ? requested : delivery.mode,
      modelId: delivery.modelId,
      reasoning: delivery.mode === "steer" ? undefined : props.reasoning,
      command: submittedCommand,
      attachments: [...attachments],
    });
    setSkills([]);
    setCommandId(undefined);
    setMenuHidden(true);
  }

  function keydown(event: KeyboardEvent) {
    pasteAsText.current = isPasteAsTextShortcut(event, isMacKeyboard());
    if (event.isComposing) return;
    if ((menuSize || guideOpen) && event.key === "Escape") {
      event.preventDefault();
      setMenuHidden(true);
      return;
    }
    if (menuSize && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      moveHighlight(event.key === "ArrowDown");
      return;
    }
    if (menuSize && event.key === "Tab" && !event.shiftKey) {
      event.preventDefault();
      chooseAt(Math.max(0, highlighted));
      return;
    }
    const typedSuggestion =
      guideOpen &&
      !suggestions[highlighted]?.continues &&
      suggestions[highlighted]?.insertText === argumentStep?.token;
    if (event.key === "Enter" && highlighted >= 0 && !typedSuggestion) {
      event.preventDefault();
      chooseAt(highlighted);
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      if (window.matchMedia("(pointer: coarse)").matches) return;
      event.preventDefault();
      submit(isQueueModifier(event));
    }
  }
  const pastes = useRef(new Set<{ controller: AbortController; cancel: () => void }>());
  useEffect(
    () => () => {
      for (const paste of pastes.current) {
        paste.controller.abort();
        paste.cancel();
      }
      pastes.current.clear();
    },
    [props.documentKey],
  );

  async function pasteMessage(message: MessageClipboard) {
    const editor = input.current;
    const resourceUrl = workspace?.resourceUrl;
    if (!editor || !resourceUrl) return;
    const documentKey = props.documentKey;
    const target = editor.capturePaste();
    const controller = new AbortController();
    const paste = { controller, cancel: target.cancel };
    pastes.current.add(paste);
    await attempt(
      async () => {
        const downloads = await Promise.all(
          message.resources.map(async (resource) => {
            const response = await fetch(resourceUrl(resource.resourceId), {
              signal: controller.signal,
            });
            if (!response.ok) return Result.err(`Could not copy attachment ${resource.name}`);
            return Result.ok(
              new File([await response.blob()], resource.name, { type: resource.mediaType }),
            );
          }),
        );
        const files = Result.all(downloads).match({
          ok: (files) => files,
          err: (message) => {
            if (!controller.signal.aborted && dropProps.current.documentKey === documentKey)
              toast.add({ title: message, type: "error" });
            return undefined;
          },
        });
        if (!files) return;
        const { restoreMessageAttachments } = await loadComposerEditor();
        if (
          controller.signal.aborted ||
          dropProps.current.documentKey !== documentKey ||
          dropProps.current.disabled ||
          dropProps.current.attachmentDisabled
        )
          return;
        if (dropProps.current.attachments.length + files.length > 32) {
          toast.add({ title: "A message can contain at most 32 attachments.", type: "error" });
          return;
        }
        const added = dropProps.current.onAttach(files, true);
        if (!added || added.length !== files.length) {
          toast.add({ title: "A message can contain at most 32 attachments.", type: "error" });
          return;
        }
        target.insert(
          restoreMessageAttachments(
            message.text,
            new Map(
              message.resources.map((resource, index) => [resource.resourceId, added[index]!]),
            ),
          ),
        );
      },
      (message) => {
        if (controller.signal.aborted || dropProps.current.documentKey !== documentKey) return;
        if (isConnectionFailure(message)) return void client?.checkConnection();
        toast.add({ title: message, type: "error" });
      },
    );
    controller.abort();
    target.cancel();
    pastes.current.delete(paste);
  }

  function paste(event: ClipboardEvent) {
    const asText = pasteAsText.current;
    pasteAsText.current = false;
    if (disabled || !event.clipboardData) return;
    const message = readMessageClipboard(event.clipboardData.getData("text/html"));
    if (message && workspace) {
      event.preventDefault();
      if (!props.attachmentDisabled) void pasteMessage(message);
      return;
    }
    const files = [...event.clipboardData.files];
    if (files.length) {
      event.preventDefault();
      if (!props.attachmentDisabled) props.onAttach(files.map(namePastedImage));
      return;
    }
    if (asText || props.attachmentDisabled) return;
    attachPastedText(event, event.clipboardData.getData("text/plain"));
  }
  function attachPastedText(event: ClipboardEvent, text: string) {
    const inlineLength = () =>
      input.current?.inlinePasteLength(text) ?? currentText.length + text.length;
    if (!attachesPastedText(text, currentText.length, inlineLength)) return;
    const names = attachments.map((attachment) => (attachment.file ?? attachment.reference).name);
    // When the draft cannot take another attachment, the browser pastes the text inline.
    if (props.onAttach([pastedTextFile(text, names)], true)?.length) event.preventDefault();
  }
  function drop(event: DragEvent) {
    if (!hasFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    setDragging(false);
    if (disabled || props.attachmentDisabled) return;
    props.onAttach([...event.dataTransfer.files]);
  }

  const changeText = useEventCallback((value: string, visibleText: string, badges: string[]) => {
    setEditorValue({
      text: value,
      plainText: visibleText,
      documentKey: props.documentKey,
    });
    setArgumentError(undefined);
    setSelected(0);
    setNavigated(false);
    if (insertingCompletion.current) {
      setMenuHidden(insertingCompletion.current === "hide");
      insertingCompletion.current = undefined;
      onText(value);
      return;
    }
    const chosen = catalog?.commands.find((entry) => entry.id === commandId);
    if (
      chosen &&
      visibleText.trim() !== `/${chosen.name}` &&
      !visibleText.startsWith(`/${chosen.name} `)
    )
      setCommandId(undefined);
    const badgeSkills = badges.slice(0, 32);
    if (badgeSkills.join("\n") !== skillIds.join("\n")) setSkills(badgeSkills);
    onText(value);
    setMenuHidden(false);
  });
  const editorKeyDown = useEventCallback(keydown);
  const editorPaste = useEventCallback(paste);

  return (
    <div
      className={`composer-wrap relative ${dragging ? "is-dragging" : ""}`}
      // A paste-as-text shortcut that produced no paste must not affect a later paste.
      onKeyUp={() => {
        pasteAsText.current = false;
      }}
      onDragOver={
        props.windowDrop
          ? undefined
          : (event) => {
              if (!hasFileDrag(event.dataTransfer)) return;
              event.preventDefault();
              setDragging(!disabled);
            }
      }
      onDragLeave={props.windowDrop ? undefined : () => setDragging(false)}
      onDrop={props.windowDrop ? undefined : drop}
    >
      {props.windowDrop && dragging && !disabled
        ? createPortal(
            <div
              className="composer-window-drop fixed inset-3 z-100 flex items-center justify-center flex-col gap-4 rounded-lg [background:color-mix(in_srgb,_var(--ui-background)_88%,_transparent)] text-foreground text-xl font-medium pointer-events-none [box-shadow:inset_0_0_0_calc(var(--ui-space-unit)*1)_color-mix(in_srgb,_var(--ui-primary)_65%,_transparent)]"
              role="status"
            >
              <Upload aria-hidden="true" />
              <span>Add photos &amp; files</span>
            </div>,
            document.body,
          )
        : null}
      <Popover
        open={completions.length > 0 || guideOpen}
        onOpenChange={(open) => {
          if (!open) setMenuHidden(true);
        }}
      >
        <PopoverTrigger
          nativeButton={false}
          render={<span className="composer-completion-anchor block w-full h-0" />}
          tabIndex={-1}
          aria-hidden
        />
        <PopoverContent
          side="top"
          align="start"
          initialFocus={false}
          finalFocus={false}
          className="completion-popover absolute left-0 right-0 bottom-[calc(100%_+_calc(var(--ui-space-unit)*2))] h-80 p-(--ui-inset-menu) rounded-menu bg-surface-raised shadow-overlay z-20"
          data-mode={guideOpen ? "arguments" : undefined}
        >
          {guideOpen && custom && commandArguments ? (
            <CommandGuide
              name={custom.name}
              args={commandArguments}
              step={argumentStep}
              error={argumentError ?? argumentStep?.error}
            />
          ) : null}
          {menuSize ? (
            <div
              id="composer-completions"
              role="listbox"
              aria-label={completionLabel(guideOpen, trigger)}
              className="completion-list min-h-0 flex-1"
              style={guideOpen ? { height: Math.min(menuSize, 6) * 44 } : undefined}
            >
              {guideOpen ? (
                <VirtualList
                  items={suggestions}
                  itemKey={(item) => item.id}
                  label="Suggestions"
                  presentation
                  activeIndex={highlighted < 0 ? undefined : highlighted}
                  estimate={44}
                  render={(item, index) => (
                    <CompletionOption
                      index={index}
                      selected={index === highlighted}
                      name={item.label}
                      description={item.description}
                      mono
                      onChoose={() => chooseArgument(item)}
                    />
                  )}
                />
              ) : (
                <VirtualList
                  items={completions}
                  itemKey={(item) => `${item.kind}:${item.id}`}
                  label="Suggestions"
                  presentation
                  activeIndex={highlighted}
                  estimate={44}
                  render={(item, index) => (
                    <CompletionOption
                      index={index}
                      selected={index === highlighted}
                      name={trigger === "/" ? item.insertText : item.name}
                      description={item.description}
                      source={item.source}
                      onChoose={() => choose(item)}
                    />
                  )}
                />
              )}
            </div>
          ) : null}
        </PopoverContent>
      </Popover>
      <div className="composer text-input-foreground rounded-3xl p-2.5">
        {props.header}
        <div className="flex items-center">
          {hasDraft ? null : <RecordingSignal dictation={dictation} />}
          <div className="min-w-0 flex-1" data-has-draft={hasDraft}>
            <Suspense
              fallback={
                <div role="status" aria-label="Loading editor">
                  <div className="composer-editor" />
                </div>
              }
            >
              <ComposerEditor
                documentKey={props.documentKey}
                replacement={props.replacement}
                onReplacementApplied={props.onReplacementApplied}
                loadingDraft={props.loadingDraft}
                autoFocus={props.autoFocus}
                typeToFocus={props.typeToFocus}
                ref={input}
                text={text}
                attachments={attachments}
                skills={skills}
                onRemoveAttachment={props.onRemoveAttachment}
                onRetryAttachment={props.onRetryAttachment}
                onPasteAttachments={props.onPasteAttachments}
                attachmentAvailable={props.attachmentAvailable}
                attachmentDisabled={props.attachmentDisabled}
                onText={changeText}
                onPlainText={updatePlainText}
                onPrefix={setPrefix}
                onKeyDown={editorKeyDown}
                onPaste={editorPaste}
                onSubmit={submit}
                placeholder={placeholder}
                expanded={menuSize > 0}
                activeDescendant={highlighted >= 0 ? `completion-${highlighted}` : undefined}
                disabled={disabled}
                formattingTarget={formatting ? formattingSlot : null}
              />
            </Suspense>
          </div>
        </div>
        {/* A phone-width toolbar has no room for formatting, so it gets its own row. */}
        {narrow ? (
          <div ref={setFormattingSlot} className="composer-formatting-slot contents" />
        ) : null}
        <footer className="composer-toolbar @container flex gap-1 items-center pt-1">
          <input
            ref={fileInput}
            type="file"
            aria-label="Attach files"
            multiple
            disabled={disabled || props.attachmentDisabled}
            className="sr-only absolute w-px h-px overflow-hidden [clip:rect(0,_0,_0,_0)] whitespace-nowrap"
            tabIndex={-1}
            onChange={(event) => {
              props.onAttach([...(event.target.files ?? [])]);
              event.target.value = "";
            }}
          />
          {narrow ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <IconButton
                    label="Attach and format"
                    tooltip="More"
                    className="rounded-full"
                    disabled={disabled}
                  />
                }
              >
                <Plus />
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" className="w-auto min-w-44">
                <DropdownMenuItem
                  disabled={disabled || props.attachmentDisabled}
                  onClick={() => fileInput.current?.click()}
                >
                  <Paperclip />
                  Attach files
                </DropdownMenuItem>
                <DropdownMenuItem disabled={disabled} onClick={toggleFormatting}>
                  <ALargeSmall />
                  {formatting ? "Hide formatting" : "Show formatting"}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <>
              <IconButton
                label="Attach files"
                className="rounded-full"
                disabled={disabled || props.attachmentDisabled}
                onClick={() => fileInput.current?.click()}
              >
                <Paperclip />
              </IconButton>
              <IconButton
                label={formatting ? "Hide formatting" : "Show formatting"}
                tooltip="Formatting"
                className="rounded-full"
                aria-pressed={formatting}
                disabled={disabled}
                onMouseDown={(event) => event.preventDefault()}
                onClick={toggleFormatting}
              >
                <ALargeSmall className="size-5" />
              </IconButton>
              <span ref={setFormattingSlot} className="composer-formatting-slot contents" />
            </>
          )}
          <ModelSelector
            client={client}
            reasoning={props.reasoning}
            models={catalog?.models}
            modelId={props.modelId}
            disabled={disabled}
            onChange={props.onModelChange}
          />
          <span className="toolbar-spacer flex-1" />
          {hasDraft ? <RecordingSignal dictation={dictation} /> : null}
          {/* The mic sits beside send; while dictating, its pill takes both places. */}
          <ComposerDictation
            client={client}
            dictation={dictation}
            disabled={disabled}
            attachmentDisabled={props.attachmentDisabled}
          />
          {dictating ? null : (
            <ComposerSendButton
              active={active}
              answer={answer}
              empty={empty}
              canCancel={props.canCancel}
              queueOnly={queueOnly}
              blocked={disabled || !!props.offline || !editorReady || !!props.submitting}
              onSubmit={submit}
              onInterrupt={props.onCancel}
              returning={dictated}
            />
          )}
        </footer>
      </div>
    </div>
  );
});

/** Ctrl on Windows and Linux, Cmd on macOS: the key that queues a follow-up instead of steering. */
function isQueueModifier(event: { ctrlKey: boolean; metaKey: boolean }) {
  return isMacKeyboard() ? event.metaKey : event.ctrlKey;
}

/** Whether the queue modifier is held, so the send button can show a follow-up before the click. */
function useQueueModifier(enabled: boolean) {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    const key = isMacKeyboard() ? "Meta" : "Control";
    // The modifier's own events name it by key; other keys report it through the modifier flags.
    const update = (event: KeyboardEvent) =>
      setHeld(event.key === key ? event.type === "keydown" : isQueueModifier(event));
    const release = () => setHeld(false);
    window.addEventListener("keydown", update);
    window.addEventListener("keyup", update);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("keydown", update);
      window.removeEventListener("keyup", update);
      window.removeEventListener("blur", release);
      setHeld(false);
    };
  }, [enabled]);
  return held;
}

type SendAction = "send" | "next" | "steer" | "queue" | "interrupt";

function sendAction(
  props: Pick<SendButtonProps, "active" | "answer" | "empty" | "canCancel" | "queueOnly">,
  held: boolean,
): SendAction {
  switch (true) {
    case !!props.answer:
      return props.answer.last ? "send" : "next";
    case !props.active:
      return "send";
    case props.empty && props.canCancel:
      return "interrupt";
    case props.queueOnly || held:
      return "queue";
    default:
      return "steer";
  }
}

function sendIcon(action: SendAction) {
  switch (action) {
    case "send":
      return <ArrowUp />;
    case "next":
      return <ArrowRight />;
    case "steer":
      return <Forward />;
    case "queue":
      return <ListPlus />;
    case "interrupt":
      return <Square className="fill-current" />;
  }
}

type SendButtonProps = {
  active: boolean;
  answer?: { label: string; last: boolean; ready: boolean };
  empty: boolean;
  canCancel: boolean;
  /** Custom commands and /compact always queue during a run. */
  queueOnly: boolean;
  /** Sending is unavailable for a reason other than an empty draft. */
  blocked: boolean;
  onSubmit: (followup: boolean) => void;
  onInterrupt: () => void;
  /** The button is reappearing after voice input. */
  returning: boolean;
};

/** Send, steer, queue, or interrupt: one button whose action follows the run and the draft. */
const ComposerSendButton = memo(function ComposerSendButton(props: SendButtonProps) {
  const held = useQueueModifier(props.active && !props.answer);
  const action = sendAction(props, held);
  const modifier = isMacKeyboard() ? "Cmd" : "Ctrl";
  const label = sendLabel(action, props);
  const runControl = action === "steer" || (action === "queue" && !props.queueOnly);
  const ready = props.answer ? !props.empty || props.answer.ready : !props.empty;
  if (action === "interrupt")
    return (
      <IconButton
        label="Interrupt"
        variant="destructive"
        className="rounded-full"
        data-dictation-return={props.returning ? "send" : undefined}
        onClick={props.onInterrupt}
      >
        {sendIcon("interrupt")}
      </IconButton>
    );
  return (
    <IconButton
      label={label}
      tooltip={
        runControl ? (
          `Click to steer, ${modifier}-click or ${modifier}+Enter to queue`
        ) : (
          <>
            {label}
            <Kbd>Enter</Kbd>
          </>
        )
      }
      aria-keyshortcuts={
        runControl ? `Enter ${isMacKeyboard() ? "Meta" : "Control"}+Enter` : "Enter"
      }
      variant="default"
      className="rounded-full"
      data-dictation-return={props.returning ? "send" : undefined}
      disabled={props.blocked || !ready}
      onClick={(event) => props.onSubmit(isQueueModifier(event))}
    >
      {sendIcon(action)}
    </IconButton>
  );
});

function sendLabel(action: SendAction, props: SendButtonProps): string {
  if (props.answer) return props.answer.label;
  if (action === "steer") return "Steer";
  if (action === "queue") return props.queueOnly ? "Queue command as follow-up" : "Queue follow-up";
  return "Send message";
}

function CompletionOption(props: {
  index: number;
  selected: boolean;
  name: string;
  description?: string;
  source?: string;
  mono?: boolean;
  onChoose: () => void;
}) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={props.selected}
      id={`completion-${props.index}`}
      className={`completion flex items-center gap-2 w-full p-3 text-left rounded-menu-item text-sm ${props.selected ? "selected" : ""}`}
      onMouseDown={(event) => event.preventDefault()}
      onClick={props.onChoose}
    >
      <span
        className={`completion-name font-[550] whitespace-nowrap ${props.mono ? "font-mono" : ""}`}
      >
        {props.name}
      </span>
      <span className="completion-description flex-1 whitespace-nowrap overflow-hidden text-ellipsis text-muted-foreground">
        {props.description}
      </span>
      {props.source ? (
        <span className="badge inline-flex items-center gap-1 bg-surface-hover text-muted-foreground rounded-sm py-1 px-2 text-xs whitespace-nowrap">
          {props.source}
        </span>
      ) : null}
    </button>
  );
}

const argumentTypeLabels: Record<CommandArgument["type"], string> = {
  string: "Text",
  number: "Number",
  boolean: "Yes or no",
};

function argumentDetail(arg: CommandArgument): string {
  const type = arg.choices?.length ? "Choice" : argumentTypeLabels[arg.type];
  return [type, arg.required ? "required" : "optional", arg.description]
    .filter(Boolean)
    .join(" · ");
}

const CommandGuide = memo(function CommandGuide({
  name,
  args,
  step,
  error,
}: {
  name: string;
  args: readonly CommandArgument[];
  step?: ArgumentStep;
  error?: ArgumentError;
}) {
  const active = error ? error.index : step?.active;
  const inPrompt = !error && !!step && step.active === undefined;
  const activeArg = active === undefined ? undefined : args[active];
  return (
    <div className="command-guide flex flex-col gap-1.5 px-2 pt-1" data-ui="command-guide">
      <div className="flex flex-wrap items-center gap-1 font-mono text-xs" aria-hidden>
        <span className="text-muted-foreground pr-1">/{name}</span>
        {args.map((arg, index) => {
          const value = step?.values[index];
          const state = chipState(index === active, !!error, value !== undefined);
          return (
            <span
              key={arg.key}
              data-state={state}
              className={`inline-flex items-center max-w-48 rounded-sm px-1.5 py-0.5 transition-colors ${guideChipStyles[state]}`}
            >
              <span className="shrink-0">
                {arg.key}
                {arg.required || value !== undefined ? "" : "?"}
              </span>
              {value !== undefined && state !== "active" ? (
                <span className="truncate text-muted-foreground">={value}</span>
              ) : null}
            </span>
          );
        })}
        <span
          data-state={inPrompt ? "active" : "pending"}
          className={`inline-flex items-center rounded-sm px-1.5 py-0.5 transition-colors ${guideChipStyles[inPrompt ? "active" : "pending"]}`}
        >
          prompt…
        </span>
      </div>
      <p
        className={`flex items-center gap-1.5 min-h-[1lh] text-xs ${error ? "text-danger" : "text-muted-foreground"}`}
        aria-live="polite"
      >
        {error ? <CircleAlert className="size-3.5 shrink-0" aria-hidden /> : null}
        <span className="truncate">{guideMessage(error, activeArg)}</span>
      </p>
    </div>
  );
});

type ChipState = "active" | "error" | "filled" | "pending";

const guideChipStyles: Record<ChipState, string> = {
  active: "bg-primary/10 text-primary",
  error: "bg-danger/10 text-danger",
  filled: "bg-surface-hover text-foreground",
  pending: "text-muted-foreground",
};

function chipState(active: boolean, invalid: boolean, filled: boolean): ChipState {
  if (active) return invalid ? "error" : "active";
  return filled ? "filled" : "pending";
}

function guideMessage(error?: ArgumentError, arg?: CommandArgument): string {
  if (error) return error.message;
  if (arg) return `${arg.key}: ${argumentDetail(arg)}`;
  return "Add instructions for the reply, or press Enter to send.";
}

function completionLabel(argumentsOpen: boolean, trigger: "$" | "/"): string {
  if (argumentsOpen) return "Argument values";
  return trigger === "$" ? "Skills" : "Commands and skills";
}
