import "./design-system.css";
import {
  lazy,
  Suspense,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
} from "react";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  ArrowLeft,
  Bell,
  BookOpenText,
  Cable,
  CloudCog,
  Columns2,
  Keyboard,
  Layers,
  Laptop,
  MessagesSquare,
  Monitor,
  MonitorPlay,
  Moon,
  MousePointerClick,
  Palette,
  Paperclip,
  PenLine,
  Quote,
  Radio,
  SlidersHorizontal,
  Sun,
  SwatchBook,
  TextQuote,
  Workflow,
} from "lucide-react";
import { cn } from "cn";
import { LoadBoundary } from "./LoadBoundary";
import { Wordmark } from "./components/LilacMark";
import { FaviconFallbackContext } from "./components/LinkWithFavicon";
import { WorkingIndicatorsContext } from "./components/WorkVerb";
import { LoadingSpinner } from "./components/ui/loading-spinner";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "./components/ui/select";
import { TooltipProvider } from "./components/ui/tooltip";
import { Foundations } from "./design-system/Foundations";
import { linkedConversation, referenceSamples } from "./design-system/reference-samples";
import { createDemoQueryClient, Section } from "./design-system/shared";
import { referenceOptions, referencePreviewOptions } from "./reference-pages";
import { setThemeMode } from "./theme/theme";
import { useNarrowWorkspace } from "./workspace-breakpoint";

const sectionLoaders = new Set<() => Promise<unknown>>();

function lazyDemo<K extends string, P extends object>(
  load: () => Promise<Record<K, ComponentType<P>>>,
  name: K,
) {
  sectionLoaders.add(load);
  return lazy(async () => ({ default: (await load())[name] }));
}

function prepareOfflineSections() {
  if (import.meta.env.MODE !== "production") return;
  const preload = () => {
    if (navigator.onLine) void Promise.allSettled(Array.from(sectionLoaders, (load) => load()));
  };
  if (typeof window.requestIdleCallback === "function") {
    const id = window.requestIdleCallback(preload);
    return () => window.cancelIdleCallback(id);
  }
  const id = window.setTimeout(preload, 0);
  return () => window.clearTimeout(id);
}

const loadSettings = () => import("./design-system/SettingsDemos");
const loadLayout = () => import("./design-system/Layout");
const Threads = lazyDemo(() => import("./design-system/Threads"), "Threads");
const Messages = lazyDemo(() => import("./design-system/Messages"), "Messages");
const AgentWork = lazyDemo(() => import("./components/AgentWorkDemo"), "AgentWorkDemo");
const Composer = lazyDemo(() => import("./design-system/ComposerSection"), "ComposerSpecimen");
const Citations = lazyDemo(() => import("./components/CitationDemo"), "CitationDemo");
const Reconnection = lazyDemo(() => import("./components/ReconnectionDemo"), "ReconnectionDemo");
const Attachments = lazyDemo(() => import("./design-system/Attachments"), "Attachments");
const RichContent = lazyDemo(() => import("./design-system/RichContent"), "RichContent");
const Controls = lazyDemo(() => import("./design-system/Controls"), "Controls");
const Overlays = lazyDemo(() => import("./design-system/Overlays"), "Overlays");
const Layout = lazyDemo(loadLayout, "Layout");
const Computer = lazyDemo(loadLayout, "ComputerDemo");
const AppearanceSettings = lazyDemo(
  () => import("./components/AppearanceSettings"),
  "AppearanceSettings",
);
const Notifications = lazyDemo(loadSettings, "NotificationSettingsDemo");
const Keybindings = lazyDemo(loadSettings, "KeybindingsDemo");
const Devices = lazyDemo(loadSettings, "SignedInDevicesDemo");
const Deployment = lazyDemo(loadSettings, "DeploymentSettingsDemo");
const Configuration = lazyDemo(() => import("./design-system/ConfigFormDemo"), "ConfigFormDemo");
const McpSetup = lazyDemo(loadSettings, "McpServerSetupDemo");

const groups = {
  Basics: [
    ["foundations", "Foundations", SwatchBook],
    ["controls", "Controls", MousePointerClick],
    ["overlays", "Overlays", Layers],
    ["layout", "Layout", Columns2],
  ],
  Conversation: [
    ["threads", "Threads", MessagesSquare],
    ["messages", "Messages", TextQuote],
    ["agent-work", "Agent work", Workflow],
    ["composer", "Composer", PenLine],
    ["citations", "Citations", Quote],
    ["attachments", "Attachments", Paperclip],
    ["content", "Rich content", BookOpenText],
    ["computer", "Computer viewer", MonitorPlay],
    ["reconnection", "Reconnection", Radio],
  ],
  Settings: [
    ["appearance", "Appearance", Palette],
    ["notifications", "Notifications", Bell],
    ["keybindings", "Keybindings", Keyboard],
    ["sessions", "Signed-in devices", Laptop],
    ["deployment", "Deployment settings", CloudCog],
    ["config-form", "Configuration form", SlidersHorizontal],
    ["mcp-server-setup", "MCP server setup", Cable],
  ],
} as const;
const sections = Object.values(groups).flat();
type GallerySection = (typeof sections)[number];
const sectionOptions = sections.map(([value, label]) => ({ value, label }));
const themeOptions = [
  { value: "system", label: "System", icon: Monitor },
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
];
const workingIndicators = ["Brewing", "Photosynthesizing", "Tiptoeing", "Tuning", "Waltzing"];

