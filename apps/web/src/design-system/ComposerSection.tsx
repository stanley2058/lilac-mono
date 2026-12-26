import { WorkspaceTreeView } from "../components/WorkspaceTree";
import { ModelSelectorDemo } from "../components/ModelSelectorDemo";
import { FloatingChatMenu } from "../components/FloatingChatMenu";
import { ConversationBadge } from "../components/ConversationReference";
import { useStore } from "zustand";
import { createPanelStore, defaultPanelTabs, defaultRightPanel } from "../panel-store";
import { FileDownload, RightPanelTabs } from "../components/FileViewer";
import { FileSource } from "../components/FileSource";
import { RightPanelToggle, SubagentPanelView } from "../components/SubagentPanel";
import { useDeferredValue, useState } from "react";
import { ChevronRight } from "lucide-react";
import logo from "../assets/logo.svg";
import type { Attachment } from "../types";
import { referencedAttachment } from "../attachment-reference";
import type { DisplayCatalog } from "@stanley2058/lilac-client-protocol";
import { HTML_PREVIEW_BOOTSTRAP_MARKUP } from "@stanley2058/lilac-client-protocol";
import { SkillCatalogContext } from "../components/skill-mentions";
import { toast } from "../components/ui/toast";
import { Button } from "../components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../components/ui/collapsible";
import { Markdown } from "../components/Markdown";
import { Composer } from "../components/Composer";
import { DictationPill, RecordingMeter, VoiceInputButton } from "../components/ComposerDictation";
import type { DictationPhase, VoiceMode } from "../voice-dictation";
import { noop, Section, Specimen } from "./shared";
import { editorDemoPaths } from "./SettingsDemos";
import { MESSAGE_TEXT_LIMIT } from "../pasted-file";

export const galleryPreviewBars = [
  ["Mon", 42],
  ["Tue", 68],
  ["Wed", 55],
  ["Thu", 81],
  ["Fri", 34],
] as const;
// The same bootstrap the preview route adds, so the sample follows the theme and reports its height.
export const galleryPreviewSrc = `data:text/html;charset=utf-8,${encodeURIComponent(
  `<!doctype html><html><head>${HTML_PREVIEW_BOOTSTRAP_MARKUP}<style>.bars{display:flex;align-items:end;gap:12px;height:160px}.bar{flex:1;border-radius:var(--radius) var(--radius) 0 0}.labels{display:flex;gap:12px;margin-top:6px;color:var(--muted-foreground);font-size:12px}.labels span{flex:1;text-align:center}h4{margin:0 0 12px;font-weight:600}</style></head><body><h4>Runs this week</h4><div class="bars">${galleryPreviewBars
    .map(
      ([, value], index) =>
        `<div class="bar" style="height:${value * 1.8}px;background:var(--chart-${index + 1})"></div>`,
    )
    .join("")}</div><div class="labels">${galleryPreviewBars
    .map(([day]) => `<span>${day}</span>`)
    .join("")}</div></body></html>`,
)}`;
export const composerCatalog: DisplayCatalog = {
  revision: "design-system",
  models: [],
  skills: [
    {
      id: "agent-browser",
      name: "agent-browser",
      description: "Browser automation",
      source: "user",
    },
  ],
  commands: [
    {
      id: "custom:tarot",
      name: "tarot",
      description: "Draw tarot cards",
      kind: "custom",
      argumentHint: "<count> [spread] [reversed]",
      arguments: [
        { key: "count", type: "number", required: true, description: "Cards to draw" },
        {
          key: "spread",
          type: "string",
          required: false,
          choices: ["single", "past-present-future", "celtic cross"],
        },
        { key: "reversed", type: "boolean", required: false, description: "Allow reversed cards" },
      ],
    },
  ],
};
// Each section uses the editor's own Markdown spelling, so the draft serializes back to the same length.
function maxLengthSection(index: number) {
  return [
    `## Section ${index}`,
    `Plan **day ${index}** with _flexible_ timing, ~~skip~~ the \`rush\`, and ask $agent-browser to check [the notes](https://example.com/notes/${index}).`,
    `* Pack water\n* Book tickets for **${index}** people\n  * Confirm the _return_ train`,
    `1. Leave at ${(index % 12) + 1}:00\n2. Lunch near the river`,
    "> Keep Sunday free.",
    `\`\`\`ts\nconst day = ${index};\nconsole.log(\`day \${day}\`);\n\`\`\``,
    `| Item | Cost |\n| --- | --- |\n| Train | ${index * 3} |\n| Lunch | ${index + 12} |`,
    `https://example.com/weekend/${index}`,
  ].join("\n\n");
}

function maxLengthComposerText() {
  const sections: string[] = [];
  let length = 0;
  for (let index = 1; ; index++) {
    const section = maxLengthSection(index);
    if (length + section.length + 2 > MESSAGE_TEXT_LIMIT - 200) break;
    sections.push(section);
    length += section.length + 2;
  }
  const head = `${sections.join("\n\n")}\n\n`;
  const remaining = MESSAGE_TEXT_LIMIT - head.length;
  const words = "walk the market then rest by the river ";
  return `${head}${words.repeat(Math.ceil(remaining / words.length)).slice(0, remaining - 1)}.`;
}

