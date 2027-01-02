import { Result } from "better-result";

import type { MsgRef, SurfaceMessage } from "@stanley2058/lilac-surface-contracts/types";

import type {
  SurfaceAdapter,
  SurfaceOperationResult,
} from "@stanley2058/lilac-surface-contracts/adapter";
import { projectDiscordMessage } from "@stanley2058/lilac-discord-store/discord-message-projection";
export { getForwardSnapshotTextFromRaw } from "@stanley2058/lilac-discord-store/discord-message-projection";

import { splitByDiscordWindowOldestToNewest } from "@stanley2058/lilac-discord-store/merge-window";

import { compareMessagePosition } from "../discord-message-position";
import { mapWithConcurrency } from "../map-with-concurrency";
import type { MergedChunk, ReplyChainMessage } from "./types";

const DEFAULT_MENTION_BLOCK_LIMIT = 50;

export type ResolveDiscordMessagesByRefs = (
  refs: readonly MsgRef[],
) => Promise<SurfaceOperationResult<SurfaceMessage[]>>;

export function toReplyChainMessage(
  msg: SurfaceMessage,
  opts?: {
    overrideText?: string;
    authorNameFallback?: string;
  },
): ReplyChainMessage {
  const projection = projectDiscordMessage(msg);
  const isChat = projection.isChat;
  let text = opts?.overrideText;
  if (text === undefined) {
    text = msg.text.trim().length > 0 ? msg.text : (projection.forwardSnapshotText ?? msg.text);
  }

  return {
    messageId: msg.ref.messageId,
    authorId: msg.userId,
    authorName: msg.userName ?? opts?.authorNameFallback ?? `user_${msg.userId}`,
    ts: msg.ts,
    text,
    attachments: projection.attachments,
    ...(isChat === undefined ? {} : { isChat }),
    ...(projection.relay ? { relay: projection.relay } : {}),
    replyReference: projection.replyReference ?? {},
  };
}

function dedupeByMessageId(list: readonly ReplyChainMessage[]): ReplyChainMessage[] {
  const out: ReplyChainMessage[] = [];
  const seen = new Set<string>();
  for (const m of list) {
    if (seen.has(m.messageId)) continue;
    seen.add(m.messageId);
    out.push(m);
  }
  return out;
}

async function readMessagesByRefs(input: {
  adapter: SurfaceAdapter;
  refs: readonly MsgRef[];
  resolveMessagesByRefs?: ResolveDiscordMessagesByRefs;
}): Promise<SurfaceOperationResult<SurfaceMessage[]>> {
  const { adapter, refs } = input;
  if (refs.length === 0) return Result.ok([]);
  if (input.resolveMessagesByRefs) return input.resolveMessagesByRefs(refs);

  const pairs = await mapWithConcurrency({
    items: refs,
    concurrency: 8,
    run: async (ref) => {
      return { ref, msg: await adapter.readMsg(ref) };
    },
  });

  return Result.all(pairs.map((pair) => pair.msg)).map((messages) => {
    const byKey = new Map<string, SurfaceMessage>();
    for (const msg of messages) {
      if (!msg) continue;
      const key = `${msg.ref.channelId}:${msg.ref.messageId}`;
      byKey.set(key, msg);
    }

    const out: SurfaceMessage[] = [];
    for (const ref of refs) {
      const key = `${ref.channelId}:${ref.messageId}`;
      const msg = byKey.get(key);
      if (msg) out.push(msg);
    }
    return out;
  });
}

