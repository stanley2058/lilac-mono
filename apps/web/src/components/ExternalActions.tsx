import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Link2, RefreshCw } from "lucide-react";
import { useWorkspace } from "../workspace-context";
import { externalReadOptions, useNativeOnline } from "../queries";
import { mergeExternalPage, type ExternalPage } from "../external-pages";
import { copyReferenceLink } from "./ConversationReference";
import { DropdownMenuItem } from "./ui/dropdown-menu";
import { RadialMenuItem } from "./ui/radial-menu";
import { attempt } from "./ui";
import { toast } from "./ui/toast";

function findReference(pages: ExternalPage[]) {
  for (const page of pages) {
    const reference = page.messages.find((message) => message.metadata?.reference)?.metadata
      ?.reference;
    if (reference) return { surface: reference.surface, sessionId: reference.sessionId };
  }
  return undefined;
}

export function useExternalView(
  threadId: string | undefined,
  { enabled = true }: { enabled?: boolean } = {},
) {
  const { client } = useWorkspace();
  const online = useNativeOnline(client);
  const read = useInfiniteQuery({
    ...externalReadOptions(client, threadId),
    enabled: enabled && online && !!threadId,
  });
  const view = read.data?.pages.reduce<ExternalPage | undefined>(
    (previous, page) => mergeExternalPage(previous, page, true),
    undefined,
  );
  const reference = read.data ? findReference(read.data.pages) : undefined;
  return { read, view, reference };
}

function useExternalActions(
  threadId: string,
  listed?: { sourceUrl?: string; surface: "discord" | "github" },
) {
  // Menus only read the cache: the open conversation owns this query, and a sidebar menu must not
  // download a conversation just because it opened.
  const { read, view, reference } = useExternalView(threadId, { enabled: false });
  const { client } = useWorkspace();
  const queries = useQueryClient();
  const thread = view?.thread ?? listed;
  return {
    sourceUrl: thread?.sourceUrl,
    surfaceName: thread?.surface === "discord" ? "Discord" : "GitHub",
    copyDisabled: !!view && !reference,
    copyLink: () => {
      if (reference) {
        copyReferenceLink(reference);
        return;
      }
      void attempt(
        async () => {
          const data = await queries.infiniteQuery(externalReadOptions(client, threadId));
          const target = findReference(data.pages);
          if (target) copyReferenceLink(target);
          else toast.add({ title: "Conversation unavailable", type: "error" });
        },
        () => toast.add({ title: "Conversation unavailable", type: "error" }),
      );
    },
    refreshing: read.isFetching,
    refresh: () => {
      void queries.invalidateQueries({
        queryKey: externalReadOptions(client, threadId).queryKey,
        exact: true,
      });
    },
  };
}

export function ExternalMenuItems({
  threadId,
  thread,
  open,
  Item = DropdownMenuItem,
}: {
  threadId: string;
  thread?: { sourceUrl?: string; surface: "discord" | "github" };
  /** Only the open conversation is loaded, so only it can refresh. */
  open: boolean;
  Item?: typeof DropdownMenuItem;
}) {
  const actions = useExternalActions(threadId, thread);
  return (
    <>
      {actions.sourceUrl ? (
        <Item
          className="text-inherit hover:no-underline"
          render={<a href={actions.sourceUrl} target="_blank" rel="noreferrer" />}
        >
          <ExternalLink />
          Open in {actions.surfaceName}
        </Item>
      ) : null}
      <Item disabled={actions.copyDisabled} onClick={actions.copyLink}>
        <Link2 />
        Copy conversation link
      </Item>
      <Item disabled={!open || actions.refreshing} onClick={actions.refresh}>
        <RefreshCw />
        Refresh
      </Item>
    </>
  );
}

/** Reuses directions from `FloatingChatMenu`: a view shows these or the Lilac conversation actions. */
export function ExternalRadialItems({ threadId }: { threadId: string }) {
  const actions = useExternalActions(threadId);
  return (
    <>
      {actions.sourceUrl ? (
        <RadialMenuItem
          direction="up-right"
          label={`Open in ${actions.surfaceName}`}
          caption={actions.surfaceName}
          icon={<ExternalLink />}
          render={<a href={actions.sourceUrl} target="_blank" rel="noreferrer" />}
        />
      ) : null}
      <RadialMenuItem
        direction="down-right"
        label="Copy conversation link"
        caption="Copy link"
        icon={<Link2 />}
        disabled={actions.copyDisabled}
        onClick={actions.copyLink}
      />
      <RadialMenuItem
        direction="up-left"
        label="Refresh"
        icon={<RefreshCw />}
        disabled={actions.refreshing}
        onClick={actions.refresh}
      />
    </>
  );
}
