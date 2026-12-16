import { useQuery } from "@tanstack/react-query";
import type { ConversationReference } from "@stanley2058/lilac-client-protocol";
import { referencePreviewOptions } from "../reference-pages";
import { useOptionalWorkspace } from "../workspace-context";
import { ConversationContext } from "./ConversationReference";
import { ExternalMessages } from "./ExternalMessages";
import { DisplayStreamContext } from "./message-services";
import { TimelineContext } from "./timeline-context";
import { SkeletonLines } from "./ui/skeleton";

function noop() {}
const noResource = () => "";

/** The messages around a reference, scrolled to the one it points at. */
export default function ReferencePreview({ target }: { target: ConversationReference }) {
  const workspace = useOptionalWorkspace();
  const read = useQuery(referencePreviewOptions(workspace?.client, target));
  if (read.isLoading) return <SkeletonLines label="Loading preview" lines={3} className="p-3" />;
  if (read.error || !read.data?.messageFound)
    return (
      <p className="px-3 pb-3 text-muted-foreground">
        {target.messageId && read.data ? "Message unavailable" : "Conversation unavailable"}
      </p>
    );
  return (
    // A badge inside a chat would otherwise lend that chat's identity to the previewed messages.
    <TimelineContext value={undefined}>
      <DisplayStreamContext value={undefined}>
        <ConversationContext value={target}>
          <ExternalMessages
            messages={read.data.messages}
            turns={read.data.turns}
            resourceUrl={workspace?.resourceUrl ?? noResource}
            loadDirection="start"
            padded={false}
            targetMessageId={read.data.anchorMessageId ?? target.messageId}
            hasMore={false}
            loading={false}
            onLoadMore={noop}
          />
        </ConversationContext>
      </DisplayStreamContext>
    </TimelineContext>
  );
}