export async function resolveMergeBlockEndingAt(
  adapter: SurfaceAdapter,
  triggerMsg: SurfaceMessage,
  opts?: {
    limit?: number;
    resolveMessagesByRefs?: ResolveDiscordMessagesByRefs;
  },
): Promise<SurfaceOperationResult<SurfaceMessage[]>> {
  const limit = opts?.limit ?? DEFAULT_MENTION_BLOCK_LIMIT;

  const planned = await adapter.planMergeBlockEndingAt(triggerMsg.ref, { lookbackLimit: limit });
  const plannedRefs = planned.unwrapOr([]);
  if (plannedRefs.length > 0) {
    const refs = plannedRefs.filter((r) => r.channelId === triggerMsg.ref.channelId);
    if (refs.length > 0) {
      const listed = await readMessagesByRefs({
        adapter,
        refs,
        resolveMessagesByRefs: opts?.resolveMessagesByRefs,
      });
      if (listed.isErr()) return listed;
      const list = listed.value;

      const plannedRefKeys = new Set(refs.map((r) => `${r.channelId}:${r.messageId}`));
      const resolvedRefKeys = new Set(list.map((m) => `${m.ref.channelId}:${m.ref.messageId}`));
      const allResolved =
        plannedRefKeys.size === resolvedRefKeys.size &&
        [...plannedRefKeys].every((key) => resolvedRefKeys.has(key));

      if (!list.some((m) => m.ref.messageId === triggerMsg.ref.messageId)) {
        list.push(triggerMsg);
      }

      list.sort((a, b) =>
        compareMessagePosition(
          { ts: a.ts, messageId: a.ref.messageId },
          { ts: b.ts, messageId: b.ref.messageId },
        ),
      );

      if (allResolved && list.length > 0) {
        // After a restart the cached block can miss a bot post between a reply and a mention.
        if (list.length === 1) return Result.ok(list);
        const reply = await findEarliestEffectiveReplyAnchor(adapter, list);
        if (!reply || reply.ref.messageId === triggerMsg.ref.messageId) return Result.ok(list);
        const previous = await adapter.listMsg(triggerMsg.session, {
          beforeMessageId: triggerMsg.ref.messageId,
          limit: list.length - 1,
        });
        if (previous.isErr()) return previous;
        const before = new Set(previous.value.map(({ ref }) => ref.messageId));
        const consecutive = list.slice(0, -1).every(({ ref }) => before.has(ref.messageId));
        if (consecutive) return Result.ok(list);
        return Result.ok([triggerMsg]);
      }
    }
  }

  const context = await adapter.getReplyContext(triggerMsg.ref, { limit });
  const ctx = context.unwrapOr([triggerMsg]);

  const list = ctx.length > 0 ? ctx.slice() : [triggerMsg];

  if (!list.some((m) => m.ref.messageId === triggerMsg.ref.messageId)) {
    list.push(triggerMsg);
  }

  list.sort((a, b) => a.ts - b.ts);

  const triggerIndex = list.findIndex((m) => m.ref.messageId === triggerMsg.ref.messageId);
  if (triggerIndex < 0) return Result.ok([triggerMsg]);

  const authorId = triggerMsg.userId;
  // A relay is its own turn even when its linked user wrote the messages around it.
  const isRelay = (message: SurfaceMessage) => projectDiscordMessage(message).relay !== undefined;
  if (isRelay(triggerMsg)) return Result.ok([triggerMsg]);

  let runStart = triggerIndex;
  for (let i = triggerIndex - 1; i >= 0; i--) {
    const prev = list[i]!;
    if (prev.userId !== authorId || isRelay(prev)) break;
    runStart = i;
  }

  const run = list.slice(runStart, triggerIndex + 1);
  const groups = splitByDiscordWindowOldestToNewest(
    run.map((m) => ({
      message: m,
      authorId: m.userId,
      ts: m.ts,
      hardBreakBefore: typeof toReplyChainMessage(m).replyReference.messageId === "string",
    })),
  );
  const groupEndingAtTrigger = groups[groups.length - 1] ?? [];
  return Result.ok(groupEndingAtTrigger.map((m) => m.message));
}

function findEarliestReplyAnchor(block: readonly SurfaceMessage[]): SurfaceMessage | null {
  for (const m of block) {
    const ref = projectDiscordMessage(m).replyReference;
    if (ref?.messageId) return m;
  }
  return null;
}

export async function findEarliestEffectiveReplyAnchor(
  adapter: SurfaceAdapter,
  block: readonly SurfaceMessage[],
): Promise<SurfaceMessage | null> {
  const directAnchor = findEarliestReplyAnchor(block);
  if (directAnchor) return directAnchor;

  const planned = await mapWithConcurrency({
    items: block,
    concurrency: 8,
    run: async (message) => {
      const result = await adapter.planReplyChain(message.ref);
      return result.map((refs) => refs.length > 1).unwrapOr(false);
    },
  });
  return block.find((_, index) => planned[index]) ?? null;
}