function SectionMenu({ current }: { current: GallerySection }) {
  const navigate = useNavigate();
  const narrow = useNarrowWorkspace();
  const [selected] = current;
  const nav = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    nav.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest" });
  }, [selected, narrow]);
  if (narrow) {
    return (
      <Select
        items={sectionOptions}
        value={selected}
        onValueChange={(hash) => {
          if (hash)
            void navigate({ to: "/design-system", hash, state: true, hashScrollIntoView: false });
        }}
      >
        <SelectTrigger className="w-full" aria-label="Component section">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {Object.entries(groups).map(([group, items]) => (
            <SelectGroup key={group}>
              <SelectLabel>{group}</SelectLabel>
              {items.map(([id, title, Icon]) => (
                <SelectItem key={id} value={id}>
                  <Icon />
                  {title}
                </SelectItem>
              ))}
            </SelectGroup>
          ))}
        </SelectContent>
      </Select>
    );
  }
  return (
    <nav
      ref={nav}
      className="ds-nav flex min-h-0 flex-1 flex-col gap-5 overflow-auto px-3 py-5"
      aria-label="Component sections"
    >
      {Object.entries(groups).map(([group, items]) => (
        <div key={group} className="grid gap-0.5">
          <h2 className="mb-1 px-3 text-xs font-medium text-muted-foreground">{group}</h2>
          {items.map(([id, title, Icon]) => (
            <Link
              key={id}
              to="/design-system"
              hash={id}
              state
              hashScrollIntoView={false}
              activeOptions={{ includeHash: true }}
              aria-current={id === selected ? "page" : undefined}
              className={cn(
                "flex items-center gap-3 rounded-lg px-3 py-1.5 text-sm hover:no-underline focus-visible:outline-2 focus-visible:outline-focus",
                id === selected
                  ? "bg-selection font-medium text-selection-foreground"
                  : "text-sidebar-foreground hover:bg-surface-hover hover:text-hover-foreground",
              )}
            >
              <Icon aria-hidden className="size-4 shrink-0" />
              {title}
            </Link>
          ))}
        </div>
      ))}
    </nav>
  );
}

function SectionLoading({ title }: { title: string }) {
  return (
    <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
      <LoadingSpinner />
      Loading {title}…
    </div>
  );
}

const loadedSections = new Set<GallerySection[0]>(["foundations"]);

function Example({
  section,
  theme,
  onTheme,
}: {
  section: GallerySection;
  theme: string;
  onTheme: (theme: string) => void;
}) {
  const [id, title] = section;
  // An immediate Suspense fallback delays even a cached import by a few hundred milliseconds.
  // Revisits can render synchronously without flashing the loading indicator.
  const [loaded] = useState(() => loadedSections.has(id));
  const ready = useDeferredValue(true, loaded);
  useEffect(() => {
    if (ready) loadedSections.add(id);
  }, [id, ready]);
  if (!ready) return <SectionLoading title={title} />;
  switch (id) {
    case "foundations":
      return <Foundations />;
    case "controls":
      return <Controls />;
    case "overlays":
      return <Overlays />;
    case "layout":
      return <Layout />;
    case "threads":
      return <Threads />;
    case "messages":
      return <Messages />;
    case "agent-work":
      return (
        <Section
          id={id}
          title={title}
          description="Choose a stage or play through the examples. Expand a summary to inspect the work."
        >
          <WorkingIndicatorsContext value={workingIndicators}>
            <AgentWork />
          </WorkingIndicatorsContext>
        </Section>
      );
    case "composer":
      return <Composer />;
    case "citations":
      return (
        <Section
          id={id}
          title={title}
          description="Select assistant text to cite it or copy Markdown. Add a comment, save it, and follow the chip back to its source."
        >
          <Citations />
        </Section>
      );
    case "attachments":
      return <Attachments />;
    case "content":
      return <RichContent />;
    case "computer":
      return <Computer />;
    case "reconnection":
      return (
        <Section
          id={id}
          title={title}
          description="Try the composer and connection notice during a simulated outage."
        >
          <Reconnection />
        </Section>
      );
    case "appearance":
      return (
        <Section id={id} title={title}>
          <div className="max-w-2xl">
            <AppearanceSettings theme={theme} onTheme={onTheme} />
          </div>
        </Section>
      );
    case "notifications":
      return (
        <Section id={id} title={title}>
          <Notifications />
        </Section>
      );
    case "keybindings":
      return (
        <Section id={id} title={title}>
          <Keybindings />
        </Section>
      );
    case "sessions":
      return (
        <Section id={id} title={title}>
          <Devices />
        </Section>
      );
    case "deployment":
      return (
        <Section id={id} title={title}>
          <Deployment />
        </Section>
      );
    case "config-form":
      return (
        <Section
          id={id}
          title={title}
          description="Edit a field to see the unsaved dot and reset control."
        >
          <Configuration />
        </Section>
      );
    case "mcp-server-setup":
      return (
        <Section
          id={id}
          title={title}
          description={
            'Hosts containing "fail" do not connect. Sign-in completes three seconds after opening the page. Use "Sign in to linear" to try a saved server.'
          }
        >
          <McpSetup />
        </Section>
      );
  }
}

