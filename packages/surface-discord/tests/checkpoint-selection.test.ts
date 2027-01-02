import { describe, expect, it } from "bun:test";
import { Result } from "better-result";

import type {
  TranscriptSnapshot,
  TranscriptStore,
} from "@stanley2058/lilac-transcript/transcript-store";
import {
  resolveSurfaceSnapshots,
  selectNewestReachableCheckpoint,
} from "../src/request-composition/checkpoint-selection";

type ChainItem = { messageId: string; authorId: string };

function checkpoint(
  requestId: string,
  text: string,
  promptMessageIds: string[] = [],
): TranscriptSnapshot {
  return {
    requestId,
    sessionId: "chan",
    requestClient: "discord",
    createdTs: 0,
    updatedTs: 0,
    messages: [{ role: "user", content: text }],
    contextMeta: { type: "compaction", formatVersion: 1 },
    promptComposedTs: 0,
    promptMessageIds,
  };
}

function storeFor(snapshots: Record<string, TranscriptSnapshot | undefined>): TranscriptStore {
  return {
    saveRequestTranscript() {
      return Result.ok(undefined);
    },
    linkSurfaceMessagesToRequest() {},
    getTranscriptBySurfaceMessage(input) {
      return Result.ok(snapshots[input.messageId] ?? null);
    },
    close() {},
  };
}

const meta = (messageId: string): string =>
  `<LILAC_META:v1>{"platform":"discord","message_id":"${messageId}"}</LILAC_META:v1>\nsaid ${messageId}`;

function select(
  chain: ChainItem[],
  snapshots: Record<string, TranscriptSnapshot | undefined>,
  more: { currentMessageIds?: string[]; endedTurn?: TranscriptSnapshot } = {},
) {
  return selectNewestReachableCheckpoint({
    chainOldestToNewest: chain,
    snapshots: resolveSurfaceSnapshots({
      messageIds: chain.flatMap(({ authorId, messageId }) =>
        authorId === "bot" ? [messageId] : [],
      ),
      platform: "discord",
      channelId: "chan",
      transcriptStore: storeFor(snapshots),
    }).unwrap(),
    currentRequestId: "current",
    currentMessageIds: new Set(more.currentMessageIds),
    endedTurn: more.endedTurn,
    getMessageId: (item) => item.messageId,
  });
}

describe("selectNewestReachableCheckpoint", () => {
  it("uses the newest checkpoint and appends only descendants", () => {
    const older = checkpoint("older", "OLDER_CHECKPOINT");
    const newer = checkpoint("newer", "NEWER_CHECKPOINT", ["u1", "old", "u2"]);
    const result = select(
      [
        { messageId: "u1", authorId: "user" },
        { messageId: "old", authorId: "bot" },
        { messageId: "u2", authorId: "user" },
        { messageId: "new", authorId: "bot" },
        { messageId: "u3", authorId: "user" },
      ],
      { old: older, new: newer },
    );

    expect(result.checkpoint?.requestId).toBe("newer");
    expect(result.checkpointMessages).toEqual(newer.messages);
    expect(result.descendants).toEqual([{ messageId: "u3", authorId: "user" }]);
  });

  it("treats every split output for one request as one inclusive frontier", () => {
    const split = checkpoint("split", "SPLIT_CHECKPOINT");
    const result = select(
      [
        { messageId: "chunk1", authorId: "bot" },
        { messageId: "chunk2", authorId: "bot" },
        { messageId: "after", authorId: "user" },
      ],
      { chunk1: split, chunk2: split },
    );

    expect(result.descendants).toEqual([{ messageId: "after", authorId: "user" }]);
  });

  it("keeps raw history when no reachable mapped checkpoint exists", () => {
    const chain = [
      { messageId: "assistant", authorId: "bot" },
      { messageId: "user", authorId: "user" },
    ];
    const ordinary: TranscriptSnapshot = {
      ...checkpoint("ordinary", "ordinary"),
      contextMeta: undefined,
    };

    const result = select(chain, { assistant: ordinary });
    expect(result.checkpoint).toBeNull();
    expect(result.descendants).toEqual(chain);
    expect(result.checkpointMessages).toEqual([]);
  });

  it("keeps the messages above its answer that are newer than what the checkpoint has", () => {
    const result = select(
      [
        { messageId: "10", authorId: "user" },
        { messageId: "11", authorId: "bot" },
        { messageId: "20", authorId: "user" },
        { messageId: "21", authorId: "bot" },
        { messageId: "30", authorId: "bot" },
        { messageId: "40", authorId: "user" },
      ],
      { "30": checkpoint("compacted", meta("10")) },
      { currentMessageIds: ["40"] },
    );

    expect(result.descendants.map(({ messageId }) => messageId)).toEqual(["11", "20", "21", "40"]);
  });

  it("leaves out the answers that the prompt of the checkpoint had", () => {
    const turn = (requestId: string, messages: TranscriptSnapshot["messages"] = []) => ({
      ...checkpoint(requestId, ""),
      messages,
      contextMeta: undefined,
    });
    const result = select(
      [
        { messageId: "20", authorId: "user" },
        { messageId: "21", authorId: "bot" },
        { messageId: "22", authorId: "bot" },
        { messageId: "23", authorId: "bot" },
        { messageId: "30", authorId: "bot" },
        { messageId: "40", authorId: "user" },
      ],
      {
        "21": turn("discord:chan:10"),
        "22": turn("discord:chan:10:wake:one", [{ role: "user", content: meta("21") }]),
        "23": turn("discord:chan:wake:two"),
        "30": checkpoint("compacted", meta("20"), ["20", "21", "23"]),
      },
      { currentMessageIds: ["40"] },
    );

    expect(result.descendants.map(({ messageId }) => messageId)).toEqual(["22", "40"]);
  });

  it("takes the turn of an ended request for the checkpoint when that goes further", () => {
    const chain = [
      { messageId: "10", authorId: "user" },
      { messageId: "11", authorId: "bot" },
      { messageId: "20", authorId: "user" },
      { messageId: "30", authorId: "user" },
      { messageId: "40", authorId: "user" },
    ];
    const answered = { "11": checkpoint("older", meta("10")) };
    const endedTurn = checkpoint("ended", meta("20"), ["10", "11", "20"]);
    const more = { currentMessageIds: ["40"], endedTurn };

    const result = select(chain, answered, more);
    expect(result.checkpoint?.requestId).toBe("ended");
    expect(result.descendants.map(({ messageId }) => messageId)).toEqual(["30", "40"]);

    const older = select(chain, { "11": checkpoint("newer", meta("30")) }, more);
    expect(older.checkpoint?.requestId).toBe("newer");
  });
});