export async function fetchReplyChainFrom(
  adapter: SurfaceAdapter,
  opts: {
    platform: "discord";
    botUserId: string;
    botName: string;
    trigger: { type: "mention" | "reply"; msgRef: MsgRef };
    startMsgRef: MsgRef;
    /** Counts merged Discord UI groups. */
    maxDepth?: number;
    resolveMessagesByRefs?: ResolveDiscordMessagesByRefs;
  },
): Promise<SurfaceOperationResult<ReplyChainMessage[]>> {
  const maxGroupCount = opts.maxDepth ?? 20;

  const planned = await adapter.planReplyChain(opts.startMsgRef, { maxDepth: maxGroupCount });
  const plannedRefs = planned.unwrapOr([]);
  if (plannedRefs.length > 0) {
    const inSessionRefs: MsgRef[] = [];
    for (const ref of plannedRefs) {
      if (ref.channelId !== opts.trigger.msgRef.channelId) break;
      inSessionRefs.push(ref);
    }

    if (inSessionRefs.length > 0) {
      const groups = await mapWithConcurrency({
        items: inSessionRefs,
        concurrency: 4,
        run: async (cursorRef) => {
          const plannedBlock = await adapter.planMergeBlockEndingAt(cursorRef, {
            lookbackLimit: DEFAULT_MENTION_BLOCK_LIMIT,
          });
          const blockRefs = plannedBlock.unwrapOr([cursorRef]);

          const inChannelBlockRefs = blockRefs.filter(
            (ref) => ref.channelId === opts.trigger.msgRef.channelId,
          );

          const refsToRead = inChannelBlockRefs.length > 0 ? inChannelBlockRefs : [cursorRef];

          const messages = await readMessagesByRefs({
            adapter,
            refs: refsToRead,
            resolveMessagesByRefs: opts.resolveMessagesByRefs,
          });
          if (messages.isErr()) return messages;
          const messageValues = messages.value;
          const plannedRefKeys = new Set(refsToRead.map((r) => `${r.channelId}:${r.messageId}`));
          const resolvedRefKeys = new Set(
            messageValues.map((m) => `${m.ref.channelId}:${m.ref.messageId}`),
          );
          const allResolved =
            plannedRefKeys.size === resolvedRefKeys.size &&
            [...plannedRefKeys].every((key) => resolvedRefKeys.has(key));

          if (allResolved && messageValues.length > 0) return messages;
          const cursorResult = opts.resolveMessagesByRefs
            ? await opts
                .resolveMessagesByRefs([cursorRef])
                .then((resolved) => resolved.map((messages) => messages[0] ?? null))
            : await adapter.readMsg(cursorRef);
          if (cursorResult.isErr()) return Result.err(cursorResult.error);
          const cursor = cursorResult.value;
          if (!cursor) return Result.ok([]);
          return resolveMergeBlockEndingAt(adapter, cursor, {
            resolveMessagesByRefs: opts.resolveMessagesByRefs,
          });
        },
      });

      const resolvedGroups = Result.all(groups);
      if (resolvedGroups.isErr()) return Result.err(resolvedGroups.error);
      const flattened = resolvedGroups.value.flat();
      if (flattened.length > 0) {
        return Result.ok(dedupeByMessageId(flattened.map((m) => toReplyChainMessage(m))));
      }
    }
  }

  const groupsNewestToOldest: ReplyChainMessage[][] = [];
  const seenMessageIds = new Set<string>();
  const finish = (): SurfaceOperationResult<ReplyChainMessage[]> =>
    Result.ok(dedupeByMessageId(groupsNewestToOldest.slice().reverse().flat()));
  const walk = async (
    cursor: SurfaceMessage,
    depth: number,
  ): Promise<SurfaceOperationResult<ReplyChainMessage[]>> => {
    if (depth >= maxGroupCount || seenMessageIds.has(cursor.ref.messageId)) return finish();
    const groupResult = await resolveMergeBlockEndingAt(adapter, cursor, {
      resolveMessagesByRefs: opts.resolveMessagesByRefs,
    });
    if (groupResult.isErr()) return Result.err(groupResult.error);
    const group = groupResult.value;
    const first = group[0];
    if (!first) return finish();
    for (const message of group) seenMessageIds.add(message.ref.messageId);
    groupsNewestToOldest.push(group.map((message) => toReplyChainMessage(message)));

    const ref = toReplyChainMessage(first).replyReference;
    if (!ref.messageId) return finish();
    if (ref.channelId && ref.channelId !== opts.trigger.msgRef.channelId) return finish();

    const nextRef = {
      platform: opts.platform,
      channelId: opts.trigger.msgRef.channelId,
      messageId: ref.messageId,
    } as const;
    const next = opts.resolveMessagesByRefs
      ? await opts
          .resolveMessagesByRefs([nextRef])
          .then((resolved) => resolved.map((messages) => messages[0] ?? null))
      : await adapter.readMsg(nextRef);
    if (next.isErr()) {
      return Result.err(next.error);
    }
    return next.value ? walk(next.value, depth + 1) : Promise.resolve(finish());
  };

  const start = opts.resolveMessagesByRefs
    ? await opts
        .resolveMessagesByRefs([opts.startMsgRef])
        .then((resolved) => resolved.map((messages) => messages[0] ?? null))
    : await adapter.readMsg(opts.startMsgRef);
  if (start.isErr()) {
    return Result.err(start.error);
  }
  return start.value ? walk(start.value, 0) : Promise.resolve(Result.ok([]));
}

