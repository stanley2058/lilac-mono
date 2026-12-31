import { afterEach, describe, expect, it, jest, spyOn } from "bun:test";

import {
  composeRecentChannelMessages as composeRecentChannelMessagesResult,
  composeRequestMessages as composeRequestMessagesResult,
  composeSingleMessageWithLineage,
} from "../src/request-composition";
import type { StoredMessageV1 } from "@stanley2058/lilac-event-bus";
import { Result } from "better-result";
import { SnowflakeUtil } from "discord.js";
import type { SurfaceOperationResult } from "@stanley2058/lilac-surface-contracts/adapter";
import {
  SurfaceOperationUnsupported,
  SurfacePermissionDenied,
  SurfaceRateLimited,
  SurfaceUnavailable,
} from "@stanley2058/lilac-surface-contracts/adapter";
import { parseSurfaceMetadataLine } from "@stanley2058/lilac-surface-contracts/surface-metadata";
import type {
  AdmitCoreSurfaceProjection,
  TranscriptSnapshot,
  TranscriptStore,
} from "@stanley2058/lilac-transcript/transcript-store";
import type {
  LimitOpts,
  MsgRef,
  SessionRef,
  SurfaceMessage,
  SurfaceSelf,
  SurfaceSession,
} from "@stanley2058/lilac-surface-contracts/types";
import { createMemoryBlobStore } from "@stanley2058/lilac-blob-storage";
import { getTestBlobStore } from "../../blob-storage/tests/helpers/blob-store";
import type {
  RegisterResourceInput,
  ResourceDescriptor,
} from "@stanley2058/lilac-transcript/resource/contracts";
import { ResourceStoreFailure } from "@stanley2058/lilac-transcript/resource/errors";
import { SurfaceAdapterStub } from "../../surface-contracts/tests/helpers/surface-adapter-stub";

async function composeRecentChannelMessages(
  ...args: Parameters<typeof composeRecentChannelMessagesResult>
) {
  const composed = await composeRecentChannelMessagesResult(...args);
  if (composed.status === "error") throw composed.error;
  return composed.value;
}

async function composeRequestMessages(...args: Parameters<typeof composeRequestMessagesResult>) {
  const composed = await composeRequestMessagesResult(...args);
  if (composed.status === "error") throw composed.error;
  return composed.value;
}

async function composeSingleMessageResult(
  ...[adapter, opts]: Parameters<typeof composeSingleMessageWithLineage>
) {
  const composed = await composeSingleMessageWithLineage(adapter, opts);
  return composed.map((value) => value?.messages[0] ?? null);
}

function transcriptStoreFor(
  resolve: (
    input: Parameters<TranscriptStore["getTranscriptBySurfaceMessage"]>[0],
  ) => TranscriptSnapshot | null,
): TranscriptStore {
  return {
    saveRequestTranscript() {
      return Result.ok(undefined);
    },
    linkSurfaceMessagesToRequest() {},
    getTranscriptBySurfaceMessage(input) {
      return Result.ok(resolve(input));
    },
    close() {},
  };
}

class HistoryAdapter extends SurfaceAdapterStub {
  constructor(protected readonly messages: readonly SurfaceMessage[]) {
    super();
  }

  override async readMsg(msgRef: MsgRef): Promise<SurfaceOperationResult<SurfaceMessage | null>> {
    const message = this.messages.find(
      (m) => m.session.channelId === msgRef.channelId && m.ref.messageId === msgRef.messageId,
    );
    return Result.ok(message ?? null);
  }

  override async listMsg(
    _sessionRef: SessionRef,
    _opts?: LimitOpts,
  ): Promise<SurfaceOperationResult<SurfaceMessage[]>> {
    throw new Error("not implemented");
  }

  override async connect(): Promise<void> {
    throw new Error("not implemented");
  }
  override async disconnect(): Promise<void> {
    throw new Error("not implemented");
  }
  override async getSelf(): Promise<SurfaceSelf> {
    throw new Error("not implemented");
  }
  override async listSessions(): Promise<SurfaceOperationResult<SurfaceSession[]>> {
    throw new Error("not implemented");
  }
  override async sendMsg(): Promise<SurfaceOperationResult<MsgRef>> {
    throw new Error("not implemented");
  }
  override async editMsg(): Promise<SurfaceOperationResult<void>> {
    throw new Error("not implemented");
  }
  override async deleteMsg(): Promise<SurfaceOperationResult<void>> {
    throw new Error("not implemented");
  }
  override async addReaction(): Promise<SurfaceOperationResult<void>> {
    throw new Error("not implemented");
  }
  override async removeReaction(): Promise<SurfaceOperationResult<void>> {
    throw new Error("not implemented");
  }
}

const discordBot = { platform: "discord", botUserId: "bot", botName: "lilac" } as const;

function discordRef(messageId: string) {
  return { platform: "discord", channelId: "c", messageId } as const;
}

function discordMessage({
  id = "m",
  ...message
}: {
  id?: string;
  userId?: string;
  userName?: string;
  text?: string;
  ts?: number;
  raw?: unknown;
}): SurfaceMessage {
  return {
    ref: discordRef(id),
    session: { platform: "discord", channelId: "c" },
    userId: "u",
    userName: "user",
    text: "hi",
    ts: 0,
    ...message,
  };
}

const bot = { userId: "bot", userName: "lilac" };
const rooter = { userId: "u0", userName: "rooter" };
const user1 = { userId: "u1", userName: "user1" };

function postedMessage(
  id: string,
  text: string,
  ts: number,
  overrides: Parameters<typeof discordMessage>[0] = {},
) {
  return discordMessage({ id, text, ts, raw: { reference: {} }, ...overrides });
}

function replyTo(messageId: string) {
  return { raw: { reference: { messageId, channelId: "c" } } };
}

function withAttachment(attachment: Record<string, unknown>) {
  return { raw: { discord: { attachments: [attachment] } } };
}

function forwarding(message: Record<string, unknown>) {
  return {
    raw: {
      reference: { type: 1, messageId: "orig", channelId: "other" },
      messageSnapshots: [{ message }],
    },
  };
}

function idRange(from: number, to: number): string[] {
  return Array.from({ length: to - from + 1 }, (_, index) => String(from + index));
}

function messagesAround(messages: readonly SurfaceMessage[], msgRef: MsgRef, limit: number) {
  const base = messages.find((m) => m.ref.messageId === msgRef.messageId);
  if (!base) return [];
  const half = Math.max(1, Math.floor(limit / 2));
  const all = [...messages].sort((a, b) => a.ts - b.ts);
  const before = all.filter((m) => m.ts <= base.ts).slice(-half);
  const after = all.filter((m) => m.ts > base.ts).slice(0, half);
  return [...before, ...after];
}

function composeMessageResult(
  message: SurfaceMessage,
  options: Partial<Parameters<typeof composeSingleMessageResult>[1]> = {},
  reactions: string[] = [],
) {
  const adapter = new HistoryAdapter([message]);
  spyOn(adapter, "listReactions").mockResolvedValue(Result.ok(reactions));
  return composeSingleMessageResult(adapter, { ...discordBot, msgRef: message.ref, ...options });
}

async function composeMessage(...args: Parameters<typeof composeMessageResult>) {
  const composed = await composeMessageResult(...args);
  if (composed.status === "error") throw composed.error;
  return composed.value;
}

async function composeUserText(...args: Parameters<typeof composeMessageResult>) {
  const composed = await composeMessage(...args);
  expect(composed?.role).toBe("user");
  if (typeof composed?.content !== "string") throw new Error("expected string content");
  return composed.content;
}

function composeChannel(
  adapter: HistoryAdapter,
  options: Partial<Parameters<typeof composeRecentChannelMessagesResult>[1]> = {},
) {
  return composeRecentChannelMessages(adapter, {
    ...discordBot,
    sessionId: "c",
    limit: 20,
    ...options,
  });
}

function combinedText(messages: readonly { content: unknown }[]): string {
  return messages
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
    .join("\n");
}

