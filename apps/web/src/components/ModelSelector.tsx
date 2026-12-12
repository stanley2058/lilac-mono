import {
  memo,
  useDeferredValue,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { SkeletonRows } from "./ui/skeleton";
import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Result } from "better-result";
import type { NativeClient } from "@stanley2058/lilac-client";
import type {
  CatalogModelChoice,
  ModelReasoning,
  DisplayCatalog,
} from "@stanley2058/lilac-client-protocol";
import { Brain, Check, ChevronDown, ChevronLeft, ChevronRight, Search, Star } from "lucide-react";
import { readMotionDuration } from "../theme/motion";
import { MODEL_CATALOG_KEY, queryNativeRPC, useNativeOnline } from "../queries";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { Button } from "./ui/button";
import { IconButton } from "./ui";
import { ProviderIcon, ProviderTabIcon, providerName } from "./ProviderIcon";

const EMPTY_FAVORITES: string[] = [];
const FAVORITES = "favorites";
const TAB_KEY = "lilac-model-selector-tab-v1";

type Props = {
  client?: NativeClient;
  models?: DisplayCatalog["models"];
  modelId?: string;
  reasoning?: ModelReasoning;
  disabled: boolean;
  onChange: (modelId: string, reasoning?: ModelReasoning) => void;
};

function readStoredTab(): string | undefined {
  return Result.try({
    try: () => localStorage.getItem(TAB_KEY) ?? undefined,
    catch: () => "Storage unavailable",
  }).match({ ok: (value) => value, err: () => undefined });
}

function storeTab(tab: string) {
  Result.try({
    try: () => localStorage.setItem(TAB_KEY, tab),
    catch: () => "Storage unavailable",
  }).match({ ok: () => {}, err: () => {} });
}

/** Falls back to favorites, then the first provider, when the stored tab is missing or no longer configured. */
function resolveTab(
  stored: string | undefined,
  providers: readonly string[] | undefined,
  favorites: readonly string[] | undefined,
): string {
  if (stored === FAVORITES) return stored;
  if (stored && (!providers || providers.includes(stored))) return stored;
  if (!providers || !favorites || favorites.length) return FAVORITES;
  return providers[0] ?? FAVORITES;
}

function effortLabel(effort: ModelReasoning): string {
  if (effort === "provider-default") return "Default";
  if (effort === "xhigh") return "Extra high";
  return `${effort[0]!.toUpperCase()}${effort.slice(1)}`;
}

export const ModelSelector = memo(function ModelSelector(props: Props) {
  if (props.client) return <ConnectedSelector {...props} client={props.client} />;
  const models: CatalogModelChoice[] = (props.models ?? []).map((model) => ({
    ...model,
    provider: model.id.split("/")[0] ?? "",
    model: model.id,
    legacy: false,
    reasoning: ["provider-default"],
  }));
  return (
    <ModelSelectorView
      {...props}
      models={models}
      providers={[...new Set(models.map((model) => model.provider))]}
      favorites={EMPTY_FAVORITES}
    />
  );
});

