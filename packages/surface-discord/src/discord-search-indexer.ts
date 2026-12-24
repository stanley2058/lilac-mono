import { captureError } from "@stanley2058/lilac-utils/error-capture";
import { createLogger, type CoreConfig } from "@stanley2058/lilac-utils";
import { Result } from "better-result";

import type { ThreadMaterializer } from "@stanley2058/lilac-conversation-memory/thread-materializer";
import { classifyConversationThreadMessageUpdate } from "@stanley2058/lilac-conversation-memory/thread-store";
import type { SurfaceAdapterEventSource } from "@stanley2058/lilac-surface-contracts/adapter";
import type { AdapterEvent } from "@stanley2058/lilac-surface-contracts/events";
import type { DiscordSearchService } from "@stanley2058/lilac-discord-store/discord-search-store";

type DiscordSearchIndexerService = Pick<
  DiscordSearchService,
  "onMessageCreated" | "onMessageUpdated" | "onMessageDeleted"
>;

export async function startDiscordSearchIndexer(params: {
  eventSource: SurfaceAdapterEventSource;
  search: DiscordSearchIndexerService;
  getConfig: () => Promise<CoreConfig>;
  materializer?: Pick<ThreadMaterializer, "markDirty">;
}) {
  const logger = createLogger({
    module: "surface:discord-search-indexer",
  });

  const handleEvent = async (evt: AdapterEvent): Promise<void> => {
    if (evt.platform !== "discord") return;

    switch (evt.type) {
      case "adapter.message.created": {
        await params.search.onMessageCreated(evt.message);
        params.materializer?.markDirty({
          channelId: evt.message.session.channelId,
          kind: "topology",
        });
        return;
      }
      case "adapter.message.updated": {
        const mutation = params.search.onMessageUpdated(evt.message);
        if (!mutation?.changed || !mutation.after) return;

        const kind = classifyConversationThreadMessageUpdate(
          mutation.before,
          mutation.after,
          await params.getConfig(),
        );
        if (kind === "topology") {
          params.materializer?.markDirty({
            channelId: evt.message.session.channelId,
            kind,
          });
        } else if (kind === "content") {
          params.materializer?.markDirty({
            channelId: evt.message.session.channelId,
            messageId: evt.message.ref.messageId,
            kind,
          });
        }
        return;
      }
      case "adapter.message.deleted": {
        params.search.onMessageDeleted({
          platform: evt.platform,
          channelId: evt.session.channelId,
          messageId: evt.messageRef.messageId,
        });
        params.materializer?.markDirty({
          channelId: evt.session.channelId,
          kind: "topology",
        });
        return;
      }
      case "adapter.reaction.added":
      case "adapter.reaction.removed": {
        return;
      }
      case "adapter.request.cancel": {
        return;
      }
      case "adapter.command.invoked": {
        return;
      }
      case "adapter.action.invoked": {
        return;
      }
      default: {
        const _exhaustive: never = evt;
        return _exhaustive;
      }
    }
  };

  const inFlight = new Set<Promise<void>>();
  const subscription = await params.eventSource.subscribe((evt) => {
    let task: Promise<void>;
    task = observeEvent().finally(() => inFlight.delete(task));
    inFlight.add(task);
    return task;

    async function observeEvent(): Promise<void> {
      const handled = await Result.tryPromise({
        try: () => handleEvent(evt),
        catch: captureError,
      });
      handled.match({
        ok: () => undefined,
        err: ({ cause }) => logger.error("discord search indexer handler failed", cause),
      });
    }
  });

  return {
    async stop() {
      await subscription.stop();
      await Promise.allSettled(inFlight);
    },
  };
}