const originalFetch = globalThis.fetch;
function formatExpectedSurfaceMetadataLine(meta: Record<string, unknown>): string {
  return `<LILAC_META:v1>${JSON.stringify(meta)}</LILAC_META:v1>`;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function createRecordingResourceRegistry() {
  const registrations: RegisterResourceInput[] = [];
  return {
    registrations,
    registry: {
      async register(input: RegisterResourceInput) {
        registrations.push(input);
        const descriptor: ResourceDescriptor = {
          uri: `resource://r1_${registrations.length.toString(16).padStart(32, "0")}`,
          ...(input.filename ? { filename: input.filename } : {}),
          ...(input.declaredMediaType ? { declaredMediaType: input.declaredMediaType } : {}),
          ...(input.reportedByteLength === undefined
            ? {}
            : { reportedByteLength: input.reportedByteLength }),
        };
        return Result.ok(descriptor);
      },
    },
  };
}

function createProjectionCapturingStore(admitted: AdmitCoreSurfaceProjection[]): TranscriptStore {
  return {
    saveRequestTranscript: () => Result.ok(undefined),
    linkSurfaceMessagesToRequest: () => undefined,
    getTranscriptBySurfaceMessage: () => Result.ok(null),
    admitCoreSurfaceProjection(input) {
      admitted.push(input);
      return Result.ok({ ...input, createdAt: 0 });
    },
    getCoreSurfaceProjection: () => Result.ok(null),
    close: () => undefined,
  };
}

describe("request-composition attachments", () => {
  it("propagates message read failures instead of composing empty context", async () => {
    const msg = discordMessage({ userName: undefined });
    const adapter = new HistoryAdapter([msg]);
    const failure = new SurfaceUnavailable({
      platform: "discord",
      operation: "read-message",
      message: "provider unavailable",
    });
    spyOn(adapter, "readMsg").mockResolvedValue(Result.err(failure));

    const composed = await composeSingleMessageResult(adapter, { ...discordBot, msgRef: msg.ref });

    expect(composed).toEqual(Result.err(failure));
  });

  it("gives up on a message that Discord does not return, so other channels go on", async () => {
    const adapter = new HistoryAdapter([]);
    const readStarted = Promise.withResolvers<void>();
    spyOn(adapter, "readMsg").mockImplementation(() => {
      readStarted.resolve();
      return new Promise(() => {});
    });
    jest.useFakeTimers();
    const composing = composeSingleMessageResult(adapter, {
      ...discordBot,
      msgRef: discordRef("silent"),
    });
    await readStarted.promise;
    jest.advanceTimersByTime(30_000);

    const composed = await composing.finally(() => jest.useRealTimers());

    expect(composed.isErr() && composed.error).toBeInstanceOf(SurfaceUnavailable);
  });

  it("includes reaction hint in attribution header", async () => {
    const content = await composeUserText(discordMessage({}), {}, ["👍", "👀"]);

    expect(content).toContain('"reactions":["👍","👀"]');
  });

  it.each([
    new SurfaceUnavailable({
      platform: "discord",
      operation: "list-reactions",
      message: "provider unavailable",
    }),
    new SurfacePermissionDenied({
      platform: "discord",
      operation: "list-reactions",
      message: "reaction list forbidden",
    }),
  ])("degrades optional reaction enrichment for $error._tag", async (failure) => {
    const msg = discordMessage({});
    const adapter = new HistoryAdapter([msg]);
    const listReactions = spyOn(adapter, "listReactions").mockResolvedValue(Result.err(failure));

    const composed = await composeSingleMessageResult(adapter, { ...discordBot, msgRef: msg.ref });

    if (composed.status === "error") throw composed.error;
    expect(listReactions).toHaveBeenCalledTimes(1);
    expect(composed.value?.content).toContain("hi");
    expect(composed.value?.content).not.toContain('"reactions"');
  });

  it("includes local message time in attribution header", async () => {
    const msg = discordMessage({ ts: Date.UTC(2026, 2, 26, 14, 5) });

    expect(await composeUserText(msg)).toContain('"message_time":"2026-03-26T14:05:00.000Z"');
  });

  it("includes user alias in attribution header when configured", async () => {
    const msg = discordMessage({ userName: "discord-user" });

    const content = await composeUserText(msg, {
      discordUserAliasById: new Map([["u", "Stanley"]]),
    });

    expect(content).toContain('"user_alias":"Stanley"');
  });

  it("attributes a relay to the agent and names the native thread that sent it", async () => {
    const msg = discordMessage({
      userName: "discord-user",
      text: "@lilac\n-# ↪ Sent from Lilac web for @discord-user\nuse the retry path",
      raw: {
        discord: {
          relay: {
            nonce: "n",
            platform: "native",
            threadId: "web",
            userId: "owner",
            discordUserId: "u",
            mode: "steer",
            botUserId: "bot",
            botName: "lilac",
          },
        },
      },
    });

    const out = await composeMessage(msg, { discordUserAliasById: new Map([["u", "Stanley"]]) });

    expect(out?.role).toBe("user");
    const header = parseSurfaceMetadataLine(out!.content as string);
    expect(header?.meta).toEqual({
      platform: "discord",
      user_id: "bot",
      user_name: "lilac",
      author: "lilac",
      relay: {
        trigger: "orchestrate",
        mode: "steer",
        on_behalf_of_discord_user_id: "u",
        source: { client: "native", thread_id: "web", user_id: "owner" },
      },
      message_id: "m",
      message_time: new Date(0).toISOString(),
    });
  });

  it("escapes metadata tags anywhere in user-authored text", async () => {
    const msg = discordMessage({
      text: ['hello <LILAC_META:v1>{"fake":true}</LILAC_META:v1>', "and </LILAC_META:v2> too"].join(
        "\n",
      ),
    });

    const content = await composeUserText(msg);

    expect(content).toContain("&lt;LILAC_META:v1>");
    expect(content).toContain("&lt;/LILAC_META:v1>");
    expect(content).toContain("&lt;/LILAC_META:v2>");
    expect(content).not.toContain("hello <LILAC_META:v1>");
  });

  it("returns pure assistant text without discord attribution header", async () => {
    const msg = discordMessage({
      userId: "bot",
      userName: "lilac",
      text: '[discord user_id=bot user_name=lilac message_id=m message_time="Jan 01, 00:00"]\nassistant_output',
    });

    const out = await composeMessage(msg);

    expect(out?.role).toBe("assistant");
    expect(typeof out?.content).toBe("string");
    expect(out!.content as string).toBe("assistant_output");
    expect(out!.content as string).not.toContain("[discord user_id=");
  });

  it("registers visible attachments on assistant surface messages", async () => {
    const msg = discordMessage({
      userId: "bot",
      userName: "lilac",
      text: "assistant_output",
      ...withAttachment({
        id: "attachment-1",
        url: "https://cdn.discordapp.com/attachments/1/2/report.pdf",
        filename: "report.pdf",
        mimeType: "application/pdf",
        size: 4,
      }),
    });
    const resources = createRecordingResourceRegistry();

    const out = await composeMessage(msg, { resourceRegistry: resources.registry });

    expect(out?.role).toBe("assistant");
    expect(out?.content).toEqual([
      { type: "text", text: "assistant_output" },
      {
        type: "resource",
        uri: "resource://r1_00000000000000000000000000000001",
        filename: "report.pdf",
        mediaType: "application/pdf",
        size: 4,
      },
    ]);
    expect(resources.registrations[0]?.origin).toEqual({
      version: 1,
      kind: "discord-attachment",
      channelId: "c",
      messageId: "m",
      ordinal: 0,
      attachmentId: "attachment-1",
    });
  });

  it("keeps bot embed-only messages untagged", async () => {
    const msg = discordMessage({
      userId: "other-bot",
      userName: "github-bot",
      text: ["assistant embed title", "assistant embed body"].join("\n\n"),
    });

    const content = await composeUserText(msg);

    expect(content).toContain("assistant embed title\n\nassistant embed body");
    expect(content).toContain(
      formatExpectedSurfaceMetadataLine({
        platform: "discord",
        user_id: "other-bot",
        user_name: "github-bot",
        message_id: "m",
        message_time: new Date(msg.ts).toISOString(),
      }),
    );
    expect(content).not.toContain("[discord_embed]");
  });

  it("labels embed text separately from user-authored text", async () => {
    const msg = discordMessage({
      text: ["check this out", "[discord_embed]", "preview title", "preview description"].join(
        "\n\n",
      ),
      raw: {
        content: "check this out",
        embeds: [
          {
            title: "preview title",
            description: "preview description",
          },
        ],
      },
    });

    const content = await composeUserText(msg);

    expect(content).toContain("check this out");
    expect(content).toContain("[discord_embed]");
    expect(content).toContain("preview title");
    expect(content).toContain("preview description");
    expect(content.indexOf("check this out")).toBeLessThan(content.indexOf("[discord_embed]"));
  });

  it("uses stored tagged text directly", async () => {
    const msg = discordMessage({
      text: "@alice shared this\n\n[discord_embed]\n\npreview title",
      raw: {
        content: "<@123> shared this",
        embeds: [{ title: "preview title" }],
      },
    });

    const content = await composeUserText(msg);

    expect(content).toContain("@alice shared this");
    expect(content).not.toContain("<@123>");
    expect(content).toContain("[discord_embed]");
  });

  it("registers an unknown-size Discord attachment without fetching its bytes", async () => {
    const fetched = spyOn(globalThis, "fetch").mockResolvedValue(new Response("hello"));
    const msg = discordMessage({
      ...withAttachment({
        url: "https://cdn.discordapp.com/attachments/1/2/file.txt",
        filename: "file.txt",
      }),
    });
    const resources = createRecordingResourceRegistry();

    const out = await composeMessage(msg, { resourceRegistry: resources.registry });

    expect(out?.role).toBe("user");
    expect(out?.content).toEqual([
      expect.objectContaining({ type: "text" }),
      {
        type: "resource",
        uri: "resource://r1_00000000000000000000000000000001",
        filename: "file.txt",
      },
    ]);
    expect(resources.registrations).toEqual([
      {
        origin: {
          version: 1,
          kind: "discord-attachment",
          channelId: "c",
          messageId: "m",
          ordinal: 0,
        },
        filename: "file.txt",
      },
    ]);
    expect(fetched).not.toHaveBeenCalled();
  });

  it("keeps labeled embed text before attachment-derived parts", async () => {
    const fetched = spyOn(globalThis, "fetch").mockResolvedValue(new Response("hello"));
    const msg = discordMessage({
      text: ["look", "[discord_embed]", "preview title"].join("\n\n"),
      raw: {
        content: "look",
        embeds: [{ title: "preview title" }],
        discord: {
          attachments: [
            {
              url: "https://cdn.discordapp.com/attachments/1/2/file.txt",
              filename: "file.txt",
            },
          ],
        },
      },
    });

    const out = await composeMessage(msg, {
      resourceRegistry: createRecordingResourceRegistry().registry,
    });

    expect(out?.role).toBe("user");
    expect(out?.content).toEqual([
      { type: "text", text: expect.stringMatching(/look[^]*\[discord_embed\]/u) },
      expect.objectContaining({ type: "resource", filename: "file.txt" }),
    ]);
    expect(fetched).not.toHaveBeenCalled();
  });

  it.each([
    ["application/pdf", "doc.pdf", "%PDF"],
    ["text/plain", "file.txt", "hello"],
    ["application/x-yaml", "config.yaml", "name: lilac\nmode: active\n"],
    ["application/vnd.api+json", "doc.api.json", '{"status":"ok"}'],
  ])("keeps %s attachments resource-only", async (mimeType, filename, body) => {
    const blobStore = mimeType === "application/pdf" ? await getTestBlobStore() : undefined;
    const fetched = spyOn(globalThis, "fetch").mockResolvedValue(new Response(body));
    const msg = discordMessage({
      ...withAttachment({
        url: `https://cdn.discordapp.com/attachments/1/2/${filename}`,
        filename,
        mimeType,
      }),
    });

    const out = await composeMessage(msg, {
      ...(blobStore ? { blobStore } : {}),
      resourceRegistry: createRecordingResourceRegistry().registry,
    });

    expect(out?.role).toBe("user");
    expect(out?.content).toEqual([
      { type: "text", text: expect.not.stringContaining(body) },
      {
        type: "resource",
        uri: "resource://r1_00000000000000000000000000000001",
        filename,
        mediaType: mimeType,
      },
    ]);
    expect(fetched).not.toHaveBeenCalled();
  });

  it("does not reserve request blobs for current Discord attachments", async () => {
    spyOn(globalThis, "fetch").mockResolvedValue(new Response("%PDF"));
    const created = await createMemoryBlobStore();
    if (created.status === "error") throw created.error;
    const blobStore = created.value;
    const startUpload = spyOn(blobStore, "startUpload");
    const startStagedUpload = spyOn(blobStore, "startStagedUpload");
    const msg = discordMessage({
      ...withAttachment({
        url: "https://cdn.discordapp.com/attachments/1/2/doc.pdf",
        filename: "doc.pdf",
        mimeType: "application/pdf",
        size: 4,
      }),
    });

    const composed = await composeMessage(msg, {
      blobStore,
      resourceRegistry: createRecordingResourceRegistry().registry,
    });

    expect(startUpload).not.toHaveBeenCalled();
    expect(startStagedUpload).not.toHaveBeenCalled();
    expect(composed?.content).toEqual([
      expect.objectContaining({ type: "text" }),
      expect.objectContaining({ type: "resource" }),
    ]);
    expect(composed).not.toHaveProperty("inputHandles");
  });

  it("returns a closed registration failure when attachments have no registry", async () => {
    const msg = discordMessage({
      ...withAttachment({
        url: "https://cdn.discordapp.com/attachments/1/2/file.txt",
        filename: "file.txt",
      }),
    });

    const composed = await composeMessageResult(msg);

    expect(composed.status).toBe("error");
    if (composed.status === "error") {
      expect(composed.error).toBeInstanceOf(ResourceStoreFailure);
    }
  });

  it("persists resource identity without signed URLs or attachment IDs in source facts", async () => {
    const signedUrl = "https://cdn.discordapp.com/attachments/1/2/file.txt?sig=secret";
    const attachmentId = "discord-attachment-id";
    const msg = discordMessage({
      ...withAttachment({
        id: attachmentId,
        url: signedUrl,
        filename: "file.txt",
        mimeType: "text/plain",
        size: 12,
      }),
    });
    const admitted: AdmitCoreSurfaceProjection[] = [];
    const resources = createRecordingResourceRegistry();

    await composeMessage(msg, {
      resourceRegistry: resources.registry,
      transcriptStore: createProjectionCapturingStore(admitted),
    });

    expect(admitted).toHaveLength(1);
    expect(admitted[0]?.canonicalMessages[0]?.content).toEqual([
      expect.objectContaining({ type: "text" }),
      {
        type: "resource",
        uri: "resource://r1_00000000000000000000000000000001",
        filename: "file.txt",
        mediaType: "text/plain",
        size: 12,
      },
    ]);
    const serializedFacts = JSON.stringify(admitted[0]?.sourceFacts);
    expect(admitted[0]?.sourceFacts).not.toHaveProperty("attachments");
    expect(serializedFacts).not.toContain(signedUrl);
    expect(serializedFacts).not.toContain(attachmentId);
  });

  it("keeps signed URLs out of binary resource parts", async () => {
    // @ts-expect-error stub fetch
    globalThis.fetch = async () => {
      throw new Error("should not fetch");
    };

    const msg = discordMessage({
      ...withAttachment({
        url: "https://cdn.discordapp.com/attachments/1/2/doc.rtf",
        filename: "doc.rtf",
        mimeType: "application/rtf",
      }),
    });

    const resources = createRecordingResourceRegistry();
    const out = await composeMessage(msg, { resourceRegistry: resources.registry });

    expect(out?.role).toBe("user");
    const content = out!.content as any[];
    expect(content[1].type).toBe("resource");
    expect(content[1].filename).toBe("doc.rtf");
    expect(JSON.stringify(content)).not.toContain("cdn.discordapp.com");
  });

  it("does not download attachment bytes during composition", async () => {
    // @ts-expect-error stub fetch
    globalThis.fetch = async () => {
      throw new Error("network down");
    };

    const msg = discordMessage({
      ...withAttachment({
        url: "https://cdn.discordapp.com/attachments/1/2/note.txt",
        filename: "note.txt",
      }),
    });

    const resources = createRecordingResourceRegistry();
    const out = await composeMessageResult(msg, {
      blobStore: await getTestBlobStore(),
      resourceRegistry: resources.registry,
    });

    expect(out.status).toBe("ok");
    const content = out.match({ ok: (value) => value?.content, err: () => null });
    expect(Array.isArray(content) ? content[1]?.type : null).toBe("resource");
  });

  it("uses forward snapshot content and visible attachments only", async () => {
    const attachment = (path: string, filename: string) => ({
      url: `https://cdn.discordapp.com/attachments/${path}/${filename}`,
      filename,
      mimeType: "image/jpeg",
      size: 10,
    });
    const forward = forwarding({
      content: "Forwarded snapshot text",
      attachments: [{ id: "visible-id", ...attachment("fwd/1", "IMG_VISIBLE.png") }],
    });
    const msg = discordMessage({
      text: "Forwarded snapshot text",
      raw: {
        ...forward.raw,
        attachments: [
          attachment("orig/1", "IMG_1.png"),
          attachment("orig/2", "IMG_2.png"),
          attachment("orig/3", "IMG_3.png"),
        ],
      },
    });
    const resources = createRecordingResourceRegistry();

    const out = await composeMessage(msg, {
      blobStore: await getTestBlobStore(),
      resourceRegistry: resources.registry,
    });

    expect(out?.role).toBe("user");
    expect(out?.content).toEqual([
      { type: "text", text: expect.stringContaining("Forwarded snapshot text") },
      expect.objectContaining({ type: "resource", filename: "IMG_VISIBLE.png" }),
    ]);
    expect(resources.registrations).toEqual([
      {
        origin: {
          version: 1,
          kind: "discord-attachment",
          channelId: "c",
          messageId: "m",
          ordinal: 0,
          attachmentId: "visible-id",
        },
        filename: "IMG_VISIBLE.png",
        declaredMediaType: "image/jpeg",
        reportedByteLength: 10,
      },
    ]);
  });

  it("falls back to top-level attachments when forward snapshot attachments are empty", async () => {
    const forward = forwarding({ content: "Forwarded snapshot text", attachments: [] });
    const msg = discordMessage({
      text: "Forwarded snapshot text",
      raw: {
        ...forward.raw,
        attachments: [
          {
            url: "https://cdn.discordapp.com/attachments/orig/1/IMG_TOP.png",
            filename: "IMG_TOP.png",
            mimeType: "image/png",
            size: 10,
          },
        ],
      },
    });
    const resources = createRecordingResourceRegistry();

    const out = await composeMessage(msg, {
      blobStore: await getTestBlobStore(),
      resourceRegistry: resources.registry,
    });

    expect(out?.role).toBe("user");
    expect(out?.content).toEqual([
      expect.objectContaining({ type: "text" }),
      expect.objectContaining({ type: "resource", filename: "IMG_TOP.png" }),
    ]);
    expect(resources.registrations[0]?.origin).toEqual({
      version: 1,
      kind: "discord-attachment",
      channelId: "c",
      messageId: "m",
      ordinal: 0,
    });
  });

  it("uses forward snapshot embed string description when content is empty", async () => {
    const msg = discordMessage({
      text: ["[discord_embed]", "forwarded embed text"].join("\n\n"),
      ...forwarding({
        content: "",
        embeds: ["forwarded embed text"],
        attachments: [],
      }),
    });

    const content = await composeUserText(msg);

    expect(content).toContain("[discord_embed]");
    expect(content).toContain("forwarded embed text");
  });

  it("uses forward snapshot embed title/description/image when content is empty", async () => {
    const msg = discordMessage({
      text: [
        "[discord_embed]",
        "forwarded title",
        "forwarded description",
        "https://example.com/snapshot-image.png",
      ].join("\n\n"),
      ...forwarding({
        content: "",
        embeds: [
          {
            title: "forwarded title",
            description: "forwarded description",
            fields: [{ name: "internal", value: "skip-for-inbound" }],
            image: { url: "https://example.com/snapshot-image.png" },
            footer: { text: "skip-footer-for-inbound" },
          },
        ],
        attachments: [],
      }),
    });

    const content = await composeUserText(msg);

    expect(content).toContain("[discord_embed]");
    expect(content).toContain("forwarded title");
    expect(content).toContain("forwarded description");
    expect(content).toContain("https://example.com/snapshot-image.png");
    expect(content).not.toContain("skip-for-inbound");
    expect(content).not.toContain("skip-footer-for-inbound");
  });

  it("uses stored tagged forwarded snapshot text directly", async () => {
    const msg = discordMessage({
      text: "@alice forwarded this\n\n[discord_embed]\n\nforwarded title",
      ...forwarding({
        content: "<@123> forwarded this",
        embeds: [{ title: "forwarded title" }],
        attachments: [],
      }),
    });

    const content = await composeUserText(msg);

    expect(content).toContain("@alice forwarded this");
    expect(content).not.toContain("<@123>");
    expect(content).toContain("[discord_embed]");
  });
});

describe("request-composition mention thread context", () => {
  class MultiFakeAdapter extends HistoryAdapter {
    override async getReplyContext(
      msgRef: MsgRef,
      opts?: LimitOpts,
    ): Promise<SurfaceOperationResult<SurfaceMessage[]>> {
      return Result.ok(messagesAround(this.messages, msgRef, opts?.limit ?? 20));
    }
  }

  it("includes replied-to root and merges the user burst ending in a mention", async () => {
    const root = postedMessage("root", "Root", 0, rooter);
    const m1 = postedMessage("m1", "user msg 1", 1000, { ...user1, ...replyTo("root") });
    const m2 = postedMessage("m2", "user msg 2", 1100, user1);
    const m3 = postedMessage("m3", "<@bot> user msg 3", 1200, user1);

    const adapter = new MultiFakeAdapter([root, m1, m2, m3]);

    const out = await composeRequestMessages(adapter, {
      ...discordBot,
      discordUserAliasById: new Map([["u1", "Stanley"]]),
      trigger: { type: "mention", msgRef: m3.ref },
    });

    expect(out.chainMessageIds).toEqual(["root", "m1", "m2", "m3"]);
    expect(out.mergedGroups.length).toBe(3);
    expect(out.mergedGroups[0]?.messageIds).toEqual(["root"]);
    expect(out.mergedGroups[1]?.messageIds).toEqual(["m1", "m2"]);
    expect(out.mergedGroups[2]?.messageIds).toEqual(["m3"]);

    expect(out.messages.length).toBe(3);

    const merged = out.messages[1]?.content;
    const current = out.messages[2]?.content;
    expect(typeof merged).toBe("string");
    expect(typeof current).toBe("string");
    expect(merged as string).toContain("user msg 1");
    expect(merged as string).toContain("user msg 2");
    expect(merged as string).toContain('"user_alias":"Stanley"');
    expect(current as string).toContain("user msg 3");
    expect(current as string).toContain("<@bot>");
    expect(current as string).toContain('"user_alias":"Stanley"');
  });

  it("walks mention context via merged-group heads", async () => {
    const userA = { userId: "uA", userName: "userA" };
    const userB = { userId: "uB", userName: "userB" };
    const b0 = postedMessage("b0", "user B - 0", 0, userB);
    const a1 = postedMessage("a1", "user A - 1", 120_000, { ...userA, ...replyTo("b0") });
    const a2 = postedMessage("a2", "user A - 2", 122_000, userA);
    const b1 = postedMessage("b1", "user B - 1", 240_000, { ...userB, ...replyTo("a2") });
    const b2 = postedMessage("b2", "<@bot> user B - 2", 300_000, userB);
    const adapter = new MultiFakeAdapter([b0, a1, a2, b1, b2]);

    const out = await composeRequestMessages(adapter, {
      ...discordBot,
      trigger: { type: "mention", msgRef: b2.ref },
    });

    expect(out.chainMessageIds).toEqual(["b0", "a1", "a2", "b1", "b2"]);
    expect(out.mergedGroups).toEqual([
      { authorId: "uB", messageIds: ["b0"] },
      { authorId: "uA", messageIds: ["a1", "a2"] },
      { authorId: "uB", messageIds: ["b1"] },
      { authorId: "uB", messageIds: ["b2"] },
    ]);
    expect(out.messages.length).toBe(4);
  });

  it("treats maxDepth as merged-group count when walking reply chains", async () => {
    const root = postedMessage("root", "Root", 0, rooter);
    const a1 = postedMessage("a1", "A1", 1_000, {
      userId: "uA",
      userName: "userA",
      ...replyTo("root"),
    });
    const a2 = postedMessage("a2", "A2", 1_100, { userId: "uA", userName: "userA" });
    const b1 = postedMessage("b1", "B1", 2_000, {
      userId: "uB",
      userName: "userB",
      ...replyTo("a2"),
    });
    const b2 = postedMessage("b2", "B2", 2_100, { userId: "uB", userName: "userB" });

    const adapter = new MultiFakeAdapter([root, a1, a2, b1, b2]);

    const out = await composeRequestMessages(adapter, {
      ...discordBot,
      trigger: { type: "reply", msgRef: b2.ref },
      maxDepth: 2,
    });

    expect(out.chainMessageIds).toEqual(["a1", "a2", "b1", "b2"]);
    expect(out.mergedGroups).toEqual([
      { authorId: "uA", messageIds: ["a1", "a2"] },
      { authorId: "uB", messageIds: ["b1"] },
      { authorId: "uB", messageIds: ["b2"] },
    ]);
  });

  it("uses only the trigger group for mention-time context", async () => {
    const minuteMs = 60_000;

    const m1 = postedMessage("m1", "A", 47 * minuteMs, user1);
    const m2 = postedMessage("m2", "B", 50 * minuteMs, user1);
    const m3 = postedMessage("m3", "<@bot> C", 55 * minuteMs, user1);

    const adapter = new MultiFakeAdapter([m1, m2, m3]);

    const out = await composeRequestMessages(adapter, {
      ...discordBot,
      trigger: { type: "mention", msgRef: m3.ref },
    });

    expect(out.chainMessageIds).toEqual(["m3"]);
    expect(out.mergedGroups).toEqual([{ authorId: "u1", messageIds: ["m3"] }]);

    expect(out.messages.length).toBe(1);
    expect(typeof out.messages[0]?.content).toBe("string");
    const [, body = ""] = String(out.messages[0]!.content).split("\n", 2);
    expect(body).toContain("C");
    expect(body).not.toContain("A");
    expect(body).not.toContain("B");
  });

  it("keeps embed previews labeled in composed request messages", async () => {
    const m1 = postedMessage(
      "m1",
      ["<@bot> check this", "[discord_embed]", "preview title", "preview description"].join("\n\n"),
      0,
      {
        ...user1,
        raw: {
          content: "<@bot> check this",
          embeds: [{ title: "preview title", description: "preview description" }],
          reference: {},
        },
      },
    );

    const out = await composeRequestMessages(new MultiFakeAdapter([m1]), {
      ...discordBot,
      trigger: { type: "mention", msgRef: m1.ref },
    });

    expect(out.messages).toHaveLength(1);
    const content = out.messages[0]?.content;
    expect(content).toContain("check this");
    expect(content).toContain("[discord_embed]");
    expect(content).toContain("preview title");
    expect(content).toContain("preview description");
  });

  it("does not anchor mention context to an older reply outside trigger group", async () => {
    const minuteMs = 60_000;
    const root = postedMessage("root", "Root", 0, rooter);
    const m1 = postedMessage("m1", "old reply", 47 * minuteMs, { ...user1, ...replyTo("root") });
    const m2 = postedMessage("m2", "follow-up", 50 * minuteMs, user1);
    const m3 = postedMessage("m3", "<@bot> new ask", 55 * minuteMs, user1);

    const out = await composeRequestMessages(new MultiFakeAdapter([root, m1, m2, m3]), {
      ...discordBot,
      trigger: { type: "mention", msgRef: m3.ref },
    });

    expect(out.chainMessageIds).toEqual(["m3"]);
    expect(out.mergedGroups).toEqual([{ authorId: "u1", messageIds: ["m3"] }]);
    expect(out.messages.length).toBe(1);
    const merged = out.messages[0]?.content;
    expect(merged).toContain("new ask");
    expect(merged).not.toContain("old reply");
    expect(merged).not.toContain("Root");
  });

  it("treats forwarded references as root and uses forwarded snapshot payload", async () => {
    globalThis.fetch = (async () =>
      new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
        headers: { "content-type": "image/jpeg" },
      })) as unknown as typeof fetch;
    const root = postedMessage("root", "Root should not be expanded", 0, rooter);

    const forwardMention = discordMessage({
      id: "fwd1",
      userId: "u1",
      userName: "user1",
      text: "",
      ts: 1_000,
      raw: {
        reference: {
          type: 1,
          messageId: "root",
          channelId: "c",
        },
        attachments: [
          {
            url: "https://cdn.discordapp.com/attachments/orig/1/IMG_1.png",
            filename: "IMG_1.png",
            mimeType: "image/jpeg",
            size: 10,
          },
          {
            url: "https://cdn.discordapp.com/attachments/orig/2/IMG_2.png",
            filename: "IMG_2.png",
            mimeType: "image/jpeg",
            size: 10,
          },
          {
            url: "https://cdn.discordapp.com/attachments/orig/3/IMG_3.png",
            filename: "IMG_3.png",
            mimeType: "image/jpeg",
            size: 10,
          },
        ],
        messageSnapshots: [
          {
            message: {
              content: "Forwarded snapshot text",
              attachments: [
                {
                  url: "https://cdn.discordapp.com/attachments/fwd/1/IMG_VISIBLE.png",
                  filename: "IMG_VISIBLE.png",
                  mimeType: "image/jpeg",
                  size: 10,
                },
              ],
            },
          },
        ],
      },
    });

    const adapter = new MultiFakeAdapter([root, forwardMention]);
    const resources = createRecordingResourceRegistry();

    const out = await composeRequestMessages(adapter, {
      ...discordBot,
      trigger: { type: "mention", msgRef: forwardMention.ref },
      blobStore: await getTestBlobStore(),
      resourceRegistry: resources.registry,
    });

    expect(out.chainMessageIds).toEqual(["fwd1"]);
    expect(out.messages.length).toBe(1);

    const content = out.messages[0]?.content;
    expect(Array.isArray(content)).toBe(true);

    const parts = content as any[];
    expect(parts[0].type).toBe("text");
    expect(parts[0].text).toContain("Forwarded snapshot text");

    const resourceParts = parts.filter((part) => part?.type === "resource");
    expect(resourceParts).toHaveLength(1);
    expect(resourceParts[0].filename).toBe("IMG_VISIBLE.png");
    expect(resources.registrations[0]?.origin).toEqual({
      version: 1,
      kind: "discord-attachment",
      channelId: "c",
      messageId: "fwd1",
      ordinal: 0,
    });
  });
});