function ConnectedSelector(props: Props & { client: NativeClient }) {
  const { client } = props;
  const online = useNativeOnline(client);
  const queries = useQueryClient();
  const [open, setOpen] = useState(false);
  const [storedTab, setStoredTab] = useState(readStoredTab);
  const [search, setSearch] = useState("");
  const deferredSearch = useDeferredValue(search.trim());
  const favorites = useQuery({
    queryKey: ["model-favorites"],
    queryFn: () => queryNativeRPC(client, (rpc) => rpc.catalogs.favorites({})),
    enabled: open && online,
    staleTime: 0,
  });
  const ids = favorites.data ?? EMPTY_FAVORITES;
  const providers = useQuery({
    queryKey: [MODEL_CATALOG_KEY, "providers"],
    queryFn: ({ signal }) =>
      queryNativeRPC(client, (rpc) => rpc.catalogs.models({ ids: [] }, { signal })),
    select: (page) => page.providers,
    enabled: open && online,
    staleTime: 60_000,
  }).data;
  const tab = resolveTab(storedTab, providers, favorites.data);
  // Search spans every provider, so the tab only scopes an empty query.
  const scope = deferredSearch ? "" : tab;
  const catalog = useInfiniteQuery({
    queryKey: [MODEL_CATALOG_KEY, "list", scope, deferredSearch, scope === FAVORITES ? ids : null],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      queryNativeRPC(client, (rpc) =>
        rpc.catalogs.models(
          {
            ...(scope && scope !== FAVORITES ? { provider: scope } : {}),
            ...(scope === FAVORITES ? { ids } : {}),
            search: deferredSearch,
            cursor: pageParam,
          },
          { signal },
        ),
      ),
    getNextPageParam: (page) => page.nextCursor,
    enabled: open && online && (scope !== FAVORITES || favorites.isSuccess),
    // Switching tabs keeps the previous list until the next one arrives instead of blanking the popup.
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
  const selectedId = props.modelId ?? props.models?.[0]?.id;
  const selected = useQuery({
    queryKey: [MODEL_CATALOG_KEY, "selection", selectedId],
    queryFn: ({ signal }) =>
      queryNativeRPC(client, (rpc) =>
        rpc.catalogs.models({ ids: selectedId ? [selectedId] : [] }, { signal }),
      ),
    enabled: Boolean(selectedId) && online,
    staleTime: 60_000,
  });
  const favorite = useMutation({
    mutationFn: (input: { modelId: string; favorite: boolean }) =>
      queryNativeRPC(client, (rpc) => rpc.catalogs.favorite(input)),
    onMutate: async (input) => {
      await queries.cancelQueries({ queryKey: ["model-favorites"] });
      const previous = queries.getQueryData<string[]>(["model-favorites"]) ?? [];
      queries.setQueryData(
        ["model-favorites"],
        input.favorite
          ? [...new Set([...previous, input.modelId])]
          : previous.filter((id) => id !== input.modelId),
      );
      return previous;
    },
    onError: (_error, _input, previous) => queries.setQueryData(["model-favorites"], previous),
    onSuccess: (value) => queries.setQueryData(["model-favorites"], value),
  });
  const models = useMemo(
    () => catalog.data?.pages.flatMap((page) => page.models) ?? [],
    [catalog.data],
  );
  return (
    <ModelSelectorView
      {...props}
      models={models}
      modelId={selectedId}
      selected={selected.data?.models[0]}
      providers={providers ?? []}
      favorites={ids}
      filtered
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setSearch("");
      }}
      provider={tab}
      onProviderChange={(next) => {
        setStoredTab(next);
        storeTab(next);
      }}
      search={search}
      onSearchChange={setSearch}
      onFavorite={(id) => favorite.mutate({ modelId: id, favorite: !ids.includes(id) })}
      favoritePending={favorite.isPending}
      loadMore={
        catalog.hasNextPage ? () => void catalog.fetchNextPage({ cancelRefetch: false }) : undefined
      }
      loading={catalog.isPending || catalog.isFetchingNextPage}
      error={favorite.error?.message ?? catalog.error?.message}
    />
  );
}