export function ComposerSpecimen() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [rightOpen, setRightOpen] = useState(false);
  const [typeToFocus, setTypeToFocus] = useState(false);
  const [text, setText] = useState(
    "Help me turn these **notes** into a weekend plan with $agent-browser.\n\nCompare [the discussion](/?ref=discord%3Aweekend). Keep Sunday free.\nhttps://example.com/weekend\n\n```bash\nopen https://example.com/weekend\n```",
  );
  // The preview renders after typing; the composer above still does all of its production work.
  const previewText = useDeferredValue(text);
  const [skillIds, setSkillIds] = useState(["agent-browser"]);
  const [disabled, setDisabled] = useState(false);
  const [attachments, setAttachments] = useState<Attachment[]>(() => [
    {
      ...referencedAttachment({
        key: "gallery-notes",
        resourceId: "gallery-notes",
        name: "lilac.svg",
        type: "image/svg+xml",
        size: 8_192,
      }),
      preview: logo,
    },
  ]);
  return (
    <Section
      id="composer"
      title="Composer"
      description="Enable Type anywhere, then click outside the editor and start typing. Try the formatting toolbar, Markdown shortcuts, multiline input, ``` with Shift+Enter for a code block, and /tarot arguments."
    >
      <div className="ds-row flex items-center flex-wrap gap-2">
        <Button
          variant="secondary"
          aria-pressed={typeToFocus}
          onClick={() => setTypeToFocus((value) => !value)}
        >
          Type anywhere
        </Button>
        <Button variant="secondary" onClick={() => setDisabled((value) => !value)}>
          {disabled ? "Enable editor" : "Disable editor"}
        </Button>
        <Button
          variant="secondary"
          onClick={() => setText("Review [missing.txt](attachment:missing)")}
        >
          Missing attachment
        </Button>
        <Button variant="secondary" onClick={() => setText(maxLengthComposerText())}>
          Maximum length
        </Button>
      </div>
      <Specimen title="Models">
        <ModelSelectorDemo />
      </Specimen>
      <div className="ds-composer my-4">
        <FloatingChatMenu
          sidebarOpen={sidebarOpen}
          rightOpen={rightOpen}
          onToggleSidebar={() => setSidebarOpen((open) => !open)}
          onToggleRight={() => setRightOpen((open) => !open)}
          onNewThread={() => toast.add({ title: "New thread selected", type: "info" })}
          threadId="demo-thread"
          onShare={() => toast.add({ title: "Share selected", type: "info" })}
          onRename={() => toast.add({ title: "Rename selected", type: "info" })}
          onArchive={() => toast.add({ title: "Archive selected", type: "info" })}
          onDelete={() => toast.add({ title: "Delete selected", type: "info" })}
        />
        <Composer
          typeToFocus={typeToFocus}
          draft={{ text }}
          onText={setText}
          attachments={attachments}
          onPasteAttachments={(items, restoreKeys) => {
            const added = items.map((item) =>
              restoreKeys ? item : { ...item, key: crypto.randomUUID() },
            );
            setAttachments((current) => [...current, ...added]);
            return added;
          }}
          onRemoveAttachment={(key) =>
            setAttachments((items) => items.filter((item) => item.key !== key))
          }
          disabled={disabled}
          catalog={composerCatalog}
          skillIds={skillIds}
          onSkills={setSkillIds}
          onCommand={noop}
          onAttach={noop}
          onRetryAttachment={noop}
          active={false}
          canCancel={false}
          onModelChange={noop}
          onSubmit={() => {
            setText("");
            setAttachments([]);
          }}
          onCancel={noop}
        />
      </div>
      <Specimen title="Voice input">
        <VoiceInputDemo />
      </Specimen>
      <Specimen title="Message preview">
        <SkillCatalogContext value={composerCatalog.skills}>
          <Markdown text={previewText} preserveLineBreaks />
        </SkillCatalogContext>
      </Specimen>
      <Collapsible>
        <CollapsibleTrigger render={<Button variant="ghost" />}>
          <ChevronRight />
          Markdown output
        </CollapsibleTrigger>
        <CollapsibleContent>
          <pre className="ds-source p-4 bg-surface rounded-md whitespace-pre-wrap wrap-anywhere text-sm">
            {previewText}
          </pre>
        </CollapsibleContent>
      </Collapsible>
    </Section>
  );
}
const voiceInputPhases: { label: string; phase: DictationPhase }[] = [
  { label: "Starting", phase: { phase: "starting", mode: "text" } },
  {
    label: "Recording",
    phase: { phase: "recording", mode: "text", startedAt: Date.now() - 83_000 },
  },
  { label: "Waiting", phase: { phase: "waiting", mode: "text" } },
  { label: "Transcribing", phase: { phase: "transcribing" } },
  { label: "Cleaning up", phase: { phase: "cleaning" } },
  {
    label: "Retryable error",
    phase: { phase: "error", message: "Transcription service is unavailable.", retryable: true },
  },
  {
    label: "Final error",
    phase: {
      phase: "error",
      message: "The recording is longer than 10 minutes.",
      retryable: false,
    },
  },
];