describe("request-composition active channel burst rules", () => {
  class ListFakeAdapter extends HistoryAdapter {
    readonly listMsgCalls: Array<{ limit: number; beforeMessageId?: string }> = [];

    override async listMsg(
      sessionRef: SessionRef,
      opts?: LimitOpts,
    ): Promise<SurfaceOperationResult<SurfaceMessage[]>> {
      const limit = Math.max(1, opts?.limit ?? 50);
      this.listMsgCalls.push({ limit, beforeMessageId: opts?.beforeMessageId });
      const before = opts?.beforeMessageId;
      const beforeMessage = before
        ? this.messages.find(
            (m) => m.session.channelId === sessionRef.channelId && m.ref.messageId === before,
          )
        : null;
      const inChannel = this.messages.filter((m) => {
        if (m.session.channelId !== sessionRef.channelId) return false;
        if (!beforeMessage) return true;
        if (m.ts < beforeMessage.ts) return true;
        if (m.ts > beforeMessage.ts) return false;
        return m.ref.messageId < beforeMessage.ref.messageId;
      });
      // Ordering doesn't matter; composeRecentChannelMessages sorts.
      return Result.ok(inChannel.slice(Math.max(0, inChannel.length - limit)));
    }
  }

  function makeSequentialActiveMessages(input: {
    count: number;
    latestText?: string;
    gapAfterId?: number;
  }): SurfaceMessage[] {
    const anchorTs = 10_000_000;

    return Array.from({ length: input.count }, (_, index) => {
      const id = index + 1;
      const ts =
        input.gapAfterId && id <= input.gapAfterId
          ? anchorTs - 3 * 60 * 60 * 1000 - (input.gapAfterId - id) * 1_000
          : anchorTs - (input.count - id) * 1_000;

      const text = id === input.count ? (input.latestText ?? `msg_${id}`) : `msg_${id}`;
      return postedMessage(String(id), text, ts, id % 3 === 0 ? bot : {});
    });
  }

  it("stops active history fetch at the first 16-message rung when prompt limit is filled", async () => {
    const adapter = new ListFakeAdapter(makeSequentialActiveMessages({ count: 40 }));

    const out = await composeChannel(adapter, { limit: 8, triggerMsgRef: discordRef("40") });

    expect(out.chainMessageIds).toEqual(idRange(33, 40));
    expect(adapter.listMsgCalls).toEqual([{ limit: 16, beforeMessageId: "40" }]);
  });

  it("tells the model how many new messages it leaves out", async () => {
    const adapter = new ListFakeAdapter(makeSequentialActiveMessages({ count: 12 }));
    const burst = { limit: 8, triggerMsgRef: discordRef("12") };

    const cut = await composeChannel(adapter, { ...burst, currentMessageIds: idRange(1, 12) });
    expect(cut.chainMessageIds).toEqual(idRange(5, 12));
    expect(cut.messages[0]?.content).toContain(
      "4 new messages were left out of this request, from message_id 1 to 4.",
    );
    expect(cut.corePrimaryLineage.currentCanonicalStart).toBe(0);

    const whole = await composeChannel(adapter, { ...burst, currentMessageIds: idRange(5, 12) });
    expect(combinedText(whole.messages)).not.toContain("left out");
  });

  it("tells the model about new messages outside the thread that it follows", async () => {
    const adapter = new ListFakeAdapter([
      postedMessage("1", "the root", 1, bot),
      postedMessage("2", "an unrelated remark", 2, user1),
      postedMessage("3", "a reply", 3, replyTo("1")),
    ]);

    const out = await composeChannel(adapter, {
      triggerMsgRef: discordRef("3"),
      currentMessageIds: ["2", "3"],
    });

    expect(combinedText(out.messages)).not.toContain("an unrelated remark");
    expect(combinedText(out.messages)).toContain("1 new message was left out of this request");
  });

  it("stops active history fetch at the first 16-message rung when a gap cutoff is already visible", async () => {
    const msgs = makeSequentialActiveMessages({ count: 40, gapAfterId: 24 });
    const adapter = new ListFakeAdapter(msgs);

    const out = await composeChannel(adapter, { triggerMsgRef: discordRef("40") });

    expect(out.chainMessageIds).toEqual(idRange(25, 40));
    expect(adapter.listMsgCalls).toEqual([{ limit: 16, beforeMessageId: "40" }]);
  });

  it("ramps active history fetch from 16 to 48 when more live context is needed", async () => {
    const adapter = new ListFakeAdapter(makeSequentialActiveMessages({ count: 80 }));

    const out = await composeChannel(adapter, { limit: 40, triggerMsgRef: discordRef("80") });

    expect(out.chainMessageIds).toEqual(idRange(41, 80));
    expect(adapter.listMsgCalls).toEqual([
      { limit: 16, beforeMessageId: "80" },
      { limit: 32, beforeMessageId: "64" },
    ]);
  });

  it("ramps active history fetch from 16 to 48 to 112 when needed", async () => {
    const msgs = makeSequentialActiveMessages({ count: 160 });
    const adapter = new ListFakeAdapter(msgs);

    const out = await composeChannel(adapter, { limit: 100, triggerMsgRef: discordRef("160") });

    expect(out.chainMessageIds).toEqual(idRange(61, 160));
    expect(adapter.listMsgCalls).toEqual([
      { limit: 16, beforeMessageId: "160" },
      { limit: 32, beforeMessageId: "144" },
      { limit: 64, beforeMessageId: "112" },
    ]);
  });

  it("ramps active history fetch to the 200-message cap for large continue expansions", async () => {
    const msgs = makeSequentialActiveMessages({
      count: 220,
      latestText: "!cont=200 current request",
    });
    const adapter = new ListFakeAdapter(msgs);

    const out = await composeChannel(adapter, { limit: 8, triggerMsgRef: discordRef("220") });

    expect(out.chainMessageIds).toEqual(idRange(20, 220));
    expect(adapter.listMsgCalls).toEqual([
      { limit: 16, beforeMessageId: "220" },
      { limit: 32, beforeMessageId: "204" },
      { limit: 64, beforeMessageId: "172" },
      { limit: 88, beforeMessageId: "108" },
    ]);
  });

  it("stops at the first rung when a visible continue is already fully satisfied", async () => {
    const msgs = makeSequentialActiveMessages({ count: 80, latestText: "!cont=2 current request" });
    const adapter = new ListFakeAdapter(msgs);

    const out = await composeChannel(adapter, { limit: 40, triggerMsgRef: discordRef("80") });

    expect(out.chainMessageIds).toEqual(["78", "79", "80"]);
    expect(adapter.listMsgCalls).toEqual([{ limit: 16, beforeMessageId: "80" }]);
  });

  it("ramps active history fetch to the cap for recursive continue expansions", async () => {
    const msgs = makeSequentialActiveMessages({
      count: 220,
      latestText: "!cont=2 current request",
    });
    msgs[217] = { ...msgs[217]!, text: "!cont=200 earlier reopen" };
    const adapter = new ListFakeAdapter(msgs);

    const out = await composeChannel(adapter, { limit: 8, triggerMsgRef: discordRef("220") });

    expect(out.chainMessageIds).toEqual(idRange(20, 220));
    expect(adapter.listMsgCalls).toEqual([
      { limit: 16, beforeMessageId: "220" },
      { limit: 32, beforeMessageId: "204" },
      { limit: 64, beforeMessageId: "172" },
      { limit: 88, beforeMessageId: "108" },
    ]);
  });

  it("stops at the first rung when a divider already bounds a large continue", async () => {
    const msgs = makeSequentialActiveMessages({
      count: 220,
      latestText: "!cont=200 current request",
    });
    msgs[209] = { ...msgs[209]!, ...bot, text: "[LILAC_SESSION_DIVIDER] (by user)" };
    const adapter = new ListFakeAdapter(msgs);

    const out = await composeChannel(adapter, { limit: 8, triggerMsgRef: discordRef("220") });

    expect(out.chainMessageIds).toEqual(idRange(211, 220));
    expect(adapter.listMsgCalls).toEqual([{ limit: 16, beforeMessageId: "220" }]);
  });

  it("includes a replied-to message's image (active mode, mention trigger)", async () => {
    const image = postedMessage("1", "look at this", 10_000_000, {
      ...rooter,
      ...withAttachment({
        url: "https://cdn.discordapp.com/attachments/1/2/photo.png",
        filename: "photo.png",
        mimeType: "image/png",
      }),
    });
    const reply = postedMessage("2", "<@bot> what is this?", 10_001_000, {
      ...user1,
      ...replyTo("1"),
    });

    const out = await composeChannel(new ListFakeAdapter([image, reply]), {
      triggerMsgRef: reply.ref,
      triggerType: "mention",
      discordUserAliasById: new Map([["u1", "Stanley"]]),
      resourceRegistry: createRecordingResourceRegistry().registry,
    });

    expect(out.chainMessageIds).toEqual(["1", "2"]);
    expect(
      out.messages.flatMap((message) =>
        Array.isArray(message.content)
          ? message.content.filter((part) => part.type === "resource")
          : [],
      ),
    ).toEqual([expect.objectContaining({ mediaType: "image/png", filename: "photo.png" })]);
    expect(out.messages[1]?.content).toContain('"user_alias":"Stanley"');
  });

  it.each([
    ["non-trigger", undefined],
    ["mention trigger", "mention"],
  ] as const)("stops at >3h age cutoff (active mode, %s)", async (_, triggerType) => {
    const anchorTs = 10_000_000;
    const adapter = new ListFakeAdapter([
      postedMessage("7", "msg_7", anchorTs - (3 * 60 * 60 * 1000 + 1)),
      postedMessage("8", "msg_8", anchorTs - 90 * 60 * 1000),
      postedMessage("9", "msg_9", anchorTs - 30 * 60 * 1000),
      postedMessage("10", "<@bot> msg_10", anchorTs),
    ]);

    const out = await composeChannel(adapter, { triggerMsgRef: discordRef("10"), triggerType });

    expect(out.chainMessageIds).toEqual(["8", "9", "10"]);
  });

  it("includes user alias in recent-channel attribution header when configured", async () => {
    const msg = postedMessage("m1", "hello", 1000, { userId: "u1", userName: "discord-user" });

    const out = await composeChannel(new ListFakeAdapter([msg]), {
      limit: 8,
      discordUserAliasById: new Map([["u1", "Stanley"]]),
    });

    expect(out.messages.length).toBe(1);
    expect(out.messages[0]?.content).toContain('"user_alias":"Stanley"');
  });

  it("uses pure assistant surface text without discord attribution header", async () => {
    const anchorTs = 10_000_000;
    const header = formatExpectedSurfaceMetadataLine({
      platform: "discord",
      user_id: "bot",
      user_name: "lilac",
      message_id: "b1",
      message_time: new Date(anchorTs - 1_000).toISOString(),
    });
    const adapter = new ListFakeAdapter([
      postedMessage("b1", `${header}\nassistant_surface`, anchorTs - 1_000, bot),
      postedMessage("u1", "latest", anchorTs),
    ]);

    const out = await composeChannel(adapter, { triggerMsgRef: discordRef("u1") });

    expect(out.messages.find((m) => m.role === "assistant")?.content).toBe("assistant_surface");
  });

  it.each([
    ["non-trigger", undefined],
    ["mention trigger", "mention"],
  ] as const)("stops at >2h silence gap cutoff (active mode, %s)", async (_, triggerType) => {
    const anchorTs = 10_000_000;
    const adapter = new ListFakeAdapter([
      postedMessage("8", "gap_too_large", anchorTs - 3 * 60 * 60 * 1000),
      postedMessage("9", "ok_9", anchorTs - 30 * 60 * 1000),
      postedMessage("10", "<@bot> ok_10", anchorTs),
    ]);

    const out = await composeChannel(adapter, { triggerMsgRef: discordRef("10"), triggerType });

    expect(out.chainMessageIds).toEqual(["9", "10"]);
  });

  it("keeps the normal active window at exactly the requested limit without !cont", async () => {
    const anchorTs = 10_000_000;
    const adapter = new ListFakeAdapter([
      postedMessage("1", "msg_1", anchorTs - 3_000),
      postedMessage("2", "msg_2", anchorTs - 2_000),
      postedMessage("3", "msg_3", anchorTs - 1_000),
      postedMessage("4", "msg_4", anchorTs),
    ]);

    const out = await composeChannel(adapter, { limit: 2, triggerMsgRef: discordRef("4") });

    expect(out.chainMessageIds).toEqual(["3", "4"]);
  });

  it("expands active context when current message uses bare !continue", async () => {
    const anchorTs = 10_000_000;
    const adapter = new ListFakeAdapter([
      postedMessage("1", "old_1", anchorTs - 4 * 60 * 60 * 1000),
      postedMessage("2", "old_2", anchorTs - (3 * 60 * 60 * 1000 + 1)),
      postedMessage("3", "bot_old", anchorTs - 2 * 60 * 60 * 1000, bot),
      postedMessage("4", "recent_4", anchorTs - 30 * 60 * 1000),
      postedMessage("5", "!continue current request", anchorTs),
    ]);

    const out = await composeChannel(adapter, { limit: 8, triggerMsgRef: discordRef("5") });

    expect(out.chainMessageIds).toEqual(["1", "2", "3", "4", "5"]);
    const combined = combinedText(out.messages);
    expect(combined).not.toContain("!cont");
    expect(combined).toContain("current request");
  });

  it("strips echoed surface metadata headers from merged assistant chunks", async () => {
    const anchorTs = 10_000_000;

    const bot1 = discordMessage({
      id: "b1",
      userId: "bot",
      userName: "lilac",
      text: `${formatExpectedSurfaceMetadataLine({
        platform: "discord",
        user_id: "bot",
        user_name: "lilac",
        message_id: "b1",
        message_time: new Date(anchorTs - 2_000).toISOString(),
      })}\nassistant_one`,
      ts: anchorTs - 2_000,
      raw: { reference: {} },
    });

    const bot2 = discordMessage({
      id: "b2",
      userId: "bot",
      userName: "lilac",
      text: `${formatExpectedSurfaceMetadataLine({
        platform: "discord",
        user_id: "bot",
        user_name: "lilac",
        message_id: "b2",
        message_time: new Date(anchorTs - 1_000).toISOString(),
      })}\nassistant_two`,
      ts: anchorTs - 1_000,
      raw: { reference: {} },
    });

    const user = postedMessage("u1", "latest", anchorTs);

    const adapter = new ListFakeAdapter([bot1, bot2, user]);

    const out = await composeChannel(adapter, { triggerMsgRef: user.ref });

    const assistant = out.messages.find((m) => m.role === "assistant");
    expect(assistant).toBeDefined();
    expect(typeof assistant!.content).toBe("string");
    expect(assistant!.content as string).toContain("assistant_one");
    expect(assistant!.content as string).toContain("assistant_two");
    expect(assistant!.content as string).not.toContain("[discord user_id=");
    expect(assistant!.content as string).not.toContain("<LILAC_META:v1>");
  });

  it("keeps visible !cont directives sticky and expands them recursively for later plain active messages", async () => {
    const msgs = [
      postedMessage("1", "start", 1),
      postedMessage("2", "assistant one", 2, bot),
      postedMessage("3", "!cont=2 reopen deeper", 3),
      postedMessage("4", "assistant two", 4, bot),
      postedMessage("5", "!cont=2 reopen", 5),
      postedMessage("6", "assistant three", 6, bot),
      postedMessage("7", "plain follow-up", 7),
    ];

    const adapter = new ListFakeAdapter(msgs);

    const out = await composeChannel(adapter, { limit: 3, triggerMsgRef: discordRef("7") });

    expect(out.chainMessageIds).toEqual(["1", "2", "3", "4", "5", "6", "7"]);
  });

  it("expands all visible !cont directives when multiple directives are present", async () => {
    const adapter = new ListFakeAdapter([
      postedMessage("1", "!cont=5 wide", 1),
      postedMessage("2", "assistant one", 2, bot),
      postedMessage("3", "middle user", 3),
      postedMessage("4", "assistant two", 4, bot),
      postedMessage("5", "!cont=2 narrow", 5),
      postedMessage("6", "current", 6),
    ]);

    const out = await composeChannel(adapter, { limit: 8, triggerMsgRef: discordRef("6") });

    expect(out.chainMessageIds).toEqual(["1", "2", "3", "4", "5", "6"]);
  });

  it("ignores sticky !cont on reply-thread messages while still stripping it", async () => {
    const msgs = [
      postedMessage("1", "before", 1),
      postedMessage("2", "!cont=2 reopen", 2, replyTo("1")),
      postedMessage("3", "assistant", 3, bot),
      postedMessage("4", "plain follow-up", 4),
    ];

    const adapter = new ListFakeAdapter(msgs);

    const out = await composeChannel(adapter, { limit: 3, triggerMsgRef: discordRef("4") });

    expect(out.chainMessageIds).toEqual(["2", "3", "4"]);

    const combined = combinedText(out.messages);
    expect(combined).toContain("reopen");
    expect(combined).not.toContain("!cont=");
  });

  it("applies an old reachable checkpoint before transcript-age fallback", async () => {
    const anchorTs = 10_000_000;
    const adapter = new ListFakeAdapter([
      postedMessage("old-user", "RAW_ANCESTOR", anchorTs - 2.5 * 60 * 60 * 1000),
      postedMessage("checkpoint", "RAW_CHECKPOINT_OUTPUT", anchorTs - 2 * 60 * 60 * 1000, bot),
      postedMessage("descendant", "EXACT_DESCENDANT", anchorTs - 60 * 60 * 1000),
      postedMessage("trigger", "CURRENT_REQUEST", anchorTs),
    ]);
    const transcriptStore = transcriptStoreFor((input) => {
      if (input.messageId !== "checkpoint") return null;
      return {
        requestId: "checkpoint-request",
        sessionId: "c",
        requestClient: "discord",
        createdTs: 0,
        updatedTs: 0,
        messages: [{ role: "user", content: "PERSISTED_CHECKPOINT" }],
        contextMeta: { type: "compaction", formatVersion: 1 },
        promptMessageIds: ["old-user"],
      };
    });

    const out = await composeChannel(adapter, {
      limit: 8,
      transcriptStore,
      triggerMsgRef: discordRef("trigger"),
    });

    const text = JSON.stringify(out.messages);
    expect(text).toContain("PERSISTED_CHECKPOINT");
    expect(text).toContain("EXACT_DESCENDANT");
    expect(text).toContain("CURRENT_REQUEST");
    expect(text).not.toContain("RAW_ANCESTOR");
    expect(text).not.toContain("RAW_CHECKPOINT_OUTPUT");
    expect(text).not.toContain("formatVersion");
  });

  it.each([
    ["", undefined],
    [" (mention trigger)", "mention"],
  ] as const)(
    "uses assistant-only transcript fallback for bot messages older than 1h%s",
    async (_, triggerType) => {
      const anchorTs = 10_000_000;

      const msgs = [
        postedMessage("8", "old bot text", anchorTs - 2 * 60 * 60 * 1000, bot),
        postedMessage("9", "recent bot text", anchorTs - 30 * 60 * 1000, bot),
        postedMessage("10", "<@bot> user_10", anchorTs),
      ];

      const lookupCounts = new Map<string, number>();
      const transcriptStore = transcriptStoreFor((input) => {
        lookupCounts.set(input.messageId, (lookupCounts.get(input.messageId) ?? 0) + 1);
        const expanded = (content: string): StoredMessageV1[] => [{ role: "assistant", content }];
        if (input.messageId === "8") {
          return {
            requestId: "r8",
            sessionId: "c",
            requestClient: "discord",
            createdTs: 0,
            updatedTs: 0,
            messages: [
              {
                role: "assistant",
                content: [
                  {
                    type: "tool-call",
                    toolCallId: "call-old",
                    toolName: "bash",
                    input: { command: "pwd" },
                  },
                  {
                    type: "text",
                    text: '[discord user_id=bot user_name=lilac message_id=old message_time="Jan 01, 00:00"]\nFALLBACK_OLD',
                  },
                ],
              },
              {
                role: "tool",
                content: [
                  {
                    type: "tool-result",
                    toolCallId: "call-old",
                    toolName: "bash",
                    output: { type: "text", value: "/tmp" },
                  },
                ],
              },
            ],
          };
        }
        if (input.messageId === "9") {
          return {
            requestId: "r9",
            sessionId: "c",
            requestClient: "discord",
            createdTs: 0,
            updatedTs: 0,
            messages: expanded("EXPANDED_RECENT"),
          };
        }
        return null;
      });

      const adapter = new ListFakeAdapter(msgs);

      const out = await composeChannel(adapter, {
        transcriptStore,
        triggerMsgRef: discordRef("10"),
        triggerType,
      });

      const text = combinedText(out.messages);
      const assistantText = out.messages
        .filter((m) => m.role === "assistant" && typeof m.content === "string")
        .map((m) => m.content as string)
        .join("\n");

      expect(text).toContain("EXPANDED_RECENT");
      expect(text).toContain("FALLBACK_OLD");
      expect(text).not.toContain("old bot text");
      expect(assistantText).not.toContain("tool-call");
      expect(assistantText).not.toContain("[discord user_id=");
      expect(lookupCounts).toEqual(
        new Map([
          ["8", 1],
          ["9", 1],
        ]),
      );
    },
  );

  it("treats mention that is a reply as an explicit reply chain", async () => {
    const root = postedMessage("root", "old bot text", 0, bot);

    const replyMention = discordMessage({
      id: "m1",
      text: "<@bot> continuing",
      // "Too old" for active-burst cutoffs if they applied.
      ts: 10_000_000,
      raw: { reference: { messageId: "root", channelId: "c" } },
    });

    class ReplyChainAdapter extends HistoryAdapter {
      override async listMsg(
        _sessionRef: SessionRef,
        _opts?: LimitOpts,
      ): Promise<SurfaceOperationResult<SurfaceMessage[]>> {
        return Result.ok([]);
      }
    }

    const transcriptStore = transcriptStoreFor((input) => {
      if (input.messageId !== "root") return null;
      return {
        requestId: "rroot",
        sessionId: "c",
        requestClient: "discord",
        createdTs: 0,
        updatedTs: 0,
        messages: [{ role: "assistant", content: "EXPANDED_ROOT" }],
        contextMeta: { type: "compaction", formatVersion: 1 },
      };
    });

    const adapter = new ReplyChainAdapter([root, replyMention]);

    const out = await composeChannel(adapter, {
      transcriptStore,
      triggerMsgRef: replyMention.ref,
      triggerType: "mention",
    });

    expect(out.chainMessageIds).toEqual(["root", "m1"]);

    const combined = combinedText(out.messages);
    expect(combined).toContain("EXPANDED_ROOT");
    expect(combined).not.toContain("old bot text");

    const explicit = await composeRequestMessages(adapter, {
      ...discordBot,
      transcriptStore,
      trigger: { type: "reply", msgRef: replyMention.ref },
    });
    const explicitCombined = JSON.stringify(explicit.messages);
    expect(explicitCombined).toContain("EXPANDED_ROOT");
    expect(explicitCombined).toContain("continuing");
    expect(explicitCombined).not.toContain("old bot text");
  });
});

