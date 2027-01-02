import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { buildGeneratedMessage } from "@stanley2058/lilac-agent";
import type { StoredMessageV1 } from "@stanley2058/lilac-event-bus";
import type { SurfaceOperationResult } from "@stanley2058/lilac-surface-contracts/adapter";
import { formatDiscordMessageRequestId } from "@stanley2058/lilac-surface-contracts/request-ids";
import { formatSurfaceMetadataLine } from "@stanley2058/lilac-surface-contracts/surface-metadata";
import type {
  LimitOpts,
  MsgRef,
  SessionRef,
  SurfaceMessage,
} from "@stanley2058/lilac-surface-contracts/types";
import { Result } from "better-result";
import { TranscriptStoreSqliteDriverFailure } from "@stanley2058/lilac-transcript/transcript-store";
import { SnowflakeUtil } from "discord.js";
import { SurfaceAdapterStub } from "../../surface-contracts/tests/helpers/surface-adapter-stub";
import { TemporaryTranscriptStore } from "../../transcript/tests/helpers/migrated-transcript-db";
import { requestFinder } from "../src/discord-request-router/publish";
import { composeRecentChannelMessages, composeRequestMessages } from "../src/request-composition";

const CHANNEL = "channel";
const STARTED_AT = Date.UTC(2026, 0, 1);
const DIVIDER = "[LILAC_SESSION_DIVIDER]";

/** The ID of the message that was sent this many minutes after the first. */
const idAt = (minute: number): string =>
  SnowflakeUtil.generate({ timestamp: STARTED_AT + minute * 60_000, increment: 0n }).toString();
/** The ID of a batch is given as it is, because it names no message. */
const requestAt = (request: number | string): string =>
  typeof request === "string"
    ? request
    : formatDiscordMessageRequestId({ channelId: CHANNEL, messageId: idAt(request) });

function said(minute: number, text: string, author = "user", replyTo?: number): SurfaceMessage {
  return {
    ref: { platform: "discord", channelId: CHANNEL, messageId: idAt(minute) },
    session: { platform: "discord", channelId: CHANNEL },
    userId: author,
    userName: author,
    text,
    ts: STARTED_AT + minute * 60_000,
    raw: {
      reference: replyTo === undefined ? {} : { messageId: idAt(replyTo), channelId: CHANNEL },
    },
  };
}

/** The message as a run got it. */
const input = (minute: number, text: string): StoredMessageV1 => ({
  role: "user",
  content: `${formatSurfaceMetadataLine({
    platform: "discord",
    user_id: "user",
    user_name: "user",
    message_id: idAt(minute),
    message_time: new Date(STARTED_AT + minute * 60_000).toISOString(),
  } as Parameters<typeof formatSurfaceMetadataLine>[0])}\n${text}`,
});
const answer = (content: string): StoredMessageV1 => ({ role: "assistant", content });
const summary: StoredMessageV1 = {
  role: "user",
  content: "<context-compaction>\nCondensed history.\n</context-compaction>",
};

function requestOf(requests: Record<number, number> = {}, messageId: string): string | null {
  const found = Object.entries(requests).find(([minute]) => idAt(Number(minute)) === messageId);
  return found ? requestAt(found[1]) : null;
}

class ChannelAdapter extends SurfaceAdapterStub {
  constructor(readonly messages: readonly SurfaceMessage[]) {
    super();
  }

  override async readMsg(ref: MsgRef): Promise<SurfaceOperationResult<SurfaceMessage | null>> {
    return Result.ok(
      this.messages.find((message) => message.ref.messageId === ref.messageId) ?? null,
    );
  }

  override async listMsg(
    _session: SessionRef,
    opts?: LimitOpts,
  ): Promise<SurfaceOperationResult<SurfaceMessage[]>> {
    const end = this.messages.findIndex(({ ref }) => ref.messageId === opts?.beforeMessageId);
    const before = end < 0 ? this.messages : this.messages.slice(0, end);
    return Result.ok(before.slice(-(opts?.limit ?? 50)));
  }

  override async getReplyContext(ref: MsgRef): Promise<SurfaceOperationResult<SurfaceMessage[]>> {
    return (await this.readMsg(ref)).map((message) => (message ? [message] : []));
  }

  override async listReactions(): Promise<SurfaceOperationResult<string[]>> {
    return Result.ok([]);
  }
}

