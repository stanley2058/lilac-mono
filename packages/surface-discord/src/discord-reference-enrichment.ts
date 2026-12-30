import { Result, type Result as ResultType } from "better-result";

import type { SurfaceAdapter } from "@stanley2058/lilac-surface-contracts/adapter";
import type { SurfaceMessage } from "@stanley2058/lilac-surface-contracts/types";
import type { DiscordChannelScope } from "@stanley2058/lilac-surface-contracts/discord/discord-allowlist";
import { projectDiscordMessage } from "@stanley2058/lilac-discord-store/discord-message-projection";
import {
  DISCORD_REFERENCE_TYPE_DEFAULT,
  DISCORD_REFERENCE_TYPE_FORWARD,
} from "@stanley2058/lilac-discord-store/discord-raw-normalizer";
import { mapWithConcurrency } from "./map-with-concurrency";

export function surfaceMessageKey(msg: SurfaceMessage): string {
  return `${msg.ref.channelId}:${msg.ref.messageId}`;
}

function isDiscordThreadStarterMessage(
  meta: { typeId?: number; typeName?: string } | null,
): boolean {
  return meta?.typeId === 21 || meta?.typeName === "ThreadStarterMessage";
}

export async function resolveDiscordReferencedMessage<E>(input: {
  adapter: SurfaceAdapter;
  allowChannel: (channel: DiscordChannelScope) => ResultType<boolean, E>;
  message: SurfaceMessage;
  alreadyFetchedByKey?: Map<string, SurfaceMessage>;
  fetchedReferenceByKey?: Map<string, Promise<SurfaceMessage | null>>;
}): Promise<ResultType<SurfaceMessage | null, E>> {
  return Result.gen(async function* () {
    const msg = input.message;
    if (msg.session.platform !== "discord") return Result.ok(null);

    const projection = projectDiscordMessage(msg);
    const ref = projection.reference;
    if (!ref?.messageId) return Result.ok(null);

    const referenceType = ref.type ?? DISCORD_REFERENCE_TYPE_DEFAULT;
    if (referenceType === DISCORD_REFERENCE_TYPE_FORWARD) return Result.ok(null);

    const meta = projection.typeMeta;
    const refChannelId = ref.channelId ?? msg.session.channelId;
    const isSameSession = refChannelId === msg.session.channelId;
    const isThreadStarterParentReference =
      isDiscordThreadStarterMessage(meta) &&
      typeof msg.session.parentChannelId === "string" &&
      refChannelId === msg.session.parentChannelId;

    if (!isSameSession && !isThreadStarterParentReference) return Result.ok(null);

    const targetAllowed = yield* input.allowChannel({
      channelId: refChannelId,
      guildId: ref.guildId ?? msg.session.guildId,
      ...(isSameSession ? { parentChannelId: msg.session.parentChannelId } : {}),
    });
    if (!targetAllowed) return Result.ok(null);

    const targetKey = `${refChannelId}:${ref.messageId}`;
    const alreadyFetched = input.alreadyFetchedByKey?.get(targetKey);
    if (alreadyFetched) return Result.ok(alreadyFetched);

    let referencedPromise = input.fetchedReferenceByKey?.get(targetKey);
    if (!referencedPromise) {
      referencedPromise = input.adapter
        .readMsg({
          platform: "discord",
          channelId: refChannelId,
          messageId: ref.messageId,
        })
        .then((result) => result.unwrapOr(null));
      input.fetchedReferenceByKey?.set(targetKey, referencedPromise);
    }

    const referenced = await referencedPromise;
    if (!referenced || referenced.session.platform !== "discord") return Result.ok(null);

    const referencedAllowed = yield* input.allowChannel({
      channelId: referenced.session.channelId,
      guildId: referenced.session.guildId,
      parentChannelId: referenced.session.parentChannelId,
    });
    return Result.ok(referencedAllowed ? referenced : null);
  });
}

/**
 * Discord keeps the message a thread was opened on in the parent channel and puts an empty
 * placeholder in the thread. This returns that message for a placeholder, and any other message
 * unchanged.
 */
export async function resolveDiscordThreadStarter<E>(input: {
  adapter: SurfaceAdapter;
  allowChannel: (channel: DiscordChannelScope) => ResultType<boolean, E>;
  message: SurfaceMessage;
}): Promise<ResultType<SurfaceMessage, E>> {
  const { message } = input;
  if (!isDiscordThreadStarterMessage(projectDiscordMessage(message).typeMeta))
    return Result.ok(message);
  const opening = await resolveDiscordReferencedMessage(input);
  return opening.map((found) => found ?? message);
}

export async function resolveDiscordReferencedMessages<E>(input: {
  adapter: SurfaceAdapter;
  allowChannel: (channel: DiscordChannelScope) => ResultType<boolean, E>;
  messages: readonly SurfaceMessage[];
}): Promise<ResultType<Map<string, SurfaceMessage>, E>> {
  const out = new Map<string, SurfaceMessage>();
  const alreadyFetchedByKey = new Map<string, SurfaceMessage>();
  const fetchedReferenceByKey = new Map<string, Promise<SurfaceMessage | null>>();

  for (const message of input.messages) {
    alreadyFetchedByKey.set(surfaceMessageKey(message), message);
  }

  const resolved = await mapWithConcurrency({
    items: input.messages,
    concurrency: 8,
    run: async (message) => {
      return (
        await resolveDiscordReferencedMessage({
          adapter: input.adapter,
          allowChannel: input.allowChannel,
          message,
          alreadyFetchedByKey,
          fetchedReferenceByKey,
        })
      ).map((referenced) => {
        if (referenced) out.set(surfaceMessageKey(message), referenced);
      });
    },
  });

  return Result.all(resolved).map(() => out);
}