describe("request-composition system message filtering", () => {
  class RawListAdapter extends HistoryAdapter {
    override async listMsg(
      sessionRef: SessionRef,
      _opts?: LimitOpts,
    ): Promise<SurfaceOperationResult<SurfaceMessage[]>> {
      return Result.ok(this.messages.filter((m) => m.session.channelId === sessionRef.channelId));
    }
  }

  it("excludes non-chat/system surface messages from default model context", async () => {
    const msgs = [
      postedMessage("1", "hello", 1, { raw: { discord: { isChat: true } } }),
      postedMessage("sys", "created a thread", 2, { raw: { discord: { isChat: false } } }),
      postedMessage("2", "world", 3, { raw: { discord: { isChat: true } } }),
    ];

    const adapter = new RawListAdapter(msgs);

    const out = await composeChannel(adapter);

    expect(out.chainMessageIds).toEqual(["1", "2"]);

    const combined = combinedText(out.messages);

    expect(combined).toContain("hello");
    expect(combined).toContain("world");
    expect(combined).not.toContain("created a thread");
  });

  it("returns null for a single message when message is not chat", async () => {
    const msg = postedMessage("sys", "created a thread", 0, {
      raw: { discord: { isChat: false } },
    });

    const out = await composeMessage(msg);

    expect(out).toBe(null);
  });
});