function demoLevels(listener: (level: number) => void) {
  const timer = setInterval(() => listener(0.04 + 0.04 * Math.sin(Date.now() / 180)), 80);
  return () => clearInterval(timer);
}

function VoiceInputDemo() {
  const [mode, setMode] = useState<VoiceMode>("text");
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center gap-3">
        <span className="w-32 shrink-0 text-xs text-muted-foreground">Idle</span>
        <div className="composer-toolbar @container flex min-w-0 flex-1 basis-64 items-center gap-1 py-1">
          <VoiceInputButton
            mode={mode}
            transcription
            canAttach
            available
            onMode={setMode}
            onStart={noop}
          />
        </div>
      </div>
      {voiceInputPhases.map(({ label, phase }) => (
        <div key={label} className="flex flex-wrap items-center gap-3">
          <span className="w-32 shrink-0 text-xs text-muted-foreground">{label}</span>
          <div className="composer-toolbar @container flex min-w-0 flex-1 basis-64 items-center gap-1 py-1">
            {phase.phase === "recording" ? (
              <RecordingMeter startedAt={phase.startedAt} subscribe={demoLevels} />
            ) : null}
            <DictationPill
              phase={phase.phase === "recording" ? { ...phase, mode } : phase}
              transcription
              attachmentDisabled={false}
              onMode={setMode}
              onStop={noop}
              onUseAudio={noop}
              onCancel={noop}
              onRetry={noop}
              onSkip={noop}
            />
          </div>
        </div>
      ))}
    </div>
  );
}

function demoFileText(name: string) {
  return name.endsWith(".md")
    ? Array.from<number, string>(
        { length: 25 },
        (_, index) => `- Note ${index + 1}: Each file keeps its own view.`,
      ).join("\n")
    : Array.from<number, string>(
        { length: 180 },
        (_, index) => `export const line${index + 1} = "A longer source file";`,
      ).join("\n");
}

export function FileTabsDemo() {
  const [store] = useState(() => {
    const store = createPanelStore();
    store
      .getState()
      .openFile("demo", { type: "path", path: "/workspace/README.md", name: "README.md" });
    store
      .getState()
      .openFile("demo", { type: "path", path: "/workspace/src/app.ts", name: "app.ts" });
    store
      .getState()
      .openThread(
        "demo",
        { surface: "native", sessionId: "example-thread" },
        "Example conversation",
      );
    return store;
  });
  const tabs = useStore(store, (state) => state.tabs.get("demo") ?? defaultPanelTabs);
  const open = useStore(store, (state) => (state.threads.get("demo") ?? defaultRightPanel).open);
  const actions = store.getState();
  const activeTab = tabs.items.find((tab) => tab.id === tabs.activeId);
  const activePath = activeTab?.type === "file" ? activeTab.target.path : undefined;
  const tree = (selectedPath?: string) => (
    <WorkspaceTreeView
      paths={editorDemoPaths}
      root="/workspace"
      selectedPath={selectedPath}
      onOpen={(path) =>
        actions.openFile("demo", {
          type: "path",
          path: `/workspace/${path}`,
          name: path.split("/").at(-1) ?? path,
        })
      }
    />
  );
  return (
    <div className="relative" style={{ height: 420 }}>
      <RightPanelToggle open={open} onToggle={() => actions.toggle("demo")} />
      <div className="h-full" hidden={!open}>
        <RightPanelTabs
          tabs={tabs}
          visible={open}
          onFocus={(id) => actions.focusTab("demo", id)}
          onClose={(id) => actions.closeTab("demo", id)}
          onAgents={() => actions.openAgents("demo")}
          onFiles={() => actions.openFiles("demo")}
          expandedSidebar={(tab) =>
            tab.type === "files" ? null : tree(activePath?.replace(/^\/workspace\//, ""))
          }
          renderTab={(tab) => {
            if (tab.type === "thread") return <ConversationBadge target={tab.target} />;
            if (tab.type === "files") return tree();
            if (tab.type === "agent") return null;
            if (tab.type === "agents")
              return <SubagentPanelView embedded items={[]} onSelect={noop} />;
            const text = demoFileText(tab.target.name);
            return (
              <FileSource
                name={tab.target.name}
                heading={
                  <span>{tab.target.type === "path" ? tab.target.path : tab.target.name}</span>
                }
                actions={
                  <FileDownload
                    name={tab.target.name}
                    href={`data:text/plain;charset=utf-8,${encodeURIComponent(text)}`}
                  />
                }
                text={{ status: "ready", text, truncated: false }}
              />
            );
          }}
        />
      </div>
    </div>
  );
}