function createDemoQueries() {
  const client = createDemoQueryClient();
  for (const { target, snippet } of referenceSamples) {
    client.setQueryData(referenceOptions(undefined, target).queryKey, {
      title: linkedConversation.title,
      snippet,
    });
    client.setQueryData(referencePreviewOptions(undefined, target).queryKey, linkedConversation);
  }
  return client;
}

export default function DesignSystem() {
  const returnThreadId = useLocation({ select: (location) => location.state.chatThreadId });
  const returnDraftId = useLocation({ select: (location) => location.state.draftThreadId });
  const hash = useLocation({ select: (location) => location.hash });
  const section = sections.find(([id]) => id === hash) ?? groups.Basics[0];
  const [queries] = useState(createDemoQueries);
  useEffect(prepareOfflineSections, []);
  const [theme, setTheme] = useState(() => document.documentElement.dataset.theme ?? "system");
  useEffect(() => {
    const previous = document.documentElement.dataset.theme;
    return () => setThemeMode(previous ?? "system");
  }, []);
  useEffect(() => {
    setThemeMode(theme);
  }, [theme]);
  const ThemeIcon = themeOptions.find((option) => option.value === theme)?.icon ?? Monitor;
  return (
    <QueryClientProvider client={queries}>
      <TooltipProvider>
        <div className="ds-page flex h-dvh flex-col overflow-hidden bg-background text-foreground">
          <header className="ds-header flex shrink-0 items-center gap-2 px-3 py-3 workspace:gap-3 workspace:px-6">
            <Wordmark className="text-xl max-[24rem]:hidden" />
            <h1 className="whitespace-nowrap text-sm font-medium min-[24rem]:border-l min-[24rem]:border-border min-[24rem]:pl-3 workspace:text-base">
              Design system
            </h1>
            <span className="flex-1" />
            <Select
              value={theme}
              items={themeOptions}
              onValueChange={(value) => {
                if (value) setTheme(value);
              }}
            >
              <SelectTrigger aria-label="Preview theme" className="w-28">
                <ThemeIcon aria-hidden />
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {themeOptions.map(({ value, label, icon: Icon }) => (
                  <SelectItem key={value} value={value}>
                    <Icon />
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Link
              to={returnThreadId ? "/threads/$threadId" : "/"}
              params={returnThreadId ? { threadId: returnThreadId } : {}}
              state={{ draftThreadId: returnDraftId }}
              aria-label="Back to chat"
              className="ds-back inline-flex h-8 items-center gap-2 rounded-lg px-2 text-sm text-muted-foreground hover:bg-surface-hover hover:text-hover-foreground hover:no-underline max-workspace:order-first"
            >
              <ArrowLeft className="size-4" />
              <span className="max-workspace:hidden">Back to chat</span>
            </Link>
          </header>
          <div className="ds-body flex min-h-0 flex-1 flex-col workspace:flex-row">
            <div className="flex shrink-0 flex-col bg-sidebar text-sidebar-foreground max-workspace:bg-background max-workspace:px-4 max-workspace:pb-2 workspace:w-60">
              <SectionMenu current={section} />
            </div>
            <main
              key={section[0]}
              className="ds-main min-w-0 flex-1 overflow-auto px-3 py-5 min-[24rem]:px-4 workspace:px-8 workspace:py-8 lg:px-12"
              aria-label={section[1]}
            >
              <div className="mx-auto max-w-5xl">
                <LoadBoundary
                  message="Unable to load this section."
                  onReload={() => location.reload()}
                >
                  <Suspense fallback={<SectionLoading title={section[1]} />}>
                    <FaviconFallbackContext value={false}>
                      <Example section={section} theme={theme} onTheme={setTheme} />
                    </FaviconFallbackContext>
                  </Suspense>
                </LoadBoundary>
              </div>
            </main>
          </div>
        </div>
      </TooltipProvider>
    </QueryClientProvider>
  );
}