describe("request-composition session divider", () => {
  class DividerAdapter extends HistoryAdapter {
    override async getSelf(): Promise<SurfaceSelf> {
      return { platform: "discord", userId: "bot", userName: "lilac" };
    }

    override async listMsg(
      sessionRef: SessionRef,
      opts?: LimitOpts,
    ): Promise<SurfaceOperationResult<SurfaceMessage[]>> {
      const inChannel = this.messages
        .filter((m) => m.session.channelId === sessionRef.channelId)
        .slice()
        .sort((a, b) => a.ts - b.ts);

      let filtered = inChannel;
      if (opts?.beforeMessageId) {
        const before = inChannel.find((m) => m.ref.messageId === opts.beforeMessageId);
        if (before) {
          filtered = filtered.filter((m) => m.ts < before.ts);
        }
      }

      if (opts?.afterMessageId) {
        const after = inChannel.find((m) => m.ref.messageId === opts.afterMessageId);
        if (after) {
          filtered = filtered.filter((m) => m.ts > after.ts);
        }
      }

      const limit = Math.max(1, opts?.limit ?? 50);
      return Result.ok(filtered.slice(Math.max(0, filtered.length - limit)));
    }
  }

  it("uses only the current trigger when optional reply context is unavailable", async () => {
    const failure = new SurfaceUnavailable({
      platform: "discord",
      operation: "get-reply-context",
      message: "reply context unavailable",
    });
    const trigger = postedMessage("trigger", "current trigger", 1, { userName: undefined });
    class TransientContextAdapter extends DividerAdapter {
      override async getReplyContext(): Promise<SurfaceOperationResult<SurfaceMessage[]>> {
        return Result.err(failure);
      }
    }
    const adapter = new TransientContextAdapter([trigger]);

    const reply = await composeRequestMessages(adapter, {
      ...discordBot,
      trigger: { type: "reply", msgRef: trigger.ref },
    });

    expect(reply.chainMessageIds).toEqual(["trigger"]);
    expect(JSON.stringify(reply.messages)).toContain("current trigger");
  });

  it("falls back through optional reply planners without hiding later reads", async () => {
    const trigger = postedMessage("trigger", "current trigger", 1, { userName: undefined });
    const plannerFailure = new SurfacePermissionDenied({
      platform: "discord",
      operation: "plan-reply-chain",
      message: "planner unavailable",
    });
    class PlannerFallbackAdapter extends DividerAdapter {
      replyPlannerCalls = 0;
      mergePlannerCalls = 0;

      override async planReplyChain(): Promise<SurfaceOperationResult<readonly MsgRef[]>> {
        this.replyPlannerCalls += 1;
        return Result.err(plannerFailure);
      }

      override async planMergeBlockEndingAt(): Promise<SurfaceOperationResult<readonly MsgRef[]>> {
        this.mergePlannerCalls += 1;
        return Result.err(plannerFailure);
      }
    }
    const adapter = new PlannerFallbackAdapter([trigger]);

    const reply = await composeRequestMessages(adapter, {
      ...discordBot,
      trigger: { type: "reply", msgRef: trigger.ref },
    });

    expect(reply.chainMessageIds).toEqual(["trigger"]);
    expect(adapter.replyPlannerCalls).toBe(1);
    expect(adapter.mergePlannerCalls).toBe(1);
  });

  it("propagates failures while reading a successful reply-chain plan", async () => {
    const trigger = postedMessage("trigger", "current trigger", 2, {
      userName: undefined,
      ...replyTo("parent"),
    });
    const readFailure = new SurfaceUnavailable({
      platform: "discord",
      operation: "read-message",
      message: "planned history unavailable",
    });
    class PlannedReadFailureAdapter extends DividerAdapter {
      override async planReplyChain(): Promise<SurfaceOperationResult<readonly MsgRef[]>> {
        return Result.ok([
          { platform: "discord", channelId: "c", messageId: "parent" },
          trigger.ref,
        ]);
      }

      override async readMsg(
        msgRef: MsgRef,
      ): Promise<SurfaceOperationResult<SurfaceMessage | null>> {
        if (msgRef.messageId === "parent") return Result.err(readFailure);
        return await super.readMsg(msgRef);
      }
    }
    const adapter = new PlannedReadFailureAdapter([trigger]);

    const reply = await composeRequestMessagesResult(adapter, {
      ...discordBot,
      trigger: { type: "reply", msgRef: trigger.ref },
    });

    expect(reply).toEqual(Result.err(readFailure));
  });

  it("cuts off recent context at the most recent divider", async () => {
    const chat = { raw: { discord: { isChat: true } } };
    const adapter = new DividerAdapter([
      postedMessage("1", "before", 1, chat),
      postedMessage("d", "[LILAC_SESSION_DIVIDER] (by user)", 2, { ...bot, ...chat }),
      postedMessage("2", "after_1", 3, chat),
      postedMessage("3", "after_2", 4, chat),
    ]);

    const out = await composeChannel(adapter, { limit: 50 });

    expect(out.chainMessageIds).toEqual(["2", "3"]);
    const combined = combinedText(out.messages);
    expect(combined).toContain("after_1");
    expect(combined).toContain("after_2");
    expect(combined).not.toContain("LILAC_SESSION_DIVIDER");
    expect(combined).not.toContain("before");
  });

  it("does not cut off context at divider from a different bot id", async () => {
    const msgs = [
      postedMessage("1", "before", 1, { raw: { discord: { isChat: true } } }),
      postedMessage("d_other", "[LILAC_SESSION_DIVIDER] (by user)", 2, {
        userId: "bot_other",
        userName: "lilac-other",
        raw: { discord: { isChat: true } },
      }),
      postedMessage("2", "after_1", 3, { raw: { discord: { isChat: true } } }),
      postedMessage("3", "after_2", 4, { raw: { discord: { isChat: true } } }),
    ];

    const adapter = new DividerAdapter(msgs);
    const out = await composeChannel(adapter, { limit: 50 });

    expect(out.chainMessageIds).toEqual(["1", "2", "3"]);
    const combined = combinedText(out.messages);
    expect(combined).toContain("before");
    expect(combined).toContain("after_1");
    expect(combined).toContain("after_2");
    expect(combined).not.toContain("LILAC_SESSION_DIVIDER");
  });

  it("still recognizes legacy divider format for cutoff", async () => {
    const msgs = [
      postedMessage("1", "before", 1, { raw: { discord: { isChat: true } } }),
      postedMessage("d", "--- Session Divider ---\n[LILAC_SESSION_DIVIDER]", 2, {
        ...bot,
        raw: { discord: { isChat: true } },
      }),
      postedMessage("2", "after_1", 3, { raw: { discord: { isChat: true } } }),
    ];

    const adapter = new DividerAdapter(msgs);
    const out = await composeChannel(adapter, { limit: 50 });

    expect(out.chainMessageIds).toEqual(["2"]);
    const combined = combinedText(out.messages);
    expect(combined).toContain("after_1");
    expect(combined).not.toContain("before");
    expect(combined).not.toContain("LILAC_SESSION_DIVIDER");
  });

  function createAnchoredDividerFixture() {
    const root = postedMessage("root", "Root", 1, rooter);
    const divider = postedMessage("div", "[LILAC_SESSION_DIVIDER] (by user)", 50, bot);
    const m1 = postedMessage("m1", "user msg 1", 100, { ...user1, ...replyTo("root") });
    const m2 = postedMessage("m2", "user msg 2", 110, user1);
    const m3 = postedMessage("m3", "<@bot> user msg 3", 120, { ...user1, ...replyTo("m2") });
    class MentionDividerAdapter extends DividerAdapter {
      override async getReplyContext(
        msgRef: MsgRef,
        opts?: LimitOpts,
      ): Promise<SurfaceOperationResult<SurfaceMessage[]>> {
        return Result.ok(messagesAround(this.messages, msgRef, opts?.limit ?? 50));
      }
    }
    const adapter = new MentionDividerAdapter([root, divider, m1, m2, m3]);

    return {
      adapter,
      compose: () =>
        composeChannel(adapter, { limit: 50, triggerMsgRef: m3.ref, triggerType: "mention" }),
    };
  }

  it("cuts off anchored mention-thread context at the most recent divider", async () => {
    const { compose } = createAnchoredDividerFixture();
    const out = await compose();

    expect(out.chainMessageIds).toEqual(["m1", "m2", "m3"]);
    const combined = combinedText(out.messages);
    expect(combined).toContain("user msg 1");
    expect(combined).toContain("user msg 2");
    expect(combined).toContain("user msg 3");
    expect(combined).not.toContain("Root");
    expect(combined).not.toContain("LILAC_SESSION_DIVIDER");
  });

  it("keeps an explicit reply chain across a divider", async () => {
    const { adapter } = createAnchoredDividerFixture();

    const out = await composeRequestMessages(adapter, {
      ...discordBot,
      trigger: { type: "reply", msgRef: discordRef("m3") },
    });

    expect(out.chainMessageIds).toEqual(["root", "m1", "m2", "m3"]);
    const combined = combinedText(out.messages);
    expect(combined).toContain("Root");
    expect(combined).toContain("user msg 1");
    expect(combined).toContain("user msg 2");
    expect(combined).not.toContain("LILAC_SESSION_DIVIDER");
  });

  it.each([
    new SurfaceRateLimited({
      platform: "discord",
      operation: "list-messages",
      message: "divider lookup rate limited",
    }),
    new SurfaceUnavailable({
      platform: "discord",
      operation: "list-messages",
      message: "divider lookup unavailable",
    }),
    new SurfacePermissionDenied({
      platform: "discord",
      operation: "list-messages",
      message: "divider lookup denied",
    }),
    new SurfaceOperationUnsupported({
      platform: "discord",
      operation: "list-messages",
      message: "divider lookup unsupported",
    }),
  ])("continues an anchored chain without a divider for $error._tag", async (failure) => {
    const { adapter, compose } = createAnchoredDividerFixture();
    spyOn(adapter, "listMsg").mockResolvedValue(Result.err(failure));

    const out = await compose();

    expect(out.chainMessageIds).toEqual(["root", "m1", "m2", "m3"]);
  });
});

