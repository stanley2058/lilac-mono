import {
  infiniteQueryOptions,
  queryOptions,
  type InfiniteData,
  type QueryClient,
} from "@tanstack/react-query";
import type { ClientEvent, NativeClient } from "@stanley2058/lilac-client";
import type {
  NativeRpcOutputs,
  NativeThread,
  SidebarSection,
} from "@stanley2058/lilac-client-protocol";
import { sidebarSections } from "./sidebar-order";
import type { ThreadMetadataStore } from "./thread-metadata-store";

export function sidebarOptions(
  client: NativeClient,
  section: SidebarSection,
  online: boolean,
  store: ThreadMetadataStore,
) {
  return infiniteQueryOptions({
    queryKey: ["sidebar", section],
    enabled: online,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      const before = store.getState().threads;
      const page = await client.rpc!.sidebar.list(
        { section, cursor: pageParam, limit: 100 },
        { signal },
      );
      if (signal.aborted) return page;
      const { threads, put } = store.getState();
      // Read receipts can change while the page is in flight without a new revision.
      // On a tie, preserve any live update that arrived since this request started.
      const fresh =
        threads === before
          ? page.items
          : page.items.filter((item) => {
              const current = threads.get(item.id);
              return (
                current === before.get(item.id) || (current && item.revision > current.revision)
              );
            });
      put(fresh);
      return page;
    },
    getNextPageParam: (page) => page.nextCursor,
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
  });
}
export function settledCountOptions(client: NativeClient, online: boolean) {
  return queryOptions({
    queryKey: ["sidebar", "settled", "count"],
    enabled: online,
    queryFn: ({ signal }) => client.rpc!.sidebar.list({ section: "settled", limit: 0 }, { signal }),
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
  });
}
export function sidebarPreferencesOptions(client: NativeClient, online: boolean) {
  return queryOptions({
    queryKey: ["sidebar-preferences"],
    enabled: online,
    queryFn: ({ signal }) => client.rpc!.sidebar.preferences({}, { signal }),
  });
}
export async function refreshSidebar(queries: QueryClient) {
  await queries.cancelQueries({ queryKey: ["sidebar"] });
  await queries.invalidateQueries({ queryKey: ["sidebar"] });
}

function membershipMayChange(queries: QueryClient, thread: NativeThread) {
  if (thread.archived) return true;
  // A collapsed Settled list can still contain a row that a newer page shows as active.
  // Use the same page precedence as sidebarSnapshot.
  let newest = -1;
  let refresh = true;
  for (const section of sidebarSections) {
    const snapshot = queries.getQueryState<InfiniteData<NativeRpcOutputs["sidebar"]["list"]>>([
      "sidebar",
      section,
    ]);
    if (!snapshot?.data || snapshot.dataUpdatedAt <= newest) continue;
    for (const page of snapshot.data.pages) {
      const listed = page.items.find((item) => item.id === thread.id);
      if (!listed) continue;
      newest = snapshot.dataUpdatedAt;
      refresh = section === "settled" && thread.updatedAt > listed.updatedAt;
      break;
    }
  }
  return refresh;
}

export function createSidebarListener(queries: QueryClient) {
  let refreshing: NativeThread | undefined;
  return (event: ClientEvent) => {
    if (event.kind === "bootstrap" || event.kind === "removed") {
      refreshing = undefined;
      return refreshSidebar(queries);
    }
    if (event.kind !== "thread" || event.thread.kind === "dm") return;
    const { thread } = event;
    // The open thread and the catalog can report the same revision. Restarting the
    // request for its second report would discard a page that already covers it.
    if (refreshing?.id === thread.id && refreshing.revision === thread.revision) return;
    if (!membershipMayChange(queries, thread)) return;
    refreshing = thread;
    return refreshSidebar(queries).finally(() => {
      if (refreshing === thread) refreshing = undefined;
    });
  };
}
