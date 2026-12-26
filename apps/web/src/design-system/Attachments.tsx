import { useStore } from "zustand";
import { createPanelStore, defaultPanelTabs, defaultRightPanel } from "../panel-store";
import { FileDownload, RightPanelTabs } from "../components/FileViewer";
import { RightPanelToggle, SubagentPanelView } from "../components/SubagentPanel";
import { ConversationBadge } from "../components/ConversationReference";
import { FileIcon } from "../components/FileIcon";
import { FileSource } from "../components/FileSource";
import { useState } from "react";
import logo from "../assets/logo.svg";
import motion from "../assets/design-system/motion.mp4";
import tone from "../assets/design-system/tone.wav";
import weekendPdf from "../assets/design-system/weekend.pdf";
import { AttachmentPreviewBody, ReadyAttachment } from "../components/ResourcePreview";
import { WorkflowRunBadge, WorkflowRunChip } from "../components/WorkflowRunChip";
import { workflowRunSamples, markdownAttachment, noop, Section, Specimen } from "./shared";
import { referenceSamples } from "./reference-samples";
import { CodeEditor } from "../components/CodeEditor";
import { WorkspaceTreeView } from "../components/WorkspaceTree";

const editorDemoPaths = ["src/app.ts", "src/settings.yaml", "README.md"];

export function Attachments() {
  return (
    <Section
      id="attachments"
      title="Attachments"
      description="Open a media card to try the viewer. These files are generated preview fixtures."
    >
      <div className="ds-grid grid grid-cols-1 workspace:grid-cols-2 gap-6">
        <Specimen title="File icons">
          <div className="ds-stack">
            {[
              "README.md",
              "App.tsx",
              "example.test.ts",
              "package.json",
              "Dockerfile",
              ".bashrc",
              "report.pdf",
              "archive.zip",
              "photo.png",
              "unknown",
            ].map((name) => (
              <span key={name} className="ds-row flex items-center flex-wrap gap-2">
                <FileIcon name={name} />
                {name}
              </span>
            ))}
          </div>
        </Specimen>
        <Specimen title="Image">
          <ReadyAttachment
            href={logo}
            data={{
              resourceId: "gallery-image",
              name: "lilac.svg",
              mediaType: "image/svg+xml",
              size: 2400,
              state: "ready",
            }}
          />
        </Specimen>
        <Specimen title="Video">
          <ReadyAttachment
            href={motion}
            data={{
              resourceId: "gallery-video",
              name: "motion.mp4",
              mediaType: "video/mp4",
              size: 2400,
              state: "ready",
            }}
          />
        </Specimen>
        <Specimen title="Audio">
          <ReadyAttachment
            href={tone}
            data={{
              resourceId: "gallery-audio",
              name: "tone.wav",
              mediaType: "audio/wav",
              size: 88278,
              state: "ready",
            }}
          />
        </Specimen>
        <Specimen title="Text preview">
          <AttachmentPreviewBody
            name="notes.txt"
            href="data:text/plain,A%20quiet%20weekend"
            kind="text"
            text={{
              status: "ready",
              text: "A quiet weekend\n\n1. Coffee by the river\n2. Browse the bookstore\n3. Leave the afternoon free",
              truncated: false,
            }}
          />
        </Specimen>
        <Specimen title="Markdown preview">
          <AttachmentPreviewBody
            name="notes.md"
            href={`data:text/markdown,${encodeURIComponent(markdownAttachment)}`}
            kind="text"
            text={{ status: "ready", text: markdownAttachment, truncated: false }}
          />
        </Specimen>
        <Specimen title="Workspace editor">
          <WorkspaceEditorDemo />
        </Specimen>
        <Specimen title="File list error">
          <div className="flex h-64">
            <WorkspaceTreeView
              paths={editorDemoPaths}
              onOpen={() => {}}
              onRefresh={() => {}}
              error="Connection unavailable. Please retry when connected."
            />
          </div>
        </Specimen>
        <Specimen title="Right panel tabs">
          <div className="flex flex-wrap gap-2 mb-3">
            <ConversationBadge target={{ surface: "native", sessionId: "example-thread" }} />
            {referenceSamples.map(({ target }) => (
              <ConversationBadge key={target.messageId} target={target} />
            ))}
            <WorkflowRunBadge run={workflowRunSamples[0]!} onClick={() => {}} />
            <WorkflowRunBadge run={workflowRunSamples[2]!} onClick={() => {}} />
            <WorkflowRunChip runId="wfrun:unknown-run" />
            <ConversationBadge
              target={{
                surface: "discord",
                sessionId: "123456789012345678",
                messageId: "987654321098765432",
              }}
            />
          </div>
          <FileTabsDemo />
        </Specimen>
        <Specimen title="File source · lines 123–125">
          <div style={{ height: 440 }}>
            <FileSource
              name="example.ts"
              line={123}
              endLine={125}
              text={{
                status: "ready",
                truncated: false,
                text: Array.from<number, string>(
                  { length: 180 },
                  (_, index) =>
                    `export const item${index + 1} = "A long line that wraps naturally in the file viewer without stretching the panel.";`,
                ).join("\n"),
              }}
            />
          </div>
        </Specimen>
        <Specimen title="PDF · long filename">
          <ReadyAttachment
            href={weekendPdf}
            data={{
              resourceId: "gallery-pdf",
              name: "Weekend_travel_itinerary_and_reservations_2026.pdf",
              mediaType: "application/pdf",
              size: 728,
              state: "ready",
            }}
          />
        </Specimen>
        <Specimen title="Truncated text">
          <AttachmentPreviewBody
            name="long-notes.txt"
            href="data:text/plain,Preview%20fixture"
            kind="text"
            text={{ status: "ready", text: "Preview fixture…", truncated: true }}
          />
        </Specimen>
        <Specimen title="Binary file">
          <AttachmentPreviewBody
            name="archive.zip"
            href=""
            kind="text"
            text={{ status: "error", message: "This binary file cannot be previewed as text." }}
          />
        </Specimen>
      </div>
    </Section>
  );
}

function WorkspaceEditorDemo() {
  const [text, setText] = useState(
    '# YAML editor\nname: "Lilac"\nproviders: [firecrawl, exa]\nenabled: true\nretries: 3\nqueueTtl: 3s\n',
  );
  const [selected, setSelected] = useState("src/settings.yaml");
  return (
    <div className="flex flex-col h-96 min-h-0 bg-background text-foreground">
      <div className="flex h-40 min-h-0">
        <WorkspaceTreeView paths={editorDemoPaths} onOpen={setSelected} />
      </div>
      <div className="px-3 py-1 text-xs text-muted-foreground">{selected}</div>
      <CodeEditor value={text} onChange={setText} language="yaml" label="Example YAML editor" />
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

function FileTabsDemo() {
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