describe("request-composition of answers and the messages that joined them", () => {
  const START = Date.UTC(2026, 0, 1);
  const idAt = (seconds: number) =>
    SnowflakeUtil.generate({ timestamp: START + seconds * 1000, increment: 0n }).toString();
  const messageAt = (seconds: number, text: string, overrides = {}) =>
    postedMessage(idAt(seconds), text, START + seconds * 1000, { ...user1, ...overrides });

  class ChannelAdapter extends HistoryAdapter {
    override async getReplyContext(
      msgRef: MsgRef,
      opts?: LimitOpts,
    ): Promise<SurfaceOperationResult<SurfaceMessage[]>> {
      return Result.ok(messagesAround(this.messages, msgRef, opts?.limit ?? 20));
    }

    override async listMsg(
      _sessionRef: SessionRef,
      opts?: LimitOpts,
    ): Promise<SurfaceOperationResult<SurfaceMessage[]>> {
      const before = opts?.beforeMessageId;
      return Result.ok(
        this.messages.filter(({ ref }) => !before || BigInt(ref.messageId) < BigInt(before)),
      );
    }
  }

  function answerOf(
    requestId: string,
    endedAt: number,
    messages: StoredMessageV1[],
  ): TranscriptSnapshot {
    return {
      requestId,
      sessionId: "c",
      requestClient: "discord",
      createdTs: START,
      updatedTs: START + endedAt * 1000,
      messages,
    };
  }

  const said = (content: string): StoredMessageV1 => ({ role: "assistant", content });

  // The first answer takes a minute, and the user replies to it meanwhile.
  const question = messageAt(1, "QUESTION");
  const slowAnswer = messageAt(2, "SLOW", { ...bot, ...replyTo(question.ref.messageId) });
  const early = messageAt(30, "EARLY", replyTo(slowAnswer.ref.messageId));
  const later = messageAt(40, "<@bot> LATER", replyTo(slowAnswer.ref.messageId));
  const conversation = [question, slowAnswer, early, later];
  const unrelated = messageAt(50, "UNRELATED");
  const slowTranscript = answerOf("slow", 60, [said("SLOW")]);

  it.each([
    ["linked to its request", undefined],
    ["stored with the time at which its request ended", START + 60_000],
  ])("puts an answer where the chat has it when it is %s", async (_, storedTs) => {
    const read: string[] = [];
    const adapter = new ChannelAdapter(conversation);
    spyOn(adapter, "planMergeBlockEndingAt").mockResolvedValue(
      Result.ok([slowAnswer.ref, early.ref, later.ref]),
    );
    const readMsg = adapter.readMsg.bind(adapter);
    spyOn(adapter, "readMsg").mockImplementation((ref) => {
      read.push(ref.messageId);
      return readMsg(ref);
    });
    const transcriptStore = {
      ...transcriptStoreFor(({ messageId }) =>
        messageId === slowAnswer.ref.messageId ? slowTranscript : null,
      ),
      admitCoreSurfaceProjection: (input: AdmitCoreSurfaceProjection) =>
        Result.ok({ ...input, createdAt: 0 }),
      getCoreSurfaceProjection: (
        input: Parameters<NonNullable<TranscriptStore["getCoreSurfaceProjection"]>>[0],
      ) =>
        Result.ok(
          storedTs !== undefined && input.messageId === slowAnswer.ref.messageId
            ? {
                ...input,
                canonicalMessages: [said("SLOW")],
                sourceFacts: { authorId: "bot", authorName: "lilac", messageTs: storedTs },
                ownedBlobs: [],
                createdAt: 0,
              }
            : null,
        ),
    } satisfies TranscriptStore;

    const out = await composeRequestMessages(adapter, {
      ...discordBot,
      transcriptStore,
      trigger: { type: "mention", msgRef: later.ref },
    });

    expect(out.messages.at(-1)?.role).toBe("user");
    const ids = out.chainMessageIds;
    expect(ids.indexOf(slowAnswer.ref.messageId)).toBeLessThan(ids.indexOf(early.ref.messageId));
    expect(ids.at(-1)).toBe(later.ref.messageId);
    expect(read).not.toContain(slowAnswer.ref.messageId);
  });

  async function composeAfterJoining(
    transcriptOf: (joined: StoredMessageV1) => Partial<TranscriptSnapshot>,
    channel: readonly SurfaceMessage[] = [question, slowAnswer, early, unrelated],
    botMentionNames?: readonly string[],
  ) {
    const joined = { role: "user" as const, content: await composeUserText(early) };
    const out = await composeChannel(new ChannelAdapter(channel), {
      limit: 8,
      transcriptStore: transcriptStoreFor(({ messageId }) =>
        messageId === slowAnswer.ref.messageId
          ? { ...slowTranscript, ...transcriptOf(joined) }
          : null,
      ),
      triggerMsgRef: unrelated.ref,
      botMentionNames,
    });
    return combinedText(out.messages);
  }

  const occurrences = (text: string, part: string) => text.split(part).length - 1;

  it("has a message that joined an answered request once", async () => {
    const text = await composeAfterJoining((joined) => ({
      messages: [said("SLOW"), joined, said("ANSWER TO EARLY")],
    }));
    expect(occurrences(text, `"message_id":"${early.ref.messageId}"`)).toBe(1);
    expect(text).toContain("QUESTION");
    expect(text).toContain("UNRELATED");
  });

  it.each(["!int", "!m:fast"])(
    "has a message once when routing took %p out of it",
    async (word) => {
      const routed = await composeUserText({ ...early, text: "<@bot> EARLY" });
      const text = await composeAfterJoining(
        () => ({ messages: [said("SLOW"), { role: "user", content: routed }] }),
        [question, slowAnswer, { ...early, text: `<@bot> ${word} EARLY` }, unrelated],
      );
      expect(occurrences(text, "EARLY")).toBe(1);
    },
  );

  it.each([
    ["got a reaction", early, ["🎉"]],
    ["got a user with another name", { ...early, userName: "renamed" }, []],
  ])("has a message once that joined and then %s", async (_, now, reactions) => {
    const joined = { role: "user" as const, content: await composeUserText(early) };
    const adapter = new ChannelAdapter([question, slowAnswer, now, unrelated]);
    spyOn(adapter, "listReactions").mockImplementation(async ({ messageId }) =>
      Result.ok(messageId === early.ref.messageId ? reactions : []),
    );
    const out = await composeChannel(adapter, {
      limit: 8,
      transcriptStore: transcriptStoreFor(({ messageId }) =>
        messageId === slowAnswer.ref.messageId
          ? { ...slowTranscript, messages: [said("SLOW"), joined] }
          : null,
      ),
      triggerMsgRef: unrelated.ref,
    });
    expect(occurrences(combinedText(out.messages), "EARLY")).toBe(1);
  });

  it("has a message once when it calls the bot by its second alias", async () => {
    const routed = await composeUserText({ ...early, text: "<@helper> EARLY" });
    const text = await composeAfterJoining(
      () => ({ messages: [said("SLOW"), { role: "user", content: routed }] }),
      [question, slowAnswer, { ...early, text: "<@helper> !int EARLY" }, unrelated],
      ["bot", "assistant", "helper"],
    );
    expect(occurrences(text, "EARLY")).toBe(1);
  });

  it("has a message once when it joined the ended request that the new one follows", async () => {
    const joined = { role: "user" as const, content: await composeUserText(early) };
    const ended = { ...slowTranscript, messages: [joined, said("ANSWER TO EARLY")] };
    const out = await composeChannel(new ChannelAdapter([question, early, unrelated]), {
      limit: 8,
      transcriptStore: {
        ...transcriptStoreFor(() => null),
        getRequestTranscript: () => Result.ok(ended),
      },
      triggerMsgRef: unrelated.ref,
      currentMessageIds: [unrelated.ref.messageId],
      endedRequestId: ended.requestId,
    });
    const text = combinedText(out.messages);
    expect(occurrences(text, `"message_id":"${early.ref.messageId}"`)).toBe(1);
    expect(text).toContain("ANSWER TO EARLY");
  });

  it("keeps the message when the transcript no longer has it", async () => {
    const text = await composeAfterJoining(() => ({
      messages: [{ role: "user", content: "SUMMARY" }],
      contextMeta: { type: "compaction", formatVersion: 1 },
    }));
    expect(text).toContain("SUMMARY");
    expect(occurrences(text, "EARLY")).toBe(1);
  });

  it("keeps an edited version of a message that joined", async () => {
    const edited = { ...early, text: "EARLY, EDITED" };
    const text = await composeAfterJoining(
      (joined) => ({ messages: [said("SLOW"), joined] }),
      [question, slowAnswer, edited, unrelated],
    );
    expect(text).toContain("EARLY, EDITED");
  });
});