export async function fetchMentionThreadContext(
  adapter: SurfaceAdapter,
  params: {
    platform: "discord";
    botUserId: string;
    botName: string;
    triggerMsg: SurfaceMessage;
    maxDepth?: number;
    resolveMessagesByRefs?: ResolveDiscordMessagesByRefs;
  },
): Promise<SurfaceOperationResult<ReplyChainMessage[]>> {
  const blockResult = await resolveMergeBlockEndingAt(adapter, params.triggerMsg, {
    resolveMessagesByRefs: params.resolveMessagesByRefs,
  });
  if (blockResult.isErr()) return Result.err(blockResult.error);
  const block = blockResult.value;
  const anchor = await findEarliestEffectiveReplyAnchor(adapter, block);
  const startMsgRef = anchor?.ref ?? params.triggerMsg.ref;
  const chainResult = await fetchReplyChainFrom(adapter, {
    platform: params.platform,
    botUserId: params.botUserId,
    botName: params.botName,
    trigger: { type: "mention", msgRef: params.triggerMsg.ref },
    startMsgRef,
    maxDepth: params.maxDepth,
    resolveMessagesByRefs: params.resolveMessagesByRefs,
  });
  if (chainResult.isErr()) return Result.err(chainResult.error);
  const blockMessages = block.map((message) => toReplyChainMessage(message));
  const combined = dedupeByMessageId([...chainResult.value, ...blockMessages]);
  return Result.ok(combined.sort(compareMessagePosition));
}

export function mergeChainByDiscordWindow(
  chainOldestToNewest: readonly ReplyChainMessage[],
  hardBreakBeforeMessageIds: ReadonlySet<string> = new Set(),
): MergedChunk[] {
  if (chainOldestToNewest.length === 0) return [];

  const groups = splitByDiscordWindowOldestToNewest(
    chainOldestToNewest.map((m, index) => ({
      message: m,
      authorId: m.authorId,
      ts: m.ts,
      hardBreakBefore:
        typeof m.replyReference.messageId === "string" ||
        hardBreakBeforeMessageIds.has(m.messageId) ||
        m.relay !== undefined ||
        chainOldestToNewest[index - 1]?.relay !== undefined,
    })),
  );

  return groups.map((group) => {
    const messages = group.map((m) => m.message);
    const first = messages[0]!;
    const last = messages[messages.length - 1]!;

    return {
      messageIds: messages.map((m) => m.messageId),
      authorId: first.authorId,
      authorName: first.authorName,
      tsStart: first.ts,
      tsEnd: last.ts,
      text: messages.map((m) => m.text).join("\n\n"),
      attachments: messages.flatMap((m) => m.attachments),
    };
  });
}