export function ModelSelectorView({
  models,
  selected,
  providers,
  favorites,
  filtered,
  modelId,
  reasoning,
  disabled,
  onChange,
  open: controlledOpen,
  onOpenChange,
  provider: controlledProvider,
  onProviderChange,
  search: controlledSearch,
  onSearchChange,
  onFavorite,
  favoritePending,
  loadMore,
  loading,
  error,
}: Omit<Props, "models"> & {
  models: CatalogModelChoice[];
  selected?: CatalogModelChoice;
  providers: string[];
  favorites: string[];
  /** The caller already filtered models by tab and search. */
  filtered?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  provider?: string;
  onProviderChange?: (provider: string) => void;
  search?: string;
  onSearchChange?: (search: string) => void;
  onFavorite?: (id: string) => void;
  favoritePending?: boolean;
  loadMore?: () => void;
  loading?: boolean;
  error?: string;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const [localProvider, setLocalProvider] = useState(FAVORITES);
  const [localSearch, setLocalSearch] = useState("");
  const [legacyOpen, setLegacyOpen] = useState(false);
  const open = controlledOpen ?? localOpen;
  // A catalog refresh can reclassify a listed model. Rows focused since opening keep their group,
  // because moving one between groups remounts it and drops keyboard focus.
  const [focusedLegacy, setFocusedLegacy] = useState<ReadonlyMap<string, boolean>>(new Map());
  const isLegacy = (model: CatalogModelChoice) => focusedLegacy.get(model.id) ?? model.legacy;
  function setOpen(next: boolean) {
    if (next) setFocusedLegacy(new Map());
    (onOpenChange ?? setLocalOpen)(next);
  }
  const provider = controlledProvider ?? localProvider;
  const setProvider = onProviderChange ?? setLocalProvider;
  const search = controlledSearch ?? localSearch;
  const query = search.trim().toLowerCase();
  const current = selected ?? models.find((model) => model.id === modelId);
  const visible = filtered ? models : models.filter(matches);
  function matches(model: CatalogModelChoice) {
    if (query)
      return `${model.label} ${model.id} ${model.family ?? ""}`.toLowerCase().includes(query);
    if (provider === FAVORITES) return favorites.includes(model.id);
    return model.provider === provider;
  }
  const grouped = !query && provider !== FAVORITES;
  const regular = grouped ? visible.filter((model) => !isLegacy(model)) : visible;
  const legacy = grouped ? visible.filter(isLegacy) : [];
  function select(model: CatalogModelChoice) {
    onChange(model.id, model.defaultReasoning ?? "provider-default");
    setOpen(false);
  }
  function row(model: CatalogModelChoice) {
    const starred = favorites.includes(model.id);
    const active = model.id === current?.id;
    return (
      <div
        key={model.id}
        onFocus={() => {
          if (!focusedLegacy.has(model.id))
            setFocusedLegacy(new Map(focusedLegacy).set(model.id, model.legacy));
        }}
        className={`group/model flex items-center rounded-md ${active ? "bg-accent text-accent-foreground" : "hover:bg-accent/60"}`}
      >
        <button
          type="button"
          className="flex min-w-0 flex-1 flex-col gap-0.5 rounded-md px-2.5 py-1.5 text-left focus-visible:outline-2 focus-visible:outline-focus"
          onClick={() => select(model)}
          aria-pressed={active}
          title={
            model.alias
              ? `${model.alias} → ${model.provider}/${model.model}`
              : `${model.provider}/${model.model}`
          }
        >
          <span className="w-full truncate text-sm">{model.label}</span>
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <ProviderIcon provider={model.provider} className="size-3.5" />
            {providerName(model.provider)}
          </span>
        </button>
        <IconButton
          label={`${starred ? "Unfavorite" : "Favorite"} ${model.label}`}
          tooltip={starred ? "Unfavorite" : "Favorite"}
          disabled={!onFavorite || favoritePending}
          onClick={() => onFavorite?.(model.id)}
          className={`mr-1 shrink-0 ${starred ? "" : "opacity-0 group-hover/model:opacity-100 focus-visible:opacity-100"}`}
        >
          <Star className={`size-4 ${starred ? "fill-primary text-primary" : ""}`} />
        </IconButton>
      </div>
    );
  }
  function tabButton(id: string, label: string, icon: ReactNode) {
    const active = !query && provider === id;
    return (
      <IconButton
        key={id}
        label={label}
        tooltipSide="left"
        aria-pressed={active}
        className={`relative ${active ? "bg-accent text-foreground before:absolute before:top-1/2 before:-left-1 before:h-4 before:w-0.5 before:-translate-y-1/2 before:rounded-full before:bg-primary" : ""}`}
        onClick={() => setProvider(id)}
      >
        {icon}
      </IconButton>
    );
  }
  const efforts = current && current.reasoning.length > 1 ? current.reasoning : undefined;
  const effort = reasoning ?? current?.defaultReasoning ?? "provider-default";
  function chooseEffort(next: ModelReasoning) {
    if (!current) return;
    onChange(current.id, next);
    setOpen(false);
  }
  let empty = "No models";
  if (query) empty = "No matching models";
  else if (provider === FAVORITES) empty = "Star a model to pin it here";
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            id="composer-model"
            variant="ghost"
            size="sm"
            disabled={disabled}
            aria-label={`Response model: ${current?.label ?? modelId ?? "none"}${efforts ? `, ${effortLabel(effort)} reasoning` : ""}`}
            className="max-w-72 min-w-0 shrink gap-1.5 font-normal text-muted-foreground"
          />
        }
      >
        <ProviderTabIcon provider={current?.provider ?? ""} size="sm" />
        <span className="shrink-[999] truncate pl-1">{current?.label ?? modelId ?? "Model"}</span>
        {efforts ? (
          <span className="min-w-0 truncate text-muted-foreground/70">{effortLabel(effort)}</span>
        ) : null}
        <ChevronDown className="size-3 shrink-0" />
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side="top"
        className={`@container h-[min(26rem,70vh,var(--available-height))] max-w-[calc(100vw-2rem)] gap-0 p-0 ${efforts ? "w-[34rem] [@media(max-width:600px)]:w-96" : "w-96"}`}
      >
        <div className="flex h-full min-h-0 flex-col @lg:flex-row">
          <div className="flex min-h-0 flex-1">
            <nav
              aria-label="Model providers"
              className="flex w-11 shrink-0 flex-col items-center gap-1 overflow-y-auto border-r border-border/60 py-(--ui-inset-menu) [--ui-radius-icon-button:var(--ui-radius-menu-item)]"
            >
              {tabButton(FAVORITES, "Favorites", <Star className="size-4" />)}
              {providers.map((id) =>
                tabButton(id, providerName(id), <ProviderTabIcon provider={id} />),
              )}
            </nav>
            <div className="flex min-w-0 flex-1 flex-col">
              <label className="flex h-10 shrink-0 items-center gap-2 border-b border-border/60 px-3 text-muted-foreground">
                <Search className="size-4 shrink-0" />
                <input
                  aria-label="Search models"
                  placeholder="Search models…"
                  autoFocus
                  value={search}
                  onChange={(event) => (onSearchChange ?? setLocalSearch)(event.target.value)}
                  className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
                />
              </label>
              <div className="min-h-0 flex-1 overflow-y-auto p-1" aria-busy={loading}>
                {regular.map(row)}
                {legacy.length ? (
                  <>
                    <button
                      type="button"
                      className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left hover:bg-accent/60"
                      aria-expanded={legacyOpen}
                      onClick={() => setLegacyOpen(!legacyOpen)}
                    >
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="text-sm">Legacy models</span>
                        <span className="text-xs text-muted-foreground">
                          {legacy.length} {legacy.length === 1 ? "model" : "models"}
                        </span>
                      </span>
                      {legacyOpen ? (
                        <ChevronDown className="mr-2 size-4 text-muted-foreground" />
                      ) : (
                        <ChevronRight className="mr-2 size-4 text-muted-foreground" />
                      )}
                    </button>
                    {legacyOpen ? legacy.map(row) : null}
                  </>
                ) : null}
                {!visible.length && loading ? (
                  <SkeletonRows label="Loading models" rows={6} />
                ) : null}
                {!visible.length && !loading ? (
                  <p className="px-2.5 py-4 text-sm text-muted-foreground">{empty}</p>
                ) : null}
                {loadMore ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="w-full"
                    onClick={loadMore}
                    disabled={loading}
                  >
                    More
                  </Button>
                ) : null}
              </div>
              {error ? (
                <p role="alert" className="border-t border-border/60 px-3 py-2 text-xs text-danger">
                  {error}
                </p>
              ) : null}
            </div>
          </div>
          {efforts ? (
            <ReasoningOptions
              efforts={efforts}
              value={effort}
              defaultEffort={current?.defaultReasoning}
              model={current?.label}
              disabled={disabled}
              onChoose={chooseEffort}
            />
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** A column beside the model list in a wide popover, and one scrolling line under it in a narrow one. */
function ReasoningOptions(props: {
  efforts: ModelReasoning[];
  value: ModelReasoning;
  defaultEffort?: ModelReasoning;
  model?: string;
  disabled: boolean;
  onChoose: (effort: ModelReasoning) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState({ start: false, end: false });
  function measure() {
    const element = scroller.current;
    if (!element) return;
    // A wide popover lays the options out as a column, so there is nothing to scroll sideways.
    const start = element.scrollLeft > 1;
    const end = element.scrollLeft + element.clientWidth < element.scrollWidth - 1;
    setOverflow((current) =>
      current.start === start && current.end === end ? current : { start, end },
    );
  }
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    element
      .querySelector<HTMLElement>("[data-selected]")
      ?.scrollIntoView({ block: "nearest", inline: "center" });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  // A live catalog update can change the options without resizing the scroller.
  useLayoutEffect(measure, [props.efforts]);
  function page(direction: -1 | 1) {
    const element = scroller.current;
    if (!element) return;
    element.scrollBy({
      left: direction * element.clientWidth * 0.7,
      behavior: readMotionDuration() ? "smooth" : "auto",
    });
  }
  return (
    <section
      aria-label={props.model ? `Reasoning for ${props.model}` : "Reasoning"}
      className="flex shrink-0 items-center gap-1 border-t border-border/60 p-1 @lg:w-40 @lg:flex-col @lg:items-stretch @lg:overflow-y-auto @lg:border-t-0 @lg:border-l"
    >
      <Brain
        aria-hidden="true"
        className="mx-1.5 size-4 shrink-0 text-muted-foreground @lg:hidden"
      />
      <h3 className="hidden h-8 shrink-0 items-center px-2.5 text-xs text-muted-foreground @lg:flex">
        Reasoning
      </h3>
      <ScrollArrow side="start" hidden={!overflow.start} onClick={() => page(-1)} />
      <div
        ref={scroller}
        onScroll={measure}
        style={{ maskImage: edgeMask(overflow) }}
        className="flex min-w-0 flex-1 gap-1 overflow-x-auto [scrollbar-width:none] @lg:flex-none @lg:flex-col @lg:overflow-x-visible"
      >
        {props.efforts.map((effort) => {
          const active = effort === props.value;
          const isDefaultEffort = effort === props.defaultEffort && effort !== "provider-default";
          return (
            <Button
              key={effort}
              variant="ghost"
              disabled={props.disabled}
              aria-pressed={active}
              data-selected={active ? "" : undefined}
              onClick={() => props.onChoose(effort)}
              className="justify-start gap-2 rounded-md font-normal"
            >
              <span className="flex-1 text-left">{effortLabel(effort)}</span>
              {isDefaultEffort ? (
                <span className="hidden text-xs text-muted-foreground @lg:inline">Default</span>
              ) : null}
              {active ? <Check className="hidden @lg:block" /> : null}
            </Button>
          );
        })}
      </div>
      <ScrollArrow side="end" hidden={!overflow.end} onClick={() => page(1)} />
    </section>
  );
}

/** Fades whichever edge has hidden options; the popover is translucent, so an overlay would let them show through. */
function edgeMask(overflow: { start: boolean; end: boolean }) {
  if (!overflow.start && !overflow.end) return undefined;
  const start = overflow.start ? "transparent, black 1.5rem" : "black";
  const end = overflow.end ? "black calc(100% - 1.5rem), transparent" : "black";
  return `linear-gradient(to right, ${start}, ${end})`;
}

function ScrollArrow(props: { side: "start" | "end"; hidden: boolean; onClick: () => void }) {
  const start = props.side === "start";
  return (
    <IconButton
      label={start ? "Show earlier options" : "Show more options"}
      tooltip={start ? "Earlier" : "More"}
      // Keyboard users reach every option with Tab, which scrolls it into view.
      tabIndex={-1}
      aria-hidden={props.hidden}
      disabled={props.hidden}
      onClick={props.onClick}
      // Kept in the layout while hidden so the options don't shift when an arrow appears.
      className={`h-8 w-5 @lg:hidden ${props.hidden ? "invisible" : ""}`}
    >
      {start ? <ChevronLeft /> : <ChevronRight />}
    </IconButton>
  );
}