describe("each message is in a prompt once", () => {
  let transcripts: TemporaryTranscriptStore;
  beforeEach(() => {
    transcripts = new TemporaryTranscriptStore();
  });
  afterEach(() => {
    setSystemTime();
    transcripts[Symbol.dispose]();
  });

  function save(row: {
    request: number | string;
    answeredAt?: number;
    messages: StoredMessageV1[];
    isCompacted?: boolean;
    composedAt?: number;
    storedAt?: number;
    /** The messages that the prompt covered, by their minutes. */
    prompt?: readonly number[];
  }): void {
    if (row.storedAt !== undefined) setSystemTime(new Date(STARTED_AT + row.storedAt * 60_000));
    transcripts
      .saveRequestTranscript({
        requestClient: "discord",
        sessionId: CHANNEL,
        requestId: requestAt(row.request),
        finalText: "",
        messages: row.messages,
        ...(row.isCompacted
          ? { contextMeta: { type: "compaction" as const, formatVersion: 1 as const } }
          : {}),
        ...(row.composedAt === undefined
          ? {}
          : { promptComposedTs: STARTED_AT + row.composedAt * 60_000 }),
        promptMessageIds: row.prompt?.map(idAt),
      })
      .unwrap();
    if (row.answeredAt === undefined) return;
    const last = {
      platform: "discord",
      channelId: CHANNEL,
      messageId: idAt(row.answeredAt),
    } as const;
    transcripts.linkSurfaceMessagesToRequest({
      requestId: requestAt(row.request),
      created: [last],
      last,
    });
  }

  async function compose(
    messages: SurfaceMessage[],
    options: {
      ended?: number | string;
      asReply?: boolean;
      /** The requests that the delivery store knows, by the minute of their messages. */
      requests?: Record<number, number>;
      /** The requests that messages came too late for, by the minute of the messages. */
      missed?: Record<number, number>;
      /** The minutes of the messages that no run has taken in. */
      unread?: readonly number[];
    } = {},
  ): Promise<string[]> {
    const prompt = (await composeAll(messages, options)).messages;
    return prompt.flatMap(({ content }) => {
      const texts =
        typeof content === "string"
          ? [content]
          : content.flatMap((part) => (part.type === "text" ? [part.text] : []));
      return texts.join("\n").match(/(?:ask|say|news)-\w+|Condensed/gu) ?? [];
    });
  }

  async function composeAll(
    messages: SurfaceMessage[],
    options: NonNullable<Parameters<typeof compose>[1]> = {},
  ) {
    const newest = messages.at(-1)!;
    const findMessage: Parameters<typeof requestFinder>[0]["findMessage"] = ({ messageId }) => {
      const requestId = requestOf(options.requests, messageId);
      if (requestId === null) return Result.ok(null);
      return Result.ok({
        kind: "request",
        requestDeliveryId: `delivery of ${messageId}`,
        requestId,
        hasEnded: false,
        isUnread: options.unread?.some((minute) => idAt(minute) === messageId) ?? false,
      });
    };
    const shared = {
      platform: "discord",
      botUserId: "bot",
      botName: "lilac",
      transcriptStore: transcripts,
      currentMessageIds: [newest.ref.messageId],
      ...(options.ended === undefined ? {} : { endedRequestId: requestAt(options.ended) }),
      findRequestId: requestFinder({ findMessage }, CHANNEL).findRequestId,
      findMissedRequestId: (messageId: string) => requestOf(options.missed, messageId),
    } as const;
    const adapter = new ChannelAdapter(messages);
    const composed = options.asReply
      ? await composeRequestMessages(adapter, {
          ...shared,
          trigger: { type: "reply", msgRef: newest.ref },
        })
      : await composeRecentChannelMessages(adapter, {
          ...shared,
          sessionId: CHANNEL,
          limit: 8,
          triggerMsgRef: newest.ref,
          triggerType: "mention",
        });
    return composed.unwrap();
  }

  it.each(["message", "plan"])(
    "does not inherit a reply from the %s across an uncached bot post",
    async (source) => {
      const reply = said(3, "ask-reply", "user", source === "message" ? 2 : undefined);
      const mention = said(5, "<@bot> !continue=20 ask-now");
      const adapter = new ChannelAdapter([
        said(1, "ask-before"),
        said(2, "ask-parent"),
        reply,
        said(4, "say-between", "bot"),
        mention,
      ]);
      spyOn(adapter, "planMergeBlockEndingAt").mockImplementation(async (ref) =>
        Result.ok(ref.messageId === mention.ref.messageId ? [reply.ref, mention.ref] : [ref]),
      );
      spyOn(adapter, "planReplyChain").mockImplementation(async (ref) =>
        Result.ok(
          ref.messageId === reply.ref.messageId ? [adapter.messages[1]!.ref, reply.ref] : [ref],
        ),
      );
      const result = await composeRecentChannelMessages(adapter, {
        platform: "discord",
        botUserId: "bot",
        botName: "lilac",
        sessionId: CHANNEL,
        limit: 20,
        triggerMsgRef: mention.ref,
        triggerType: "mention",
      });
      expect(result.unwrap().chainMessageIds).toEqual(
        adapter.messages.map(({ ref }) => ref.messageId),
      );
    },
  );

  it("retries a failed checkpoint lookup instead of treating it as an unlinked post", async () => {
    const adapter = new ChannelAdapter([said(1, "say-old", "bot"), said(2, "ask-now")]);
    const read = spyOn(transcripts, "getTranscriptBySurfaceMessage").mockReturnValueOnce(
      Result.err(
        new TranscriptStoreSqliteDriverFailure({
          operation: "read",
          code: "SQLITE_BUSY",
          message: "busy",
        }),
      ),
    );
    const attempt = () =>
      composeRecentChannelMessages(adapter, {
        platform: "discord",
        botUserId: "bot",
        botName: "lilac",
        sessionId: CHANNEL,
        limit: 8,
        triggerMsgRef: adapter.messages[1]!.ref,
        transcriptStore: transcripts,
      });
    expect((await attempt()).match({ ok: () => "ok", err: (error) => error._tag })).toBe(
      "SurfaceUnavailable",
    );
    expect((await attempt()).unwrap().chainMessageIds).toHaveLength(2);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("does not repeat a joined message that the summarized conversation has", async () => {
    save({
      request: 0,
      answeredAt: 5,
      messages: [input(1, "ask-joined"), answer("say-late")],
    });
    save({
      request: 2,
      answeredAt: 4,
      isCompacted: true,
      messages: [summary, input(1, "ask-joined"), input(2, "ask-second"), answer("say-second")],
      prompt: [0, 1, 2],
    });
    expect(
      await compose([
        said(0, "ask-first"),
        said(1, "ask-joined"),
        said(2, "ask-second"),
        said(3, "ask-between"),
        said(4, "say-second", "bot"),
        said(5, "say-late", "bot"),
        said(6, "ask-newest"),
      ]),
    ).toEqual([
      "Condensed",
      "ask-joined",
      "ask-second",
      "say-second",
      "ask-between",
      "say-late",
      "ask-newest",
    ]);
  });

  it.each([1, 20])(
    "has the %i messages between a summarized conversation and the newest eight",
    async (count) => {
      const between = Array.from({ length: count }, (_, index) => index + 1);
      save({
        request: 0,
        answeredAt: 40,
        isCompacted: true,
        messages: [summary, input(0, "ask-first"), answer("say-first")],
      });
      const chat = [
        said(-1, "ask-old"),
        said(0, "ask-first"),
        ...between.map((minute) => said(minute, `ask-between${minute}`)),
        said(40, "say-first", "bot"),
        ...[41, 42, 43, 44, 45, 46].map((minute) => said(minute, `ask-later${minute}`)),
        said(47, "ask-newest"),
      ];
      expect(await compose(chat)).toEqual([
        "Condensed",
        "ask-first",
        "say-first",
        ...between.map((minute) => `ask-between${minute}`),
        ...[41, 42, 43, 44, 45, 46].map((minute) => `ask-later${minute}`),
        "ask-newest",
      ]);
    },
  );

  describe("when a late answer comes from a summarized conversation too", () => {
    const chat = [
      said(-1, "ask-old"),
      said(0, "ask-first"),
      said(1, "ask-second"),
      said(2, "say-second", "bot"),
      said(3, "say-late", "bot"),
      said(4, "ask-newest"),
    ];
    const newer = [
      "Condensed",
      "ask-old",
      "say-old",
      "ask-first",
      "ask-second",
      "say-work",
      "say-second",
    ];
    beforeEach(() =>
      save({
        request: 1,
        answeredAt: 2,
        storedAt: 2,
        isCompacted: true,
        messages: [
          summary,
          input(-1, "ask-old"),
          answer("say-old"),
          input(0, "ask-first"),
          input(1, "ask-second"),
          answer("say-work"),
          answer("say-second"),
        ],
      }),
    );

    it("has the work of both", async () => {
      save({
        request: 0,
        answeredAt: 3,
        isCompacted: true,
        messages: [
          summary,
          input(-1, "ask-old"),
          answer("say-old"),
          input(0, "ask-first"),
          answer("say-other"),
          answer("say-late"),
        ],
      });
      expect(await compose(chat)).toEqual([...newer, "say-other", "say-late", "ask-newest"]);
    });

    it("has the summary of the late one when that can hold its first steps", async () => {
      save({
        request: 0,
        answeredAt: 3,
        isCompacted: true,
        messages: [summary, input(0, "ask-first"), answer("say-other"), answer("say-late")],
      });
      expect(await compose(chat)).toEqual([
        ...newer,
        "Condensed",
        "say-other",
        "say-late",
        "ask-newest",
      ]);
    });

    it("has the summary of the late one behind the messages that it answered together", async () => {
      save({
        request: 0,
        answeredAt: 3,
        isCompacted: true,
        messages: [
          summary,
          input(-1, "ask-old"),
          input(0, "ask-first"),
          answer("say-other"),
          answer("say-late"),
        ],
      });
      expect(await compose(chat)).toEqual([
        ...newer,
        "Condensed",
        "say-other",
        "say-late",
        "ask-newest",
      ]);
    });

    it("takes the conversation of a later wake, which does not say how far it goes", async () => {
      save({
        request: `${requestAt(1)}:wake:one`,
        answeredAt: 3,
        isCompacted: true,
        messages: [summary, { role: "user", content: "news-job" }, answer("say-late")],
        composedAt: 2.5,
        prompt: [-1, 0, 1, 2],
      });
      expect(await compose(chat)).toEqual(["Condensed", "news-job", "say-late", "ask-newest"]);
    });
  });

  describe("when a summarized conversation has newer messages than one that it left out", () => {
    const summarized = ["Condensed", "ask-fourth", "say-second"];
    const chat = [
      said(1, "ask-first"),
      said(2, "ask-second"),
      said(3, "ask-third"),
      said(4, "ask-fourth"),
      said(5, "say-second", "bot"),
    ];
    // Message 3 missed the run of message 1. Message 4 joined that of message 2, which began before.
    const saveRun = (row: Partial<Parameters<typeof save>[0]> = {}) =>
      save({
        request: 2,
        answeredAt: 5,
        isCompacted: true,
        messages: [summary, input(4, "ask-fourth"), answer("say-second")],
        prompt: [1, 2, 4],
        ...row,
      });
    beforeEach(() => saveRun());

    it("has that message with its late answer", async () => {
      save({ request: 3, answeredAt: 6, messages: [answer("say-third")] });
      const late = [...chat, said(6, "say-third", "bot"), said(7, "ask-newest")];
      expect(await compose(late)).toEqual([...summarized, "ask-third", "say-third", "ask-newest"]);
    });

    it("has both when the answer stands above that of the summarized conversation", async () => {
      save({ request: 3, answeredAt: 4.5, messages: [answer("say-third")] });
      const early = [...chat.slice(0, 4), said(4.5, "say-third", "bot"), ...chat.slice(4)];
      expect(await compose([...early, said(7, "ask-newest")])).toEqual([
        ...summarized,
        "ask-third",
        "say-third",
        "ask-newest",
      ]);
    });

    it("has both when the newest eight messages begin after them", async () => {
      save({ request: 3, answeredAt: 6, messages: [answer("say-third")] });
      const later = [7, 8, 9, 10, 11].map((minute) => said(minute, `ask-later${minute}`));
      const long = [...chat, said(6, "say-third", "bot"), ...later, said(12, "ask-newest")];
      expect(await compose(long)).toEqual([
        ...summarized,
        "ask-third",
        "say-third",
        ...later.map(({ text }) => text),
        "ask-newest",
      ]);
    });

    it("has that message while its request still waits", async () => {
      expect(
        await compose([...chat, said(7, "ask-newest")], { requests: { 2: 2, 3: 3, 4: 2 } }),
      ).toEqual([...summarized, "ask-third", "ask-newest"]);
    });

    it("has that message when it waited for the run, which never took it in", async () => {
      expect(
        await compose([...chat, said(7, "ask-newest")], {
          requests: { 2: 2, 3: 2, 4: 2 },
          unread: [3],
        }),
      ).toEqual([...summarized, "ask-third", "ask-newest"]);
    });

    it("has that message when it was for no request", async () => {
      expect(await compose([...chat, said(7, "ask-newest")], { requests: { 2: 2, 4: 2 } })).toEqual(
        [...summarized, "ask-third", "ask-newest"],
      );
    });

    it.each([
      ["still waits in the run, which ended", { requests: { 2: 2, 3: 2, 4: 2 }, unread: [3] }],
      ["joined an earlier run that failed", { requests: { 2: 2, 3: 1, 4: 2 } }],
      ["is for a request that is forgotten", {}],
    ])("has a message that %s", async (_, options) => {
      expect(await compose([...chat, said(7, "ask-newest")], options)).toEqual([
        ...summarized,
        "ask-third",
        "ask-newest",
      ]);
    });

    it.each([
      ["the run", { prompt: [1, 2, 3, 4], requests: { 2: 2, 3: 2, 4: 2 } }],
      ["the run, also when only its request tells so", { requests: { 2: 2, 3: 2, 4: 2 } }],
      ["an earlier run that the summary has", { prompt: [1, 2, 3, 4], requests: { 2: 2, 3: 1 } }],
      ["a request that is forgotten", { prompt: [1, 2, 3, 4] }],
    ])("does not repeat a message that joined %s", async (_, row) => {
      const {
        prompt = [1, 2, 4],
        requests,
      }: { prompt?: number[]; requests?: Record<number, number> } = row;
      saveRun({ prompt });
      expect(await compose([...chat, said(7, "ask-newest")], { requests })).toEqual([
        ...summarized,
        "ask-newest",
      ]);
    });

    describe("when that is the run of a batch, whose ID names no message", () => {
      it("has that message", async () => {
        saveRun({ request: "req:batch" });
        expect(await compose([...chat, said(7, "ask-newest")])).toEqual([
          ...summarized,
          "ask-third",
          "ask-newest",
        ]);
      });

      it("has what came during the run, also before the newest eight messages", async () => {
        saveRun({ request: "req:batch", answeredAt: 13 });
        const during = [5, 6, 7, 8, 9, 10, 11, 12].map((minute) =>
          said(minute, `ask-during${minute}`),
        );
        const end = [said(13, "say-second", "bot"), said(14, "ask-newest")];
        expect(await compose([...chat.slice(0, 4), ...during, ...end])).toEqual([
          ...summarized,
          ...during.map(({ text }) => text),
          "ask-newest",
        ]);
      });
    });
  });

  describe("when a run ended close to the start of one that summarized the conversation", () => {
    // Message 2 was sent while the run of message 1 was at work.
    const above = [
      said(1, "ask-first"),
      said(2, "ask-second"),
      said(3, "say-first", "bot"),
      said(5, "say-second", "bot"),
      said(7, "ask-newest"),
    ];
    const below = [
      said(1, "ask-first"),
      said(2, "ask-second"),
      said(5, "say-second", "bot"),
      said(6, "say-first", "bot"),
      said(7, "ask-newest"),
    ];
    const summarized = ["Condensed", "ask-second", "say-second"];
    const saveBoth = (
      first: { storedAt: number; answeredAt: number },
      composedAt: number,
      prompt: readonly number[] = [1, 2],
    ) => {
      save({ request: 1, ...first, messages: [answer("say-first")] });
      save({
        request: 2,
        answeredAt: 5,
        storedAt: 5,
        composedAt,
        isCompacted: true,
        messages: [summary, input(2, "ask-second"), answer("say-second")],
        prompt,
      });
    };

    it("has the answer that was stored after the prompt of the summarizing run", async () => {
      saveBoth({ storedAt: 3, answeredAt: 3 }, 2);
      expect(await compose(above)).toEqual([...summarized, "say-first", "ask-newest"]);
    });

    it("does not repeat the answer that the prompt of the summarizing run had", async () => {
      saveBoth({ storedAt: 3, answeredAt: 3 }, 4, [1, 2, 3]);
      expect(await compose(above)).toEqual([...summarized, "ask-newest"]);
    });

    it("does not repeat that answer when a run that a crash repeated has stored it again", async () => {
      saveBoth({ storedAt: 3, answeredAt: 3 }, 4, [1, 2, 3]);
      save({ request: 1, storedAt: 4.5, messages: [answer("say-first")] });
      expect(await compose(above)).toEqual([...summarized, "ask-newest"]);
    });

    it("has the answer when the prompt of the summarizing run did not have it yet", async () => {
      saveBoth({ storedAt: 3, answeredAt: 3 }, 4);
      expect(await compose(above)).toEqual([...summarized, "say-first", "ask-newest"]);
    });

    it("does not repeat the work that a message got with it because it missed that run", async () => {
      saveBoth({ storedAt: 3, answeredAt: 6 }, 4);
      expect(await compose(below, { missed: { 2: 1 } })).toEqual([...summarized, "ask-newest"]);
    });

    it("does not repeat the answer to a newer message, which the prompt did not have itself", async () => {
      save({ request: 2, answeredAt: 3, storedAt: 3, messages: [answer("say-second")] });
      save({
        request: 1,
        answeredAt: 5,
        storedAt: 5,
        composedAt: 4,
        isCompacted: true,
        messages: [summary, input(1, "ask-first"), answer("say-first")],
        prompt: [1],
      });
      const chat = [
        said(1, "ask-first"),
        said(2, "ask-second"),
        said(3, "say-second", "bot"),
        said(5, "say-first", "bot"),
        said(7, "ask-newest"),
      ];
      expect(await compose(chat, { missed: { 1: 2 }, requests: { 1: 1, 2: 2 } })).toEqual([
        "Condensed",
        "ask-first",
        "say-first",
        "ask-second",
        "ask-newest",
      ]);
    });

    it("has the late answer when the summarizing run did not get that work", async () => {
      saveBoth({ storedAt: 3, answeredAt: 6 }, 4);
      expect(await compose(below)).toEqual([...summarized, "say-first", "ask-newest"]);
    });

    it.each([
      { name: "does not repeat the work", linkedAt: 3, expected: [] },
      { name: "has the late answer", linkedAt: 4.5, expected: ["say-first"] },
    ])("$name when a deleted post was linked at $linkedAt", async ({ linkedAt, expected }) => {
      const post = { platform: "discord", channelId: CHANNEL, messageId: idAt(1.5) } as const;
      saveBoth({ storedAt: 3, answeredAt: 6 }, 4, [1, 1.5, 2]);
      setSystemTime(new Date(STARTED_AT + linkedAt * 60_000));
      transcripts.linkSurfaceMessagesToRequest({
        requestId: requestAt(1),
        created: [post],
        last: post,
      });
      setSystemTime(new Date(STARTED_AT + 6 * 60_000));
      transcripts.unlinkSurfaceMessage(post).unwrap();
      expect(await compose(below)).toEqual([...summarized, ...expected, "ask-newest"]);
    });

    it("has the late answer when it was stored after the prompt of the summarizing run", async () => {
      saveBoth({ storedAt: 4.5, answeredAt: 6 }, 4);
      expect(await compose(below, { missed: { 2: 1 } })).toEqual([
        ...summarized,
        "say-first",
        "ask-newest",
      ]);
    });
  });

  it.each([
    { name: "before the message that was asked again with it", composedAt: 4, missed: { 2: 1 } },
    { name: "at its place in the chat when that run had none of it", composedAt: 4 },
    { name: "at its place in the chat when it ended later", composedAt: 2, missed: { 2: 1 } },
  ])("has the work of a run whose end was posted late $name", async ({ composedAt, missed }) => {
    save({ request: 1, answeredAt: 6, storedAt: 3, messages: [answer("say-work")] });
    save({
      request: 2,
      answeredAt: 5,
      storedAt: 5,
      composedAt,
      messages: [answer("say-second")],
    });
    const chat = [
      said(1, "ask-first"),
      said(2, "ask-second"),
      said(5, "say-second", "bot"),
      said(6, "say-first", "bot"),
      said(7, "ask-newest"),
    ];
    expect(await compose(chat, { missed })).toEqual(
      missed && composedAt === 4
        ? ["ask-first", "say-work", "ask-second", "say-second", "ask-newest"]
        : ["ask-first", "ask-second", "say-second", "say-work", "ask-newest"],
    );
  });

  describe("when the chat has messages from before the start of a summarized conversation", () => {
    const summarized = ["Condensed", "ask-start", "say-start"];
    const chat = [
      said(1, "ask-oldest"),
      said(2, "ask-first"),
      said(3, "say-first", "bot"),
      said(4, "ask-between"),
      said(5, "ask-start"),
      said(7, "say-start", "bot"),
      said(8, "ask-newest"),
    ];
    const saveAll = (prompt?: readonly number[]) => {
      save({ request: 2, answeredAt: 3, storedAt: 3, messages: [answer("say-first")] });
      save({
        request: 5,
        answeredAt: 7,
        storedAt: 7,
        composedAt: 6,
        isCompacted: true,
        messages: [summary, input(5, "ask-start"), answer("say-start")],
        prompt,
      });
    };
    const requests = { 2: 2, 5: 5 };

    it.each([
      {
        name: "has all that its prompt did not have",
        prompt: [5],
        added: ["ask-oldest", "ask-first", "say-first", "ask-between"],
      },
      {
        name: "repeats no turn whose answer the prompt had",
        prompt: [3, 4, 5],
        added: ["ask-oldest", "ask-first"],
      },
      {
        name: "has what stood between the messages of its reply chain",
        prompt: [2, 3, 5],
        added: ["ask-oldest", "ask-between"],
      },
      { name: "repeats nothing that its prompt had", prompt: [1, 2, 3, 4, 5], added: [] },
      {
        name: "has what an older version did not list, because nothing else tells",
        added: ["ask-oldest", "ask-first", "say-first", "ask-between"],
      },
    ])("$name", async ({ prompt, added }) => {
      saveAll(prompt);
      expect(await compose(chat, { requests })).toEqual([...summarized, ...added, "ask-newest"]);
    });

    it("tells that the next prompt has what joined an earlier run", async () => {
      save({
        request: 2,
        answeredAt: 5,
        messages: [input(4, "ask-between"), answer("say-first")],
      });
      const { promptMessageIds } = await composeAll([
        said(2, "ask-first"),
        said(5, "say-first", "bot"),
        said(8, "ask-newest"),
      ]);
      expect(promptMessageIds).toEqual([2, 4, 5, 8].map(idAt));
    });

    it("tells what the next prompt covers, with what the summary does", async () => {
      saveAll([1, 2, 3, 4, 5]);
      const { promptMessageIds } = await composeAll(chat, { requests });
      expect(promptMessageIds).toEqual([1, 2, 3, 4, 5, 7, 8].map(idAt));
    });

    it("tells what the next prompt has itself when the summary does not tell what it covers", async () => {
      saveAll();
      const { promptMessageIds } = await composeAll(chat.slice(3), { requests });
      expect(promptMessageIds).toEqual([4, 5, 7, 8].map(idAt));
    });
  });

  it("does not reach back over a divider for what a summarized conversation lacks", async () => {
    save({
      request: 0,
      answeredAt: 10,
      isCompacted: true,
      messages: [summary, input(0, "ask-first"), answer("say-first")],
    });
    const later = [11, 12, 13, 14, 15, 16];
    expect(
      await compose([
        said(0, "ask-first"),
        said(1, "ask-above"),
        said(2, DIVIDER, "bot"),
        said(10, "say-first", "bot"),
        ...later.map((minute) => said(minute, `ask-later${minute}`)),
        said(17, "ask-newest"),
      ]),
    ).toEqual(["say-first", ...later.map((minute) => `ask-later${minute}`), "ask-newest"]);
  });

  it("has only its own turn of a silent wake that compacted, behind what the chat shows", async () => {
    save({ request: 0, answeredAt: 1, messages: [answer("say-first")] });
    save({
      request: `${requestAt(0)}:wake:one`,
      messages: [
        summary,
        input(0, "ask-first"),
        answer("say-first"),
        { role: "user", content: "news-job" },
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "skip-1",
              toolName: "skip_reply",
              input: { reason: "say-nothing" },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "skip-1",
              toolName: "skip_reply",
              output: { type: "text", value: "Reply skipped." },
            },
          ],
        },
      ],
    });
    const chat = [said(0, "ask-first"), said(1, "say-first", "bot"), said(2, "ask-newest")];
    expect(await compose(chat, { ended: `${requestAt(0)}:wake:one` })).toEqual([
      "ask-first",
      "say-first",
      "news-job",
      "ask-newest",
    ]);
  });

  it("takes the current message out of the turn that it missed", async () => {
    save({ request: 0, messages: [answer("say-first"), input(1, "ask-newest")] });
    expect(await compose([said(0, "ask-first"), said(1, "ask-newest")], { ended: 0 })).toEqual([
      "ask-first",
      "say-first",
      "ask-newest",
    ]);
  });

  it("puts the summarized conversation of an ended request in the place of what it covers", async () => {
    save({ request: 0, answeredAt: 1, storedAt: 1, messages: [answer("say-first")] });
    save({
      request: 2,
      isCompacted: true,
      messages: [summary, input(2, "ask-second"), answer("say-second"), input(4, "ask-newest")],
      composedAt: 1.5,
      prompt: [0, 1, 2],
    });
    expect(
      await compose(
        [
          said(0, "ask-first"),
          said(1, "say-first", "bot"),
          said(2, "ask-second"),
          said(4, "ask-newest"),
        ],
        { ended: 2 },
      ),
    ).toEqual(["Condensed", "ask-second", "say-second", "ask-newest"]);
  });

  it.each([true, false])(
    "leaves out an ended request that began before the divider, as a reply: %s",
    async (asReply) => {
      save({ request: 0, messages: [answer("say-first")] });
      const isReplyTo = asReply ? 3 : undefined;
      expect(
        await compose(
          [
            said(0, "ask-first"),
            said(2, DIVIDER, "bot"),
            said(3, "ask-other"),
            said(4, "ask-newest", "user", isReplyTo),
          ],
          { ended: 0, asReply },
        ),
      ).toEqual(["ask-other", "ask-newest"]);
    },
  );

  it.each([
    ["a message", 0],
    ["a batch", "req:batch"],
  ])(
    "shows an answer below the divider without what the run of %s had from above it",
    async (_, request) => {
      save({
        request,
        answeredAt: 3,
        messages: [input(1, "ask-joined"), answer("say-work"), answer("say-first")],
      });
      const chat = [
        said(0, "ask-first"),
        said(1, "ask-joined"),
        said(2, DIVIDER, "bot"),
        said(3, "say-first", "bot"),
      ];
      expect(await compose([...chat, said(4, "ask-newest")])).toEqual(["say-first", "ask-newest"]);
      // Whoever replies to the answer opens its conversation again.
      expect(await compose([...chat, said(4, "ask-newest", "user", 3)], { asReply: true })).toEqual(
        ["ask-joined", "say-work", "say-first", "ask-newest"],
      );
    },
  );

  it("leaves out the ended request of a batch that began before the divider", async () => {
    save({ request: "req:batch", messages: [input(1, "ask-joined"), answer("say-first")] });
    const chat = [
      said(0, "ask-first"),
      said(1, "ask-joined"),
      said(2, DIVIDER, "bot"),
      said(3, "ask-newest"),
    ];
    expect(await compose(chat, { ended: "req:batch" })).toEqual(["ask-newest"]);
  });

  it("keeps the turn of a batch that began below the divider", async () => {
    save({
      request: "req:batch",
      answeredAt: 4,
      messages: [input(3, "ask-joined"), answer("say-work"), answer("say-first")],
    });
    const chat = [
      said(0, "ask-old"),
      said(1, DIVIDER, "bot"),
      said(2, "ask-first"),
      said(3, "ask-joined"),
      said(4, "say-first", "bot"),
      said(5, "ask-newest"),
    ];
    expect(await compose(chat)).toEqual([
      "ask-first",
      "ask-joined",
      "say-work",
      "say-first",
      "ask-newest",
    ]);
  });

  it("has the news of a job once when two turns stored it", async () => {
    const news = buildGeneratedMessage({
      kind: "job_event",
      id: "job",
      content: "news-job",
    }) as StoredMessageV1;
    save({ request: 0, answeredAt: 1, messages: [news, answer("say-first")] });
    save({ request: 2, answeredAt: 3, messages: [news, answer("say-second")] });
    expect(
      await compose([
        said(0, "ask-first"),
        said(1, "say-first", "bot"),
        said(2, "ask-second"),
        said(3, "say-second", "bot"),
        said(4, "ask-newest"),
      ]),
    ).toEqual(["ask-first", "news-job", "say-first", "ask-second", "say-second", "ask-newest"]);
  });
});
