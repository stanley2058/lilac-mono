import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  configureOpenAICompatibleServers,
  parseCoreConfigV1ToUniversal,
  type CoreConfig,
} from "@stanley2058/lilac-utils";
import type { ModelMessage } from "ai";
import { Panic, Result, type Result as ResultType } from "better-result";
import type { ServerToolResult } from "@stanley2058/lilac-plugin-runtime";
import { z } from "zod";

import {
  autoInjectQueryPlanSchema,
  buildAutoInjectQueryPlanInstructions,
  buildThreadSummaryInstructions,
  buildThreadSummaryModelMessages,
  createConversationThreadToolService,
  ConversationThreadOperationFailed,
  ConversationThreadService as RuntimeConversationThreadService,
  ConversationThreadSummaryParseError,
  encodeInlineFileData,
  filterUtilityModelAttachments,
  selectAutoInjectPlannerModel,
  type ConversationThreadQueryAboutnessSummarizer,
} from "@stanley2058/lilac-conversation-memory/thread-service";
import { ConversationThreadSummarizationRemoteError } from "@stanley2058/lilac-conversation-memory/thread-worker";
import type { ConversationThreadEmbeddingAdapter } from "@stanley2058/lilac-conversation-memory/thread-embedding";
import {
  classifyConversationThreadMessageUpdate,
  CONVERSATION_THREAD_SUMMARY_VERSION,
  ConversationThreadStore,
} from "@stanley2058/lilac-conversation-memory/thread-store";
import {
  DiscordSearchStore,
  type DiscordSearchIndexedMessage,
} from "@stanley2058/lilac-discord-store/discord-search-store";
import { migratedSearchDb } from "../../../../packages/conversation-memory/tests/helpers/migrated-search-db";
import { DiscordSurfaceStore } from "@stanley2058/lilac-discord-store/discord-surface-store";
import type { SurfaceMessage } from "@stanley2058/lilac-surface-contracts/types";
import {
  ConversationThread,
  resolveConversationThreadSummarizationToolOperation,
} from "../../src/tool-server/tools/conversation-thread";

function serverToolValue<T>(result: ServerToolResult<T>): T {
  return result.match({
    ok: (value) => () => value,
    err: (error) => () => {
      throw new Error(error.message);
    },
  })();
}

const HOUR = 60 * 60 * 1000;

const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function createEmptyDbPath(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lilac-thread-test-"));
  tmpDirs.push(dir);
  return path.join(dir, "discord-search.db");
}

async function createDbPath(): Promise<string> {
  return migratedSearchDb(await createEmptyDbPath());
}

type ThreadStoreOptions = ConstructorParameters<typeof ConversationThreadStore>[1];

async function openStores(options?: ThreadStoreOptions) {
  const dbPath = await createDbPath();
  const searchStore = new DiscordSearchStore(dbPath);
  const threadStore = new ConversationThreadStore(dbPath, options);
  return {
    dbPath,
    searchStore,
    threadStore,
    [Symbol.dispose]() {
      searchStore.close();
      threadStore.close();
    },
  };
}

async function openSurfaceStores(options?: ThreadStoreOptions) {
  const surfaceDbPath = await createEmptyDbPath();
  const surfaceStore = new DiscordSurfaceStore(surfaceDbPath);
  const stores = await openStores({ surfaceDbPath, ...options });
  return {
    ...stores,
    surfaceStore,
    [Symbol.dispose]() {
      stores[Symbol.dispose]();
      surfaceStore.close();
    },
  };
}

function okValue<T, E>(result: ResultType<T, E>): T {
  expect(result.status).toBe("ok");
  if (result.status === "error") throw new Error("Expected persistence operation to succeed");
  return result.value;
}

function readThreadResult(
  store: ConversationThreadStore,
  ...args: Parameters<ConversationThreadStore["readThread"]>
) {
  return okValue(store.readThread(...args));
}

function messageIds(...args: Parameters<typeof readThreadResult>) {
  return readThreadResult(...args)!.messages.map((message) => message.messageId);
}

function summaryTitle(store: ConversationThreadStore, threadId: string) {
  return readThreadResult(store, threadId)?.summary?.title;
}

function getSummaryResult(
  store: ConversationThreadStore,
  ...args: Parameters<ConversationThreadStore["getSummary"]>
) {
  return okValue(store.getSummary(...args));
}

function searchSemanticResult(
  store: ConversationThreadStore,
  ...args: Parameters<ConversationThreadStore["searchSemantic"]>
) {
  return okValue(store.searchSemantic(...args));
}

async function serviceSearch(
  service: RuntimeConversationThreadService,
  ...args: Parameters<RuntimeConversationThreadService["search"]>
) {
  return okValue(await service.search(...args));
}

async function serviceRead(
  service: RuntimeConversationThreadService,
  ...args: Parameters<RuntimeConversationThreadService["read"]>
) {
  return okValue(await service.read(...args));
}

function testConfig(): CoreConfig {
  const cfg = parseCoreConfigV1ToUniversal({
    surface: {
      discord: {
        botName: "lilac",
        allowedChannelIds: ["c1"],
      },
    },
  });
  return { ...cfg, agent: { ...cfg.agent, systemPrompt: "(test)" } };
}

function testConfigWithSummarization(
  overrides: Partial<CoreConfig["conversation"]["thread"]["summarization"]>,
): CoreConfig {
  const cfg = testConfig();
  const { thread } = cfg.conversation;
  return {
    ...cfg,
    conversation: {
      ...cfg.conversation,
      thread: { ...thread, summarization: { ...thread.summarization, ...overrides } },
    },
  };
}

async function usePromptContext(input: {
  memory: string;
  user: string;
  entities?: string;
}): Promise<Disposable & { dir: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lilac-thread-data-test-"));
  tmpDirs.push(dir);
  const promptDir = path.join(dir, "prompts");
  await fs.mkdir(promptDir, { recursive: true });
  await fs.writeFile(path.join(promptDir, "MEMORY.md"), input.memory);
  await fs.writeFile(path.join(promptDir, "USER.md"), input.user);
  if (input.entities !== undefined) {
    await fs.writeFile(path.join(promptDir, "ENTITIES.md"), input.entities);
  }
  const previousDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = dir;
  return {
    dir,
    [Symbol.dispose]() {
      if (previousDataDir === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = previousDataDir;
    },
  };
}

function msg(input: {
  channelId?: string;
  guildId?: string;
  parentChannelId?: string;
  messageId: string;
  userId: string;
  userName?: string;
  text: string;
  ts: number;
  editedTs?: number;
  raw?: unknown;
}): SurfaceMessage {
  const channelId = input.channelId ?? "c1";
  return {
    ref: { platform: "discord", channelId, messageId: input.messageId },
    session: {
      platform: "discord",
      channelId,
      guildId: input.guildId,
      parentChannelId: input.parentChannelId,
    },
    userId: input.userId,
    userName: input.userName ?? `user-${input.userId}`,
    text: input.text,
    ts: input.ts,
    editedTs: input.editedTs,
    raw: input.raw,
  };
}

function indexedMessage(
  input: {
    channelId?: string;
    guildId?: string;
    parentChannelId?: string;
    messageId?: string;
    userId?: string;
    userName?: string;
    text?: string;
    ts?: number;
    editedTs?: number;
    deleted?: boolean;
    updatedTs?: number;
    attachments?: DiscordSearchIndexedMessage["attachments"];
  } = {},
): DiscordSearchIndexedMessage {
  const channelId = input.channelId ?? "c1";
  return {
    ref: {
      platform: "discord",
      channelId,
      messageId: input.messageId ?? "m1",
    },
    session: {
      platform: "discord",
      channelId,
      guildId: input.guildId,
      parentChannelId: input.parentChannelId,
    },
    userId: input.userId ?? "u1",
    userName: input.userName ?? "user-u1",
    text: input.text ?? "hello",
    ts: input.ts ?? 1,
    editedTs: input.editedTs,
    deleted: input.deleted ?? false,
    updatedTs: input.updatedTs ?? 1,
    attachments: input.attachments ?? [],
  };
}

function upsertRelations(
  store: DiscordSurfaceStore,
  messages: Array<{
    messageId: string;
    authorId: string;
    ts: number;
    channelId?: string;
    authorName?: string;
    replyToMessageId?: string;
  }>,
  session: { channelId?: string; guildId?: string } = {},
) {
  for (const message of messages) {
    store.upsertMessageRelation({
      channelId: message.channelId ?? session.channelId ?? "c1",
      messageId: message.messageId,
      guildId: session.guildId,
      authorId: message.authorId,
      authorName: message.authorName,
      ts: message.ts,
      isChat: true,
      replyToMessageId: message.replyToMessageId,
      updatedTs: 1,
    });
  }
}

const fakeEmbeddingAdapter: ConversationThreadEmbeddingAdapter = {
  modelId: "fake-2d",
  dimensions: 2,
  async embed(input) {
    const text = input.text.toLowerCase();
    if (text.includes("banana") || text.includes("yellow fruit")) {
      return new Float32Array([0, 1]);
    }
    return new Float32Array([1, 0]);
  },
};

const equalEmbeddingAdapter: ConversationThreadEmbeddingAdapter = {
  modelId: "equal-2d",
  dimensions: 2,
  async embed() {
    return new Float32Array([1, 0]);
  },
};

const echoQueryAboutness: ConversationThreadQueryAboutnessSummarizer = async ({ queries }) => ({
  domains: [],
  situations: [],
  targets: [],
  entities: [],
  userWouldAskForThisAs: [...queries],
  intentSummary: queries.join("; "),
});

const dessertSummary = {
  title: "Dessert planning",
  brief: "Conversation about making a banana dessert recipe.",
  topics: ["dessert recipe"],
};

const databaseSummary = {
  title: "Database storage",
  brief: "Conversation about sqlite storage and indexing tradeoffs.",
  topics: ["database indexing"],
};

const diagramSummaryInput = {
  previous: "(none)",
  promptContextSection: null,
  omittedMessages: 0,
  messages: [
    {
      channelId: "c1",
      messageId: "m1",
      ordinal: 0,
      userId: "u1",
      text: "See this diagram",
      ts: 1,
      attachments: [
        {
          id: "a1",
          url: "https://cdn.discordapp.com/attachments/1/2/diagram.png",
          filename: "diagram.png",
          mimeType: "image/png",
          size: 3,
        },
      ],
    },
  ],
};

function multipartUserContent(messages: ModelMessage[]) {
  const user = messages[0];
  if (user?.role !== "user" || !Array.isArray(user.content)) {
    throw new Error("Expected multipart user summary message");
  }
  return user.content;
}

function stubFetch(respond: () => Promise<Response>): Disposable {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(respond, { preconnect: originalFetch.preconnect });
  return {
    [Symbol.dispose]() {
      globalThis.fetch = originalFetch;
    },
  };
}

class ConversationThreadService extends RuntimeConversationThreadService {
  private readonly materializeForTest: () => Promise<void>;

  constructor(params: ConstructorParameters<typeof RuntimeConversationThreadService>[0]) {
    super(params);
    this.materializeForTest = async () => {
      const cfg = await params.getConfig();
      params.store.refreshInferredThreads({ cfg });
    };
  }

  override async runSummarization(
    input: Parameters<RuntimeConversationThreadService["runSummarization"]>[0] = {},
  ) {
    await this.materializeForTest();
    return await super.runSummarization(input);
  }
}

/** A model server whose replies have no text, because the output limit cut them off. */
function useEmptyReplies(): AsyncDisposable & { config: CoreConfig; tlsConfig: CoreConfig } {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      Response.json({
        id: "reply",
        object: "chat.completion",
        created: 1,
        model: "test",
        choices: [
          { index: 0, message: { role: "assistant", content: "" }, finish_reason: "length" },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
  });
  const openaiCompatible = {
    plain: { baseUrl: `http://127.0.0.1:${server.port}/v1` },
    tls: { baseUrl: `https://127.0.0.1:${server.port}/v1` },
  };
  configureOpenAICompatibleServers(openaiCompatible);
  const config = (name: keyof typeof openaiCompatible): CoreConfig => {
    const cfg = testConfig();
    const fast = { ...cfg.models.fast, model: `openai-compatible/${name}/test` };
    return { ...cfg, models: { ...cfg.models, fast, providers: { openaiCompatible } } };
  };
  return {
    config: config("plain"),
    tlsConfig: config("tls"),
    async [Symbol.asyncDispose]() {
      configureOpenAICompatibleServers({});
      await server.stop(true);
    },
  };
}

function threadService(
  store: ConversationThreadStore,
  params: Partial<ConstructorParameters<typeof RuntimeConversationThreadService>[0]> = {},
) {
  return new ConversationThreadService({ store, getConfig: async () => testConfig(), ...params });
}

describe("conversation thread store", () => {
  it("classifies indexed message updates by required repair scope", () => {
    const cfg = testConfig();
    const before = indexedMessage();

    expect(classifyConversationThreadMessageUpdate(undefined, before, cfg)).toBe("topology");
    expect(
      classifyConversationThreadMessageUpdate(
        before,
        { ...before, updatedTs: before.updatedTs + 1 },
        cfg,
      ),
    ).toBeNull();
    expect(
      classifyConversationThreadMessageUpdate(before, { ...before, text: "edited text" }, cfg),
    ).toBe("content");
    expect(classifyConversationThreadMessageUpdate(before, { ...before, editedTs: 2 }, cfg)).toBe(
      "content",
    );
    const imageAttachment = [{ id: "a1", filename: "image.png", mimeType: "image/png" }];
    expect(
      classifyConversationThreadMessageUpdate(
        before,
        { ...before, attachments: imageAttachment },
        cfg,
      ),
    ).toBe("content");
    expect(
      classifyConversationThreadMessageUpdate(
        { ...before, text: " ", attachments: [] },
        { ...before, text: " ", attachments: imageAttachment },
        cfg,
      ),
    ).toBe("topology");
    expect(classifyConversationThreadMessageUpdate(before, { ...before, text: " " }, cfg)).toBe(
      "topology",
    );
    expect(classifyConversationThreadMessageUpdate(before, { ...before, ts: 2 }, cfg)).toBe(
      "topology",
    );
    expect(classifyConversationThreadMessageUpdate(before, { ...before, deleted: true }, cfg)).toBe(
      "topology",
    );
    expect(
      classifyConversationThreadMessageUpdate(
        { ...before, text: "ordinary text" },
        { ...before, text: "[LILAC_SESSION_DIVIDER] (by user)" },
        cfg,
      ),
    ).toBe("topology");
    expect(
      classifyConversationThreadMessageUpdate(
        { ...before, text: "@lilac !cont=2 resume" },
        { ...before, text: "@lilac !cont=3 resume" },
        cfg,
      ),
    ).toBe("topology");
  });

  it("looks up cached thread positions and pages before an ordinal across deleted rows", async () => {
    using stores = await openStores();
    const { dbPath, searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ channelId: "c1", messageId: "a", userId: "user", text: "Input", ts: 1 }),
      msg({ channelId: "c1", messageId: "b", userId: "user", text: "Removed", ts: 2 }),
      msg({ channelId: "c1", messageId: "c", userId: "bot", text: "Reply", ts: 3 }),
      msg({ channelId: "c2", messageId: "a", userId: "other", text: "Other channel", ts: 1 }),
    ]);
    threadStore.refreshInferredThreads();
    const db = new Database(dbPath);
    db.run(
      "UPDATE discord_search_messages SET deleted = 1 WHERE channel_id = 'c1' AND message_id = 'b'",
    );
    db.close();
    const position = threadStore.getMessagePosition("c1", "c")!;
    expect(position).toEqual({ threadId: "discord:channel:c1:a", ordinal: 2, authorId: "bot" });
    expect(threadStore.listMessagePositionsBefore(position.threadId, position.ordinal)).toEqual([
      { messageId: "a", ordinal: 0, authorId: "user" },
    ]);
    expect(threadStore.getMessagePosition("c1", "b")).toBeNull();
    expect(threadStore.getMessagePosition("c1", "missing")).toBeNull();
  });

  it("preserves legacy thread input hashes while attachment state is unknown", async () => {
    const dbPath = await createDbPath();
    const searchStore = new DiscordSearchStore(dbPath);
    searchStore.upsertMessages([
      msg({ messageId: "m1", userId: "u1", text: "first", ts: 1 }),
      msg({ messageId: "m2", userId: "u2", text: "second", ts: 2 }),
    ]);
    const db = new Database(dbPath);
    db.run("UPDATE discord_search_messages SET attachments_hash = NULL");
    db.close();
    const threadStore = new ConversationThreadStore(dbPath);
    threadStore.refreshInferredThreads();
    const expectedHash = createHash("sha256")
      .update(
        [
          ["c1", "m1", "u1", "user-u1", 1, "", "first"].join("\u001f"),
          ["c1", "m2", "u2", "user-u2", 2, "", "second"].join("\u001f"),
        ].join("\u001e"),
      )
      .digest("hex");

    expect(threadStore.getThread("discord:channel:c1:m1")?.summary_input_hash).toBe(expectedHash);
    threadStore.refreshInferredThreads();
    expect(threadStore.getThread("discord:channel:c1:m1")?.summary_input_hash).toBe(expectedHash);
    searchStore.close();
    threadStore.close();
  });

  it("instructs summaries to use broad natural retrieval hints", () => {
    const instructions = buildThreadSummaryInstructions();
    expect(instructions).toContain("Never use first-person pronouns");
    expect(instructions).toContain("I, me, my, mine, we, us, our, or ours");
    expect(instructions).toContain("Avoid ambiguous pronouns in retrievalHints");
    expect(instructions).toContain("aboutness.userWouldAskForThisAs");
    expect(instructions).toContain("Do not create negative aboutness fields");
    expect(instructions).toContain("Cover multiple abstraction levels");
    expect(instructions).toContain("broad remembered wording");
    expect(instructions).toContain("Do not pack every important detail into every hint");
    expect(instructions).toContain(
      "Do not solve broad lookup with fixed domain-specific synonym lists",
    );
  });

  it("groups indexed messages into inferred threads and reads stable membership", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;

    searchStore.upsertMessages([
      msg({ messageId: "m1", userId: "u1", text: "memory search idea", ts: 1 }),
      msg({ messageId: "m2", userId: "u2", text: "thread summary", ts: 2 }),
      msg({
        messageId: "m3",
        userId: "u1",
        text: "later unrelated",
        ts: 2 + 2 * HOUR,
      }),
    ]);

    const refreshed = threadStore.refreshInferredThreads();
    expect(refreshed.threads).toBe(2);

    const first = readThreadResult(threadStore, "discord:channel:c1:m1", 0, 10);
    expect(first?.messages.map((item) => item.messageId)).toEqual(["m1", "m2"]);

    const second = readThreadResult(threadStore, "discord:channel:c1:m3", 0, 10);
    expect(second?.messages.map((item) => item.messageId)).toEqual(["m3"]);
  });

  it("refreshes and cleans only the requested inferred channel", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;

    searchStore.upsertMessages([
      msg({ channelId: "c1", messageId: "c1-1", userId: "u1", text: "channel one", ts: 1 }),
      msg({ channelId: "c2", messageId: "c2-1", userId: "u2", text: "channel two", ts: 1 }),
    ]);
    threadStore.refreshInferredThreads();
    searchStore.upsertMessages([
      msg({ channelId: "c2", messageId: "c2-2", userId: "u3", text: "new reply", ts: 2 }),
    ]);
    searchStore.markDeleted({ channelId: "c1", messageId: "c1-1" });

    expect(threadStore.listMaterializationChannelIds()).toEqual(["c1", "c2"]);
    expect(threadStore.refreshInferredChannel({ channelId: "c1" })).toEqual({
      channels: 0,
      threads: 0,
      messages: 0,
    });
    expect(threadStore.getThread("discord:channel:c1:c1-1")).toBeNull();
    expect(messageIds(threadStore, "discord:channel:c2:c2-1")).toEqual(["c2-1"]);
  });

  it("invalidates edited materialized messages without rewriting thread membership", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    const threadId = "discord:channel:c1:m1";

    searchStore.upsertMessages([
      msg({ messageId: "m1", userId: "u1", text: "original", ts: 1 }),
      msg({ messageId: "m2", userId: "u2", text: "reply", ts: 2 }),
    ]);
    threadStore.refreshInferredThreads();
    const before = threadStore.getThread(threadId);
    expect(before).not.toBeNull();
    threadStore.upsertSummary(
      threadId,
      before!.summary_input_hash!,
      { title: "Current summary", brief: "Current summary", topics: [] },
      "prompt-context",
    );
    threadStore.upsertEmbeddings({
      threadId,
      embeddingInputHash: "embedding-input",
      modelId: "test-model",
      dimensions: 2,
      embeddings: [{ entryOrdinal: 0, facet: "title", embedding: new Float32Array([1, 0]) }],
    });
    const summarized = threadStore.getThread(threadId)!;
    const membershipBefore = messageIds(threadStore, threadId);

    searchStore.upsertMessages([
      msg({ messageId: "m2", userId: "u2", text: "edited reply", ts: 2, editedTs: 3 }),
    ]);
    expect(
      threadStore.invalidateMaterializedMessages({ channelId: "c1", messageIds: ["m2"] }),
    ).toEqual({ messages: 1, threads: 1 });

    const after = threadStore.getThread(threadId);
    expect(after).toMatchObject({
      start_message_id: before!.start_message_id,
      end_message_id: before!.end_message_id,
      start_ts: before!.start_ts,
      end_ts: before!.end_ts,
      message_count: before!.message_count,
      last_summarized_at: summarized.last_summarized_at,
      last_embedded_at: summarized.last_embedded_at,
      summary_prompt_context_hash: summarized.summary_prompt_context_hash,
      embedding_input_hash: summarized.embedding_input_hash,
    });
    expect(after?.summary_input_hash).toStartWith("dirty:");
    expect(messageIds(threadStore, threadId)).toEqual(membershipBefore);
    expect(getSummaryResult(threadStore, threadId)?.title).toBe("Current summary");
    expect(
      threadStore.listEligibleForSummarization({
        now: after!.updated_at + HOUR - 1,
      }),
    ).toEqual([]);
    expect(
      threadStore
        .listEligibleForSummarization({ now: after!.updated_at + HOUR })
        .map((item) => ({ threadId: item.thread.thread_id, reasons: item.reasons })),
    ).toEqual([{ threadId, reasons: ["content-changed"] }]);
  });

  it("keeps topology repairs quiet for an hour after content changes", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    const threadId = "discord:channel:c1:m1";
    searchStore.upsertMessages([
      msg({ messageId: "m1", userId: "u1", text: "original", ts: 1 }),
      msg({ messageId: "m2", userId: "u2", text: "reply", ts: 2 }),
    ]);
    threadStore.refreshInferredThreads();
    const before = threadStore.getThread(threadId)!;
    threadStore.upsertSummary(threadId, before.summary_input_hash!, {
      title: "Original summary",
      brief: "Original summary",
      topics: [],
    });
    const summarized = threadStore.getThread(threadId)!;

    searchStore.upsertMessages([
      msg({ messageId: "m2", userId: "u2", text: "edited reply", ts: 2, editedTs: 3 }),
    ]);
    threadStore.refreshInferredChannel({ channelId: "c1" });

    const repaired = threadStore.getThread(threadId)!;
    expect(repaired.last_summarized_at).toBe(summarized.last_summarized_at);
    expect(
      threadStore.listEligibleForSummarization({
        now: repaired.updated_at + HOUR - 1,
      }),
    ).toEqual([]);
    expect(
      threadStore
        .listEligibleForSummarization({ now: repaired.updated_at + HOUR })
        .map((item) => item.reasons),
    ).toEqual([["content-changed"]]);
  });

  it("serves the last materialized membership without refreshing on reads", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    const threadId = "discord:channel:c1:m1";
    const service = new ConversationThreadService({
      store: threadStore,
      getConfig: async () => testConfig(),
    });

    searchStore.upsertMessages([
      msg({ messageId: "m1", userId: "u1", text: "first", ts: 1 }),
      msg({ messageId: "m2", userId: "u2", text: "second", ts: 2 }),
    ]);
    threadStore.refreshInferredThreads();
    searchStore.upsertMessages([
      msg({ messageId: "m3", userId: "u1", text: "not materialized", ts: 3 }),
    ]);

    const read = await serviceRead(service, { threadId });
    expect(read.messages.map((message) => message.messageId)).toEqual(["m1", "m2"]);
    const metadata = okValue(await service.metadata({ threadIds: [threadId] }));
    expect(metadata.threads[0]?.messageCount).toBe(2);
    expect(threadStore.getThread(threadId)?.message_count).toBe(2);
  });

  it("lets active !cont merge every natural group touched by the requested lookback", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;

    searchStore.upsertMessages([
      msg({ messageId: "a", userId: "u1", text: "A", ts: 0 }),
      msg({ messageId: "b", userId: "u2", text: "B", ts: 1 }),
      msg({ messageId: "c", userId: "u1", text: "C", ts: 2 * HOUR }),
      msg({ messageId: "d", userId: "u2", text: "D", ts: 2 * HOUR + 1 }),
      msg({ messageId: "e", userId: "u1", text: "!cont=3 E", ts: 4 * HOUR }),
    ]);

    const refreshed = threadStore.refreshInferredThreads({ cfg: testConfig() });
    expect(refreshed.threads).toBe(1);
    expect(messageIds(threadStore, "discord:channel:c1:a", 0, 10)).toEqual([
      "a",
      "b",
      "c",
      "d",
      "e",
    ]);
  });

  it("keeps active natural groups split across long gaps without !cont", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;

    searchStore.upsertMessages([
      msg({ messageId: "a", userId: "u1", text: "A", ts: 0 }),
      msg({ messageId: "b", userId: "u2", text: "B", ts: 1 }),
      msg({ messageId: "c", userId: "u1", text: "C", ts: 2 * HOUR }),
      msg({ messageId: "d", userId: "u2", text: "D", ts: 2 * HOUR + 1 }),
      msg({ messageId: "e", userId: "u1", text: "E", ts: 4 * HOUR }),
    ]);

    const refreshed = threadStore.refreshInferredThreads({ cfg: testConfig() });
    expect(refreshed.threads).toBe(3);
    expect(messageIds(threadStore, "discord:channel:c1:a", 0, 10)).toEqual(["a", "b"]);
    expect(messageIds(threadStore, "discord:channel:c1:c", 0, 10)).toEqual(["c", "d"]);
    expect(messageIds(threadStore, "discord:channel:c1:e", 0, 10)).toEqual(["e"]);
  });

  it("does not let active !cont cross a session divider", async () => {
    using stores = await openSurfaceStores();
    const { searchStore, surfaceStore, threadStore } = stores;

    searchStore.upsertMessages([
      msg({ messageId: "a", userId: "u1", text: "A", ts: 0 }),
      msg({ messageId: "b", userId: "u2", text: "B", ts: 1 }),
      msg({
        messageId: "divider",
        userId: "bot",
        userName: "lilac",
        text: "[LILAC_SESSION_DIVIDER] (by user)",
        ts: HOUR,
      }),
      msg({ messageId: "d", userId: "u1", text: "!cont=3 D", ts: 2 * HOUR }),
      msg({ messageId: "e", userId: "u2", text: "E", ts: 2 * HOUR + 1 }),
    ]);
    upsertRelations(surfaceStore, [
      { messageId: "a", authorId: "u1", ts: 0 },
      { messageId: "b", authorId: "u2", ts: 1 },
      { messageId: "divider", authorId: "bot", authorName: "lilac", ts: HOUR },
      { messageId: "d", authorId: "u1", ts: 2 * HOUR },
      { messageId: "e", authorId: "u2", ts: 2 * HOUR + 1 },
    ]);

    const refreshed = threadStore.refreshInferredThreads({ cfg: testConfig() });
    expect(refreshed.threads).toBe(2);
    expect(messageIds(threadStore, "discord:channel:c1:a", 0, 10)).toEqual(["a", "b"]);
    expect(messageIds(threadStore, "discord:channel:c1:d", 0, 10)).toEqual(["d", "e"]);
  });

  it("ignores active !cont semantics on reply messages while preserving reply grouping", async () => {
    using stores = await openSurfaceStores();
    const { searchStore, surfaceStore, threadStore } = stores;

    searchStore.upsertMessages([
      msg({ messageId: "a", userId: "u1", text: "A", ts: 0 }),
      msg({ messageId: "b", userId: "u2", text: "B", ts: 1 }),
      msg({ messageId: "c", userId: "u1", text: "C", ts: 2 * HOUR }),
      msg({ messageId: "d", userId: "u2", text: "D", ts: 2 * HOUR + 1 }),
      msg({ messageId: "e", userId: "u1", text: "!cont=3 E", ts: 4 * HOUR }),
    ]);
    upsertRelations(surfaceStore, [
      { messageId: "a", authorId: "u1", ts: 0 },
      { messageId: "b", authorId: "u2", ts: 1 },
      { messageId: "c", authorId: "u1", ts: 2 * HOUR },
      { messageId: "d", authorId: "u2", ts: 2 * HOUR + 1 },
      { messageId: "e", authorId: "u1", ts: 4 * HOUR, replyToMessageId: "c" },
    ]);

    const refreshed = threadStore.refreshInferredThreads({ cfg: testConfig() });
    expect(refreshed.threads).toBe(2);
    expect(messageIds(threadStore, "discord:channel:c1:a", 0, 10)).toEqual(["a", "b"]);
    expect(messageIds(threadStore, "discord:channel:c1:c", 0, 10)).toEqual(["c", "d", "e"]);
  });

  it("ignores active !cont semantics on main-agent messages", async () => {
    using stores = await openSurfaceStores({ mainAgentUserNames: ["lilac"] });
    const { searchStore, surfaceStore, threadStore } = stores;

    searchStore.upsertMessages([
      msg({ messageId: "a", userId: "bot", userName: "lilac", text: "A", ts: 0 }),
      msg({ messageId: "b", userId: "u1", text: "B", ts: 1 }),
      msg({
        messageId: "c",
        userId: "bot",
        userName: "lilac",
        text: "!cont=2 literal example",
        ts: 2 * HOUR,
      }),
    ]);
    upsertRelations(surfaceStore, [
      { messageId: "a", authorId: "bot", authorName: "lilac", ts: 0 },
      { messageId: "b", authorId: "u1", ts: 1 },
      { messageId: "c", authorId: "bot", authorName: "lilac", ts: 2 * HOUR },
    ]);

    const refreshed = threadStore.refreshInferredThreads({ cfg: testConfig() });
    expect(refreshed.threads).toBe(2);
    expect(messageIds(threadStore, "discord:channel:c1:a", 0, 10)).toEqual(["a", "b"]);
    expect(messageIds(threadStore, "discord:channel:c1:c", 0, 10)).toEqual(["c"]);
  });

  it("strips !cont directives from conversation thread reads and summarization input", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    let summarizedTexts: string[] = [];

    searchStore.upsertMessages([
      msg({ messageId: "a", userId: "u1", text: "A", ts: 0 }),
      msg({ messageId: "b", userId: "u2", text: "@lilac !cont=1 resume", ts: 1 }),
      msg({
        messageId: "c",
        userId: "bot",
        userName: "lilac",
        text: "!cont=2 literal example",
        ts: 2,
      }),
    ]);

    const service = threadService(threadStore, {
      summarizer: async ({ messages }) => {
        summarizedTexts = messages.map((message) => message.text);
        return {
          title: "stripped",
          brief: "stripped",
          topics: [],
        };
      },
    });

    await service.runSummarization({ now: Date.now() + 2 * HOUR });
    const read = await serviceRead(service, { threadId: "discord:channel:c1:a" });

    expect(summarizedTexts).toEqual(["A", "@lilac resume", "!cont=2 literal example"]);
    expect(read.messages.map((message) => message.content)).toEqual([
      "A",
      "@lilac resume",
      "!cont=2 literal example",
    ]);
  });

  it("treats LILAC_SESSION_DIVIDER as an inferred thread boundary", async () => {
    using stores = await openSurfaceStores({ mainAgentUserNames: ["lilac"] });
    const { searchStore, surfaceStore, threadStore } = stores;

    surfaceStore.upsertSession({ channelId: "c1", type: "channel", updatedTs: 1 });

    searchStore.upsertMessages([
      msg({ messageId: "m1", userId: "u1", text: "before", ts: 1 }),
      msg({ messageId: "m2", userId: "bot", userName: "lilac", text: "before reply", ts: 2 }),
      msg({
        messageId: "divider",
        userId: "bot",
        userName: "lilac",
        text: "[LILAC_SESSION_DIVIDER] (by user)",
        ts: 3,
      }),
      msg({ messageId: "m3", userId: "u1", text: "after", ts: 4 }),
      msg({ messageId: "m4", userId: "bot", userName: "lilac", text: "after reply", ts: 5 }),
    ]);

    upsertRelations(surfaceStore, [
      { messageId: "m1", authorId: "u1", ts: 1 },
      { messageId: "m2", authorId: "bot", ts: 2 },
      { messageId: "divider", authorId: "bot", ts: 3 },
      { messageId: "m3", authorId: "u1", ts: 4 },
      { messageId: "m4", authorId: "bot", ts: 5 },
    ]);

    const refreshed = threadStore.refreshInferredThreads();
    expect(refreshed.threads).toBe(2);

    expect(messageIds(threadStore, "discord:channel:c1:m1", 0, 10)).toEqual(["m1", "m2"]);

    expect(messageIds(threadStore, "discord:channel:c1:m3", 0, 10)).toEqual(["m3", "m4"]);
    expect(readThreadResult(threadStore, "discord:channel:c1:divider", 0, 10)).toBeNull();
  });

  it("does not make earlier active-gap threads stale after identical heal upserts", async () => {
    const originalDateNow = Date.now;
    let now = 1_000;
    Date.now = () => now;

    try {
      using stores = await openStores();
      const { searchStore, threadStore } = stores;
      const messages = [
        msg({ messageId: "old-1", userId: "u1", text: "old topic", ts: 1 }),
        msg({ messageId: "old-2", userId: "u2", text: "old reply", ts: 2 }),
        msg({ messageId: "new-1", userId: "u1", text: "new topic", ts: 2 * HOUR }),
        msg({ messageId: "new-2", userId: "u2", text: "new reply", ts: 2 * HOUR + 1 }),
      ];
      searchStore.upsertMessages(messages);
      const service = threadService(threadStore, {
        summarizer: async ({ threadId }) => ({
          title: threadId,
          brief: threadId,
          topics: [],
          retrievalHints: [],
        }),
      });

      const eligibleNow = 4 * HOUR;
      expect((await service.runSummarization({ now: eligibleNow })).summarized).toBe(2);

      now = 2_000;
      searchStore.upsertMessages([
        ...messages,
        msg({ messageId: "new-3", userId: "u3", text: "new follow-up", ts: 2 * HOUR + 2 }),
      ]);
      threadStore.refreshInferredThreads({ cfg: testConfig() });

      const eligible = threadStore.listEligibleForSummarization({ now: eligibleNow });
      expect(eligible.map((item) => item.thread.thread_id)).toEqual(["discord:channel:c1:new-1"]);
      expect(summaryTitle(threadStore, "discord:channel:c1:old-1")).toBe(
        "discord:channel:c1:old-1",
      );
    } finally {
      Date.now = originalDateNow;
    }
  });

  it("only forms threads that include the main agent when configured", async () => {
    using stores = await openStores({ mainAgentUserNames: ["agent"] });
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ channelId: "c1", messageId: "h1", userId: "u1", text: "human only", ts: 1 }),
      msg({ channelId: "c1", messageId: "h2", userId: "u2", text: "human reply", ts: 2 }),
      msg({ channelId: "c2", messageId: "a1", userId: "u1", text: "human asks agent", ts: 1 }),
      msg({
        channelId: "c2",
        messageId: "a2",
        userId: "bot",
        userName: "agent",
        text: "agent answers",
        ts: 2,
      }),
    ]);

    const refreshed = threadStore.refreshInferredThreads();
    expect(refreshed.threads).toBe(1);
    expect(readThreadResult(threadStore, "discord:channel:c1:h1", 0, 10)).toBeNull();
    expect(readThreadResult(threadStore, "discord:channel:c2:a1", 0, 10)?.messages).toHaveLength(2);
  });

  it("treats old never-summarized backfill threads as eligible immediately", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "old-1", userId: "u1", text: "old architecture discussion", ts: 1 }),
      msg({ messageId: "old-2", userId: "u2", text: "old architecture follow-up", ts: 2 }),
    ]);

    threadStore.refreshInferredThreads();
    const eligible = threadStore.listEligibleForSummarization({ now: Date.now() });
    expect(eligible.map((item) => item.thread.thread_id)).toEqual(["discord:channel:c1:old-1"]);
  });

  it("does not consider one-message threads eligible for summarization", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "solo", userId: "u1", text: "single message thread", ts: 1 }),
    ]);

    threadStore.refreshInferredThreads();
    expect(threadStore.listEligibleForSummarization({ now: Date.now() })).toEqual([]);
  });

  it("infers conversation chunks inside native Discord threads and follows reply relations", async () => {
    using stores = await openSurfaceStores();
    const { searchStore, surfaceStore, threadStore } = stores;

    const nativeThread = { channelId: "th1", guildId: "g1", parentChannelId: "c1" };
    surfaceStore.upsertSession({ channelId: "c1", guildId: "g1", type: "channel", updatedTs: 1 });
    surfaceStore.upsertSession({ ...nativeThread, type: "thread", updatedTs: 1 });

    searchStore.upsertMessages([
      msg({ guildId: "g1", messageId: "m1", userId: "u1", text: "old root", ts: 1 }),
      msg({ guildId: "g1", messageId: "m2", userId: "u2", text: "late reply", ts: 3 * HOUR }),
      msg({
        guildId: "g1",
        messageId: "m3",
        userId: "u3",
        text: "unrelated much later",
        ts: 6 * HOUR,
      }),
      msg({ ...nativeThread, messageId: "t1", userId: "u1", text: "thread opening", ts: 10 }),
      msg({ ...nativeThread, messageId: "t2", userId: "u2", text: "thread reply", ts: 11 }),
      msg({
        ...nativeThread,
        messageId: "t3",
        userId: "u1",
        text: "later thread topic",
        ts: 2 * HOUR,
      }),
      msg({
        ...nativeThread,
        messageId: "t4",
        userId: "u2",
        text: "later thread reply",
        ts: 2 * HOUR + 1,
      }),
    ]);

    upsertRelations(
      surfaceStore,
      [
        { messageId: "m1", authorId: "u1", ts: 1 },
        { messageId: "m2", authorId: "u2", ts: 3 * HOUR, replyToMessageId: "m1" },
        { messageId: "m3", authorId: "u3", ts: 6 * HOUR },
        { channelId: "th1", messageId: "t1", authorId: "u1", ts: 10 },
        { channelId: "th1", messageId: "t2", authorId: "u2", ts: 11 },
        { channelId: "th1", messageId: "t3", authorId: "u1", ts: 2 * HOUR },
        { channelId: "th1", messageId: "t4", authorId: "u2", ts: 2 * HOUR + 1 },
      ],
      { guildId: "g1" },
    );

    const refreshed = threadStore.refreshInferredThreads();
    expect(refreshed.threads).toBe(4);

    const nativeFirst = readThreadResult(threadStore, "discord:channel:th1:t1", 0, 10);
    expect(nativeFirst?.thread.kind).toBe("inferred_channel_thread");
    expect(nativeFirst?.thread.parent_channel_id).toBe("c1");
    expect(nativeFirst?.messages.map((item) => item.messageId)).toEqual(["t1", "t2"]);

    const nativeSecond = readThreadResult(threadStore, "discord:channel:th1:t3", 0, 10);
    expect(nativeSecond?.thread.kind).toBe("inferred_channel_thread");
    expect(nativeSecond?.thread.parent_channel_id).toBe("c1");
    expect(nativeSecond?.messages.map((item) => item.messageId)).toEqual(["t3", "t4"]);

    expect(messageIds(threadStore, "discord:channel:c1:m1", 0, 10)).toEqual(["m1", "m2"]);

    expect(messageIds(threadStore, "discord:channel:c1:m3", 0, 10)).toEqual(["m3"]);

    const service = threadService(threadStore, {
      summarizer: async ({ threadId }) => ({
        title: threadId === "discord:channel:th1:t1" ? "Native parent thread" : "Other thread",
        brief: threadId === "discord:channel:th1:t1" ? "native parent allowlist" : "other thread",
        topics: [],
      }),
    });
    await service.runSummarization({ now: Date.now() + 7 * HOUR });
    const allowedByParent = await serviceRead(service, { threadId: "discord:channel:th1:t1" });
    expect(allowedByParent.thread.session.parentChannelId).toBe("c1");
  });

  it("uses mention-mode reply-chain grouping inside native Discord threads", async () => {
    using stores = await openSurfaceStores();
    const { searchStore, surfaceStore, threadStore } = stores;
    const cfg = parseCoreConfigV1ToUniversal({
      surface: {
        discord: {
          botName: "lilac",
          allowedChannelIds: ["parent-channel"],
        },
        router: {
          defaultMode: "active",
          sessionModes: {
            "parent-channel": { mode: "mention" },
          },
        },
      },
    });

    const nativeThread = {
      channelId: "thread-channel",
      guildId: "guild-1",
      parentChannelId: "parent-channel",
    };
    surfaceStore.upsertSession({
      channelId: "parent-channel",
      guildId: "guild-1",
      type: "channel",
      updatedTs: 1,
    });
    surfaceStore.upsertSession({ ...nativeThread, type: "thread", updatedTs: 1 });

    searchStore.upsertMessages([
      msg({
        ...nativeThread,
        messageId: "a0",
        userId: "user-a",
        text: "first topic preface",
        ts: 500,
      }),
      msg({
        ...nativeThread,
        messageId: "a1",
        userId: "user-a",
        text: "first topic question",
        ts: 1_000,
      }),
      msg({
        ...nativeThread,
        messageId: "a2",
        userId: "bot",
        userName: "lilac",
        text: "first topic answer",
        ts: 2_000,
      }),
      msg({
        ...nativeThread,
        messageId: "b1",
        userId: "user-b",
        text: "second topic question",
        ts: 3_000,
      }),
      msg({
        ...nativeThread,
        messageId: "b2",
        userId: "bot",
        userName: "lilac",
        text: "second topic answer",
        ts: 4_000,
      }),
    ]);

    upsertRelations(
      surfaceStore,
      [
        { messageId: "a0", authorId: "user-a", ts: 500 },
        { messageId: "a1", authorId: "user-a", ts: 1_000 },
        { messageId: "a2", authorId: "bot", ts: 2_000, replyToMessageId: "a1" },
        { messageId: "b1", authorId: "user-b", ts: 3_000 },
        { messageId: "b2", authorId: "bot", ts: 4_000, replyToMessageId: "b1" },
      ],
      nativeThread,
    );

    const refreshed = threadStore.refreshInferredThreads({ cfg });
    expect(refreshed.threads).toBe(2);

    const first = readThreadResult(threadStore, "discord:channel:thread-channel:a0", 0, 10);
    expect(first?.thread.parent_channel_id).toBe("parent-channel");
    expect(first?.messages.map((item) => item.messageId)).toEqual(["a0", "a1", "a2"]);

    const second = readThreadResult(threadStore, "discord:channel:thread-channel:b1", 0, 10);
    expect(second?.thread.parent_channel_id).toBe("parent-channel");
    expect(second?.messages.map((item) => item.messageId)).toEqual(["b1", "b2"]);
  });

  it("reports damaged stored data as internal and a blank thread id as usage", async () => {
    using stores = await openStores();
    const { searchStore, threadStore, dbPath } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "m1", userId: "u1", text: "we discussed vector search for memory", ts: 1 }),
      msg({ messageId: "m2", userId: "u2", text: "sqlite vec can back thread embeddings", ts: 2 }),
    ]);
    const service = threadService(threadStore, {
      summarizer: async () => ({ title: "Title", brief: "Brief", topics: ["topic"] }),
    });
    const run = await service.runSummarization({ now: Date.now() + 2 * HOUR });
    expect(run.summarized).toBe(1);
    using database = new Database(dbPath, { strict: true });
    database.run("UPDATE conversation_thread_summaries SET importance = 'bogus'");
    const tool = new ConversationThread({ service: createConversationThreadToolService(service) });

    expect(
      await tool.call("conversation.thread.metadata", { threadIds: ["discord:channel:c1:m1"] }),
    ).toMatchObject({ status: "error", error: { kind: "internal" } });
    expect(await tool.call("conversation.thread.metadata", { threadIds: [" "] })).toMatchObject({
      status: "error",
      error: { kind: "usage", message: "conversation thread metadata requires threadIds" },
    });
  });

  it("summarizes, searches, and reads through conversation.thread tools", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "m1", userId: "u1", text: "we discussed vector search for memory", ts: 1 }),
      msg({ messageId: "m2", userId: "u2", text: "sqlite vec can back thread embeddings", ts: 2 }),
    ]);

    const service = threadService(threadStore, {
      summarizer: async () => ({
        title: "Memory search architecture",
        brief:
          "Discussion about retrieving prior conversations with thread summaries and vector search.",
        topics: ["memory retrieval", "thread summaries", "vector search"],
        retrievalHints: ["conversation memory retrieval architecture"],
        aboutness: {
          domains: ["conversation memory"],
          situations: ["thread retrieval architecture planning"],
          complaintTargets: [],
          entities: ["sqlite-vec"],
          userWouldAskForThisAs: ["conversation thread search design"],
        },
        importance: "high",
        importanceReasons: ["Captures reusable architecture decisions for conversation retrieval."],
      }),
    });
    const tool = new ConversationThread({ service: createConversationThreadToolService(service) });

    const eligibleNow = Date.now() + 2 * HOUR;
    const dryRun = await service.runSummarization({ dryRun: true, now: eligibleNow });
    expect(dryRun.eligible).toBe(1);
    expect(dryRun.summarized).toBe(0);
    expect(
      serverToolValue(
        await resolveConversationThreadSummarizationToolOperation(
          Promise.resolve(Result.ok(dryRun)),
        ),
      ),
    ).toBe(dryRun);

    const remoteFailure = new ConversationThreadSummarizationRemoteError({
      jobId: "job-failed",
      remoteMessage: "provider unavailable",
      message: "provider unavailable",
    });
    const failedToolOperation = await resolveConversationThreadSummarizationToolOperation(
      Promise.resolve(Result.err(remoteFailure)),
    );
    expect(failedToolOperation).toMatchObject({
      status: "error",
      error: { message: "provider unavailable" },
    });

    const run = await service.runSummarization({ now: eligibleNow });
    expect(run.summarized).toBe(1);

    const compactSearch = serverToolValue(
      await tool.call("conversation.thread.search", {
        query: "vector retrieval",
      }),
    ) as {
      results: Array<{
        threadId: string;
        title: string;
        brief: string;
      }>;
    };
    expect(Object.keys(compactSearch.results[0] ?? {}).sort()).toEqual([
      "brief",
      "surface",
      "threadId",
      "title",
    ]);
    expect(compactSearch.results[0]?.title).toBe("Memory search architecture");

    const search = serverToolValue(
      await tool.call("conversation.thread.search", {
        query: "vector retrieval",
        verbose: true,
      }),
    ) as {
      results: Array<{
        threadId: string;
        title: string;
        retrievalHints: string[];
        aboutness: { userWouldAskForThisAs: string[] };
        importance: string;
        importanceReasons: string[];
      }>;
    };
    expect(search.results[0]?.title).toBe("Memory search architecture");
    expect(search.results[0]?.retrievalHints).toEqual([
      "conversation memory retrieval architecture",
    ]);
    expect(search.results[0]?.aboutness.userWouldAskForThisAs).toEqual([
      "conversation thread search design",
    ]);
    expect(search.results[0]?.importance).toBe("high");
    expect(search.results[0]?.importanceReasons).toEqual([
      "Captures reusable architecture decisions for conversation retrieval.",
    ]);

    const metadata = serverToolValue(
      await tool.call("conversation.thread.metadata", {
        threadIds: [search.results[0]!.threadId, "missing-thread"],
      }),
    ) as {
      threads: Array<{
        threadId: string;
        title?: string;
        brief?: string;
        retrievalHints?: string[];
        aboutness?: { domains: string[] };
        importance?: string;
        importanceReasons?: string[];
        messageCount: number;
        messages?: unknown;
      }>;
      missing: string[];
    };
    expect(metadata.missing).toEqual(["missing-thread"]);
    expect(metadata.threads).toHaveLength(1);
    expect(metadata.threads[0]?.title).toBe("Memory search architecture");
    expect(metadata.threads[0]?.brief).toBe(
      "Discussion about retrieving prior conversations with thread summaries and vector search.",
    );
    expect(metadata.threads[0]?.retrievalHints).toEqual([
      "conversation memory retrieval architecture",
    ]);
    expect(metadata.threads[0]?.aboutness?.domains).toEqual(["conversation memory"]);
    expect(metadata.threads[0]?.importance).toBe("high");
    expect(metadata.threads[0]?.importanceReasons).toEqual([
      "Captures reusable architecture decisions for conversation retrieval.",
    ]);
    expect(metadata.threads[0]?.messageCount).toBe(2);
    expect(metadata.threads[0]?.messages).toBeUndefined();

    const read = serverToolValue(
      await tool.call("conversation.thread.read", {
        threadId: search.results[0]!.threadId,
        offset: 1,
        limit: 1,
      }),
    ) as {
      thread: {
        retrievalHints?: string[];
        aboutness?: { domains: string[] };
        importance?: string;
        importanceReasons?: string[];
      };
      page: { total: number; hasMore: boolean };
      messages: Array<{ messageId: string; content: string; text?: string }>;
    };
    expect(read.thread.retrievalHints).toEqual(["conversation memory retrieval architecture"]);
    expect(read.thread.aboutness?.domains).toEqual(["conversation memory"]);
    expect(read.thread.importance).toBe("high");
    expect(read.page.total).toBe(2);
    expect(read.page.hasMore).toBe(false);
    expect(read.messages.map((item) => item.messageId)).toEqual(["m2"]);
    expect(read.messages[0]?.content).toBe("sqlite vec can back thread embeddings");
    expect(read.messages[0]?.text).toBeUndefined();

    const entries = await tool.list();
    const searchEntry = entries.find((item) => item.callableId === "conversation.thread.search");
    expect(searchEntry?.primaryPositional).toEqual({ field: "query", variadic: true });
    const metadataEntry = entries.find(
      (item) => item.callableId === "conversation.thread.metadata",
    );
    expect(metadataEntry?.primaryPositional).toEqual({ field: "threadIds", variadic: true });
    const readEntry = entries.find((item) => item.callableId === "conversation.thread.read");
    expect(readEntry?.primaryPositional).toEqual({ field: "threadId" });
    const entry = entries.find(
      (item) => item.callableId === "conversation.thread.runSummarization",
    );
    expect(entry?.hidden).toBe(true);

    expect(
      await tool.call("conversation.thread.read", {
        offset: 0,
      }),
    ).toMatchObject({
      status: "error",
      error: {
        kind: "usage",
        message: expect.stringContaining("conversation.thread.read has invalid input."),
      },
    });
    expect(await tool.call("conversation.thread.metadata", {})).toMatchObject({
      status: "error",
      error: {
        kind: "usage",
        message: expect.stringContaining("conversation.thread.metadata has invalid input."),
      },
    });
  });

  it("continues after hard failures and backs failed threads off", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "a1", userId: "u1", text: "first eligible thread", ts: 1 }),
      msg({ messageId: "a2", userId: "u2", text: "first eligible reply", ts: 2 }),
      msg({ messageId: "b1", userId: "u1", text: "second eligible thread", ts: 2 * HOUR }),
      msg({ messageId: "b2", userId: "u2", text: "second eligible reply", ts: 2 * HOUR + 1 }),
    ]);

    const attemptedThreadIds: string[] = [];
    const service = threadService(threadStore, {
      summarizer: async ({ threadId }) => {
        attemptedThreadIds.push(threadId);
        throw new ConversationThreadOperationFailed({
          operation: "summarize-thread",
          message: "model rejected request",
        });
      },
    });

    const now = Date.now() + 3 * HOUR;
    const failed = await service.runSummarization({ now });
    expect(failed.failed).toBe(2);
    expect(attemptedThreadIds).toEqual(["discord:channel:c1:a1", "discord:channel:c1:b1"]);
    expect(threadStore.listEligibleForSummarization({ now: now + 1 })).toEqual([]);
    searchStore.upsertMessages([
      msg({ channelId: "c2", messageId: "new-1", userId: "u1", text: "new topic", ts: 1 }),
      msg({ channelId: "c2", messageId: "new-2", userId: "u2", text: "new reply", ts: 2 }),
    ]);
    threadStore.refreshInferredChannel({ channelId: "c2" });
    expect(
      threadStore
        .listEligibleForSummarization({ now: now + HOUR })
        .map((item) => item.thread.thread_id),
    ).toEqual(["discord:channel:c2:new-1", "discord:channel:c1:a1", "discord:channel:c1:b1"]);
  });

  it("does not apply stale failure backoff after concurrent content invalidation", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "race-1", userId: "u1", text: "race topic", ts: 1 }),
      msg({ messageId: "race-2", userId: "u2", text: "race reply", ts: 2 }),
    ]);

    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const service = threadService(threadStore, {
      summarizer: async () => {
        started.resolve();
        await release.promise;
        throw new ConversationThreadOperationFailed({
          operation: "summarize-thread",
          message: "stale attempt failed",
        });
      },
    });
    const run = service.runSummarization({ now: Date.now() + 2 * HOUR });
    await started.promise;
    threadStore.invalidateMaterializedMessages({ channelId: "c1", messageIds: ["race-2"] });
    release.resolve();
    expect((await run).failed).toBe(1);

    const row = threadStore.getThread("discord:channel:c1:race-1");
    expect(row?.maintenance_attempted_at).toBeNull();
    expect(row?.maintenance_retry_after).toBeNull();
  });

  it("discards a summary completed after a content revision changed", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "m1", userId: "u1", text: "first", ts: 1 }),
      msg({ messageId: "m2", userId: "u2", text: "second", ts: 2 }),
    ]);

    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const service = threadService(threadStore, {
      summarizer: async () => {
        started.resolve();
        await release.promise;
        return { title: "Stale summary", brief: "Stale summary", topics: [] };
      },
    });
    const run = service.runSummarization({ now: Date.now() + 2 * HOUR });
    await started.promise;
    searchStore.upsertMessages([
      msg({ messageId: "m2", userId: "u2", text: "edited in flight", ts: 2, editedTs: 3 }),
    ]);
    threadStore.invalidateMaterializedMessages({ channelId: "c1", messageIds: ["m2"] });
    release.resolve();

    expect(await run).toMatchObject({ summarized: 0, failed: 0 });
    const threadId = "discord:channel:c1:m1";
    expect(getSummaryResult(threadStore, threadId)).toBeNull();
    expect(threadStore.getThread(threadId)?.summary_input_hash).toStartWith("dirty:");
  });

  it("uses active !cont as a forward thread merge across natural groups", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;

    searchStore.upsertMessages([
      msg({ messageId: "a", userId: "u1", text: "A", ts: 0 }),
      msg({ messageId: "b", userId: "u2", text: "B", ts: 1 }),
      msg({
        messageId: "d",
        userId: "u1",
        text: "@lilac !cont=2 D",
        ts: 2 * HOUR,
      }),
      msg({ messageId: "e", userId: "u2", text: "E", ts: 2 * HOUR + 1 }),
    ]);

    const refreshed = threadStore.refreshInferredThreads({ cfg: testConfig() });
    expect(refreshed.threads).toBe(1);
    expect(messageIds(threadStore, "discord:channel:c1:a", 0, 10)).toEqual(["a", "b", "d", "e"]);
  });

  it("does not classify SQLite-looking Error text as a driver failure", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "busy-a1", userId: "u1", text: "first eligible thread", ts: 1 }),
      msg({ messageId: "busy-a2", userId: "u2", text: "first eligible reply", ts: 2 }),
      msg({ messageId: "busy-b1", userId: "u1", text: "second eligible thread", ts: 2 * HOUR }),
      msg({ messageId: "busy-b2", userId: "u2", text: "second eligible reply", ts: 2 * HOUR + 1 }),
    ]);

    const attemptedThreadIds: string[] = [];
    const busyDefect = new Error("SQLITE_BUSY: database is locked");
    const service = threadService(threadStore, {
      summarizer: async ({ threadId }) => {
        attemptedThreadIds.push(threadId);
        if (threadId === "discord:channel:c1:busy-a1") {
          throw busyDefect;
        }
        return {
          title: threadId,
          brief: threadId,
          topics: [],
          retrievalHints: [],
        };
      },
    });

    await expect(service.runSummarization({ now: Date.now() + 3 * HOUR })).rejects.toBe(busyDefect);
    expect(attemptedThreadIds).toEqual(["discord:channel:c1:busy-a1"]);
  });

  it.each(["config", "tlsConfig"] as const)(
    "delays a thread whose summary call fails with an unknown error (%s)",
    async (name) => {
      using stores = await openStores();
      await using replies = useEmptyReplies();
      const { searchStore, threadStore } = stores;
      searchStore.upsertMessages([
        msg({ messageId: "p1", userId: "u1", text: "provider topic", ts: 1 }),
        msg({ messageId: "p2", userId: "u2", text: "provider reply", ts: 2 }),
      ]);
      const service = threadService(threadStore, { getConfig: async () => replies[name] });

      const now = Date.now() + 2 * HOUR;
      expect(await service.runSummarization({ now })).toMatchObject({
        failed: 1,
        failures: [{ threadId: "discord:channel:c1:p1", error: "Summary generation failed" }],
      });
      expect(threadStore.listEligibleForSummarization({ now: now + 1 })).toEqual([]);
    },
  );

  it("falls back when the planner model replies without text", async () => {
    using stores = await openStores();
    await using replies = useEmptyReplies();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "e1", userId: "u1", text: "empty topic", ts: 1 }),
      msg({ messageId: "e2", userId: "u2", text: "empty reply", ts: 2 }),
      msg({ messageId: "e3", userId: "u1", text: "empty later", ts: 2 * HOUR }),
      msg({ messageId: "e4", userId: "u2", text: "empty later reply", ts: 2 * HOUR + 1 }),
    ]);
    const service = threadService(threadStore, {
      getConfig: async () => replies.config,
      getEmbeddingAdapter: async () => equalEmbeddingAdapter,
      summarizer: async () => ({ title: "Empty", brief: "Empty summary", topics: [] }),
    });
    await service.runSummarization({ now: Date.now() + 2 * HOUR });

    const found = await serviceSearch(service, { query: "empty", verbose: true });
    expect(found.results).toHaveLength(2);
    expect(found.meta.queryAboutnessError).toBe("Query aboutness generation failed");
    const planned = await service.planAutoInjectSearch({ text: "empty" });
    expect(planned.isErr() && planned.error.message).toBe("Query planning failed");
  });

  it("treats every embedding error except a Panic as a failed embedding", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "n1", userId: "u1", text: "network topic", ts: 1 }),
      msg({ messageId: "n2", userId: "u2", text: "network reply", ts: 2 }),
    ]);
    const embeddingFails = (cause: Error) =>
      threadService(threadStore, {
        getEmbeddingAdapter: async () => ({
          ...equalEmbeddingAdapter,
          embed: async () => {
            throw cause;
          },
        }),
        summarizer: async () => ({ title: "Network", brief: "Network summary", topics: [] }),
      });
    const now = Date.now() + 2 * HOUR;

    const offline = embeddingFails(new Error("getaddrinfo ENOTFOUND"));
    expect(await offline.runSummarization({ now })).toMatchObject({
      failures: [{ error: "Thread embedding failed" }],
    });
    expect((await serviceSearch(offline, { query: "network" })).results).toHaveLength(1);

    const defect = new Panic({ message: "embedding defect" });
    await expect(serviceSearch(embeddingFails(defect), { query: "network" })).rejects.toBe(defect);
  });

  it("retries parse failures without aborting the summarization run", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "a1", userId: "u1", text: "first parse failure thread", ts: 1 }),
      msg({ messageId: "a2", userId: "u2", text: "first parse failure reply", ts: 2 }),
      msg({ messageId: "b1", userId: "u1", text: "second successful thread", ts: 2 * HOUR }),
      msg({ messageId: "b2", userId: "u2", text: "second successful reply", ts: 2 * HOUR + 1 }),
    ]);

    const attemptedThreadIds: string[] = [];
    const service = threadService(threadStore, {
      summarizer: async ({ threadId }) => {
        attemptedThreadIds.push(threadId);
        if (threadId === "discord:channel:c1:a1") {
          throw new ConversationThreadSummaryParseError("JSON Parse error: Unterminated string");
        }
        return {
          title: "Recovered thread",
          brief: "The run continued after a parse failure.",
          topics: [],
        };
      },
    });

    const run = await service.runSummarization({ now: Date.now() + 3 * HOUR });
    expect(run.failed).toBe(1);
    expect(run.summarized).toBe(1);
    expect(run.failures[0]?.threadId).toBe("discord:channel:c1:a1");
    expect(attemptedThreadIds).toEqual([
      "discord:channel:c1:a1",
      "discord:channel:c1:a1",
      "discord:channel:c1:a1",
      "discord:channel:c1:b1",
    ]);
  });

  it("uses configured summarization concurrency", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages(
      Array.from({ length: 4 }, (_, index) => [
        msg({
          messageId: `c${index}-1`,
          userId: "u1",
          text: `concurrent thread ${index} start`,
          ts: index * 2 * HOUR + 1,
        }),
        msg({
          messageId: `c${index}-2`,
          userId: "u2",
          text: `concurrent thread ${index} reply`,
          ts: index * 2 * HOUR + 2,
        }),
      ]).flat(),
    );

    let active = 0;
    let maxActive = 0;
    const pendingSummaries: Array<() => void> = [];
    const service = threadService(threadStore, {
      getConfig: async () => testConfigWithSummarization({ concurrency: 2 }),
      summarizer: async ({ threadId }) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        const gate = Promise.withResolvers<void>();
        pendingSummaries.push(gate.resolve);
        if (pendingSummaries.length === 2) {
          for (const resolve of pendingSummaries.splice(0)) resolve();
        }
        await gate.promise;
        active -= 1;
        return {
          title: threadId,
          brief: "Concurrent summary",
          topics: [],
        };
      },
    });

    const run = await service.runSummarization({ now: Date.now() + 10 * HOUR });
    expect(run.summarized).toBe(4);
    expect(maxActive).toBe(2);
  });

  it("bounds a run while reporting the full eligible backlog", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages(
      Array.from({ length: 3 }, (_, index) => [
        msg({
          messageId: `batch-${index}-1`,
          userId: "u1",
          text: `batch thread ${index}`,
          ts: index * 2 * HOUR + 1,
        }),
        msg({
          messageId: `batch-${index}-2`,
          userId: "u2",
          text: `batch reply ${index}`,
          ts: index * 2 * HOUR + 2,
        }),
      ]).flat(),
    );

    const service = threadService(threadStore, {
      summarizer: async ({ threadId }) => ({
        title: threadId,
        brief: threadId,
        topics: [],
      }),
    });
    const now = Date.now() + 8 * HOUR;

    const first = await service.runSummarization({ now, limit: 2, trigger: "periodic" });
    expect(first.eligible).toBe(2);
    expect(first.eligibleTotal).toBe(3);
    expect(first.eligibility.summary).toBe(3);
    expect(first.eligibility.embeddingOnly).toBe(0);
    expect(first.eligibility.reasons).toEqual({ "never-summarized": 3 });
    expect(first.summarized).toBe(2);

    const second = await service.runSummarization({ now, limit: 2, trigger: "periodic" });
    expect(second.eligible).toBe(1);
    expect(second.eligibleTotal).toBe(1);
    expect(second.summarized).toBe(1);
  });

  it("keeps concurrent scheduled-style summaries attached to their own thread ids", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    const threadCount = 16;
    searchStore.upsertMessages(
      Array.from({ length: threadCount }, (_, index) => [
        msg({
          messageId: `scheduled-${index}-1`,
          userId: "u1",
          text: `scheduled thread ${index} start`,
          ts: index * 2 * HOUR + 1,
        }),
        msg({
          messageId: `scheduled-${index}-2`,
          userId: "u2",
          text: `scheduled thread ${index} reply`,
          ts: index * 2 * HOUR + 2,
        }),
      ]).flat(),
    );

    const pendingSummaries: Array<{ index: number; resolve: () => void }> = [];
    const service = threadService(threadStore, {
      getConfig: async () => testConfigWithSummarization({ concurrency: 16 }),
      summarizer: async ({ threadId }) => {
        const index = Number(threadId.match(/scheduled-(\d+)-1$/u)?.[1] ?? "0");
        const gate = Promise.withResolvers<void>();
        pendingSummaries.push({ index, resolve: gate.resolve });
        if (pendingSummaries.length === threadCount) {
          pendingSummaries.sort((left, right) => right.index - left.index);
          for (const pending of pendingSummaries) pending.resolve();
        }
        await gate.promise;
        return {
          title: `Summary for ${threadId}`,
          brief: `Summary for ${threadId}`,
          topics: [`thread ${index}`],
        };
      },
    });

    const run = await service.runSummarization({ now: Date.now() + 40 * HOUR });
    expect(run.summarized).toBe(threadCount);
    for (let index = 0; index < threadCount; index++) {
      const threadId = `discord:channel:c1:scheduled-${index}-1`;
      expect(summaryTitle(threadStore, threadId)).toBe(`Summary for ${threadId}`);
    }
  });

  it("resolves the embedding adapter once per summarization run", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages(
      Array.from({ length: 4 }, (_, index) => [
        msg({
          messageId: `embed-once-${index}-1`,
          userId: "u1",
          text: `embedding resolver thread ${index} start`,
          ts: index * 2 * HOUR + 1,
        }),
        msg({
          messageId: `embed-once-${index}-2`,
          userId: "u2",
          text: `embedding resolver thread ${index} reply`,
          ts: index * 2 * HOUR + 2,
        }),
      ]).flat(),
    );

    let adapterCalls = 0;
    const service = new ConversationThreadService({
      store: threadStore,
      getConfig: async () => testConfigWithSummarization({ concurrency: 2 }),
      getEmbeddingAdapter: async () => {
        adapterCalls += 1;
        return fakeEmbeddingAdapter;
      },
      summarizer: async ({ threadId }) => ({
        title: threadId,
        brief: "Embedding resolver summary",
        topics: [],
      }),
    });

    const run = await service.runSummarization({ now: Date.now() + 10 * HOUR });
    expect(run.summarized).toBe(4);
    expect(adapterCalls).toBe(1);
  });

  it("force reruns fresh quiet summaries", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "f1", userId: "u1", text: "force start", ts: 1 }),
      msg({ messageId: "f2", userId: "u2", text: "force reply", ts: 2 }),
    ]);

    let calls = 0;
    const service = new ConversationThreadService({
      store: threadStore,
      getConfig: async () => testConfig(),
      summarizer: async () => {
        calls += 1;
        return {
          title: `Force summary ${calls}`,
          brief: "Force rerun summary",
          topics: [],
        };
      },
    });

    const now = Date.now() + 2 * HOUR;
    expect((await service.runSummarization({ now })).summarized).toBe(1);
    expect((await service.runSummarization({ now: now + 1 })).eligible).toBe(0);
    const forced = await service.runSummarization({ now: now + 2 * HOUR, force: true });
    expect(forced.summarized).toBe(1);
    expect(calls).toBe(2);
  });

  it("normalizes entities before summarization", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "e1", userId: "u1", text: "hello <@123>", ts: 1 }),
      msg({ messageId: "e2", userId: "u2", text: "see <#456>", ts: 2 }),
    ]);

    let summarizedTexts: string[] = [];
    let summarizedUserNames: Array<string | undefined> = [];
    const service = threadService(threadStore, {
      entityMapper: {
        normalizeIncomingText: (text) =>
          text
            .replace("<@u1>", "@Developer")
            .replace("<@u2>", "@Assistant")
            .replace("<@123>", "@Developer")
            .replace("<#456>", "#work"),
      },
      summarizer: async ({ messages }) => {
        summarizedTexts = messages.map((message) => message.text);
        summarizedUserNames = messages.map((message) => message.userName);
        return {
          title: "Entity normalized",
          brief: "Entity normalized summary",
          topics: [],
        };
      },
    });

    await service.runSummarization({ now: Date.now() + 2 * HOUR });
    expect(summarizedTexts).toEqual(["hello @Developer", "see #work"]);
    expect(summarizedUserNames).toEqual(["@Developer", "@Assistant"]);
  });

  it("uses importance as a small ranking nudge", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "high", userId: "u1", text: "needle architecture", ts: 1 }),
      msg({ messageId: "low", userId: "u1", text: "needle reaction", ts: 2 * HOUR }),
    ]);

    threadStore.refreshInferredThreads();
    threadStore.upsertSummary("discord:channel:c1:high", "high", {
      title: "Needle architecture",
      brief: "needle architecture",
      topics: [],
      importance: "high",
      importanceReasons: ["Documents durable architecture context."],
    });
    threadStore.upsertSummary("discord:channel:c1:low", "low", {
      title: "Needle reaction",
      brief: "needle reaction",
      topics: [],
      importance: "low",
      importanceReasons: ["Mostly a transient reaction."],
    });

    const service = threadService(threadStore);

    const result = await serviceSearch(service, { query: "needle", limit: 2, mode: "lexical" });
    expect(result.results.map((item) => item.threadId)).toEqual([
      "discord:channel:c1:high",
      "discord:channel:c1:low",
    ]);
  });

  it("indexes retrieval hints for colloquial search phrases", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "r1", userId: "u1", text: "designer workflow constraints", ts: 1 }),
      msg({ messageId: "r2", userId: "u2", text: "legacy frontend spec ambiguity", ts: 2 }),
    ]);

    threadStore.refreshInferredThreads();
    threadStore.upsertSummary("discord:channel:c1:r1", "r", {
      title: "Designer workflow constraints",
      brief: "Discussion of legacy frontend design specs.",
      topics: ["designer workflow"],
      retrievalHints: ["developer job rant about designer process"],
      aboutness: {
        domains: ["day job", "workplace"],
        situations: ["design handoff frustration"],
        complaintTargets: ["designer process"],
        entities: ["designer"],
        userWouldAskForThisAs: ["day job complaint about designer process"],
      },
    });

    const service = threadService(threadStore);

    const result = await serviceSearch(service, { query: "job rant", mode: "lexical" });
    expect(result.results[0]?.threadId).toBe("discord:channel:c1:r1");

    const aboutnessResult = await serviceSearch(service, {
      query: "day job",
      mode: "lexical",
      verbose: true,
    });
    expect(aboutnessResult.results[0]?.aboutness?.userWouldAskForThisAs).toEqual([
      "day job complaint about designer process",
    ]);
  });

  it("finds Chinese, Japanese, and Korean words inside a sentence", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    const titles = {
      zh: "部署伺服器到正式環境的 release 流程",
      ja: "データベースの移行を確認する",
      ko: "서버를 배포했습니다",
      escaped: "使用率50%以上_警告",
      similar: "使用率50個以上的警告",
    };
    for (const [index, [messageId, title]] of Object.entries(titles).entries()) {
      searchStore.upsertMessages([
        msg({ messageId, userId: "u1", text: title, ts: (index + 1) * 2 * HOUR }),
      ]);
      threadStore.refreshInferredThreads();
      threadStore.upsertSummary(`discord:channel:c1:${messageId}`, messageId, {
        title,
        brief: "A summary",
        topics: ["release notes"],
      });
    }

    const service = threadService(threadStore);
    const find = async (query: string) =>
      (await serviceSearch(service, { query, mode: "lexical" })).results
        .map((item) => item.title)
        .sort();
    expect(await find("部署")).toEqual([titles.zh]);
    expect(await find("「正式環境」 部署？")).toEqual([titles.zh]);
    expect(await find("移行")).toEqual([titles.ja]);
    expect(await find("배포")).toEqual([titles.ko]);
    expect(await find("部署 release")).toEqual([titles.zh]);
    expect(await find("部署 rollback")).toEqual([]);
    expect(await find("測試 release")).toEqual([]);
    expect(await find("使用率50%以上")).toEqual([titles.escaped]);
    expect(await find("以上_警告")).toEqual([titles.escaped]);
    expect(await find("release")).toHaveLength(5);
  });

  it("combines multiple query variants with verbose-only attribution", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "mq1", userId: "u1", text: "alpha beta topic", ts: 1 }),
      msg({ messageId: "mq2", userId: "u2", text: "alpha beta reply", ts: 2 }),
      msg({ messageId: "mq3", userId: "u1", text: "alpha only topic", ts: 2 * HOUR }),
      msg({ messageId: "mq4", userId: "u2", text: "alpha only reply", ts: 2 * HOUR + 1 }),
    ]);

    threadStore.refreshInferredThreads();
    threadStore.upsertSummary("discord:channel:c1:mq1", "mq1", {
      title: "Two query match",
      brief: "Thread matched by both query variants.",
      topics: [],
      retrievalHints: ["alpha beta"],
    });
    threadStore.upsertSummary("discord:channel:c1:mq3", "mq3", {
      title: "One query match",
      brief: "Thread matched by one query variant.",
      topics: [],
      retrievalHints: ["alpha"],
    });

    const service = threadService(threadStore);

    const compact = await serviceSearch(service, {
      query: ["alpha", "beta"],
      mode: "lexical",
      limit: 2,
    });
    expect(compact.results.map((item) => item.title)).toEqual([
      "Two query match",
      "One query match",
    ]);
    expect(compact.results[0]).not.toHaveProperty("queryAttribution");

    const verbose = await serviceSearch(service, {
      query: ["alpha", "beta"],
      mode: "lexical",
      limit: 2,
      verbose: true,
    });
    expect(verbose.meta).toMatchObject({ query: "alpha", queries: ["alpha", "beta"] });
    expect(verbose.results[0]?.score).toBe(1);
    expect(verbose.results[1]?.score).toBe(0.5);
    expect(verbose.results[0]?.queryAttribution).toEqual([
      {
        query: "alpha",
        rank: 2,
        selfScore: 1,
        contribution: 0.5,
        lexicalScore: 1,
        semanticScore: 0,
      },
      {
        query: "beta",
        rank: 1,
        selfScore: 1,
        contribution: 0.5,
        lexicalScore: 1,
        semanticScore: 0,
      },
    ]);
    expect(verbose.results[1]?.queryAttribution).toEqual([
      {
        query: "alpha",
        rank: 1,
        selfScore: 1,
        contribution: 0.5,
        lexicalScore: 1,
        semanticScore: 0,
      },
    ]);

    const thresholded = await serviceSearch(service, {
      query: ["alpha", "beta"],
      mode: "lexical",
      limit: 2,
      minScore: 0.75,
      verbose: true,
    });
    expect(thresholded.meta.minScore).toBe(0.75);
    expect(thresholded.results.map((item) => item.title)).toEqual(["Two query match"]);
  });

  it("uses one request-time aboutness capture to rerank subject coverage", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "job-1", userId: "u1", text: "work PR complaint", ts: 1 }),
      msg({ messageId: "job-2", userId: "u2", text: "coworker handoff", ts: 2 }),
      msg({ messageId: "social-1", userId: "u1", text: "social misunderstanding", ts: 2 * HOUR }),
      msg({
        messageId: "social-2",
        userId: "u2",
        text: "friend worried about offense",
        ts: 2 * HOUR + 1,
      }),
    ]);

    let queryCaptureCalls = 0;
    let capturedQueries: readonly string[] = [];
    const service = threadService(threadStore, {
      getEmbeddingAdapter: async () => equalEmbeddingAdapter,
      queryAboutnessSummarizer: async ({ queries }) => {
        queryCaptureCalls += 1;
        capturedQueries = queries;
        return {
          domains: ["day job", "workplace"],
          situations: ["complaining about current job", "workplace frustration"],
          targets: ["coworker handoff", "company process"],
          entities: ["employee"],
          userWouldAskForThisAs: ["employee complaining about day job"],
          intentSummary: "Find threads where an employee complains about workplace problems.",
        };
      },
      summarizer: async ({ threadId }) =>
        threadId.endsWith(":social-1")
          ? {
              title: "Social misunderstanding",
              brief: "A friend worried about offending an employee in a team chat interaction.",
              topics: ["friend anxiety about offense"],
              retrievalHints: ["friend worried employee was offended"],
              aboutness: {
                domains: ["team chat social conflict", "friend communication"],
                situations: ["friend suspected the employee was offended"],
                complaintTargets: [],
                entities: ["friend", "employee", "team chat"],
                userWouldAskForThisAs: ["friend worried employee was offended"],
              },
            }
          : {
              title: "Workplace PR handoff complaint",
              brief: "An employee complained about coworker PR handoff problems at their day job.",
              topics: ["workplace PR review frustration"],
              retrievalHints: ["work complaint about coworker PR"],
              aboutness: {
                domains: ["day job", "workplace", "software engineering"],
                situations: ["employee complained about current job PR handoff"],
                complaintTargets: ["coworker handoff", "company process"],
                entities: ["employee", "coworker", "PR"],
                userWouldAskForThisAs: ["employee complaining about day job PR handoff"],
              },
            },
    });

    await service.runSummarization({ now: Date.now() + 2 * HOUR });
    const result = await serviceSearch(service, {
      query: ["employee complaining about their day job", "employee venting about work stress"],
      mode: "hybrid",
      limit: 2,
      verbose: true,
    });

    expect(queryCaptureCalls).toBe(1);
    expect(capturedQueries).toEqual([
      "employee complaining about their day job",
      "employee venting about work stress",
    ]);
    expect(result.meta.queryAboutness?.domains).toEqual(["day job", "workplace"]);
    expect(result.results.map((item) => item.title)).toEqual([
      "Workplace PR handoff complaint",
      "Social misunderstanding",
    ]);
    expect(result.results[0]?.aboutnessCoverage?.matched).toBe(true);
    expect(result.results[1]?.aboutnessCoverage?.matched).toBe(false);
    expect(result.results[1]?.aboutnessCoverage?.matchReason).toBe("domain-mismatch");
    expect(result.results[1]?.aboutnessCoverage?.domainCoverage).toBe(0);
    expect(result.results[1]?.aboutnessCoverage?.highPrecisionCoverage).toBeLessThan(0.45);
    expect(result.results[1]?.aboutnessCoverage?.multiplier).toBe(0.35);
  });

  it("filters thread search by any visible participant", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "p1", userId: "u1", text: "shared topic alpha", ts: 1 }),
      msg({ messageId: "p2", userId: "u2", text: "shared topic reply", ts: 2 }),
      msg({ messageId: "p3", userId: "u3", text: "shared topic beta", ts: 2 * HOUR }),
      msg({ messageId: "p4", userId: "u4", text: "shared topic reply", ts: 2 * HOUR + 1 }),
    ]);

    const service = threadService(threadStore, {
      summarizer: async ({ threadId }) => ({
        title: threadId.endsWith(":p1") ? "Thread with u1 and u2" : "Thread with u3 and u4",
        brief: "Shared topic summary",
        topics: ["shared topic"],
        retrievalHints: ["shared topic"],
      }),
    });

    await service.runSummarization({ now: Date.now() + 2 * HOUR });
    const searchSharedTopic = (participantIdsAny: string[]) =>
      serviceSearch(service, {
        query: "shared topic",
        mode: "lexical",
        limit: 10,
        participantIdsAny,
      });
    const u1OrU2 = await searchSharedTopic(["u1", "u2"]);
    expect(u1OrU2.results.map((item) => item.title)).toEqual(["Thread with u1 and u2"]);

    const u2OrU3 = await searchSharedTopic(["u2", "u3"]);
    expect(u2OrU3.results.map((item) => item.title).sort()).toEqual([
      "Thread with u1 and u2",
      "Thread with u3 and u4",
    ]);

    const unrelated = await searchSharedTopic(["u5"]);
    expect(unrelated.results).toEqual([]);
  });

  it("uses precomputed query aboutness without a second capture", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "pre-1", userId: "u1", text: "precomputed topic", ts: 1 }),
      msg({ messageId: "pre-2", userId: "u2", text: "precomputed reply", ts: 2 }),
    ]);

    let queryCaptureCalls = 0;
    const service = threadService(threadStore, {
      queryAboutnessSummarizer: async () => {
        queryCaptureCalls += 1;
        throw new Error("should not be called");
      },
      autoInjectQueryPlanner: async () => ({
        searches: [
          {
            queries: ["precomputed topic"],
            aboutness: {
              domains: ["conversation memory"],
              situations: ["precomputed search"],
              targets: ["thread lookup"],
              entities: ["precomputed topic"],
              userWouldAskForThisAs: ["precomputed topic"],
              intentSummary: "Find the precomputed topic thread.",
            },
          },
        ],
      }),
      summarizer: async () => ({
        title: "Precomputed topic thread",
        brief: "A thread about a precomputed topic.",
        topics: ["precomputed topic"],
        retrievalHints: ["precomputed topic"],
      }),
    });

    await service.runSummarization({ now: Date.now() + 2 * HOUR });
    const plan = okValue(
      await service.planAutoInjectSearch({
        text: "Long message about precomputed topic",
      }),
    );
    const result = await serviceSearch(service, {
      query: plan.searches[0]!.queries,
      queryAboutness: plan.searches[0]!.aboutness,
      verbose: true,
    });

    expect(queryCaptureCalls).toBe(0);
    expect(result.results[0]?.title).toBe("Precomputed topic thread");
    expect(result.meta.queryAboutness?.intentSummary).toBe("Find the precomputed topic thread.");
  });

  it("keeps auto-inject cardinality limits out of the structured-output schema", () => {
    const jsonSchema = z.toJSONSchema(autoInjectQueryPlanSchema, {
      target: "draft-7",
      io: "input",
      reused: "inline",
    });
    const serialized = JSON.stringify(jsonSchema);
    const instructions = buildAutoInjectQueryPlanInstructions();

    expect(serialized).not.toContain("minItems");
    expect(serialized).not.toContain("maxItems");
    expect(instructions).toContain(
      'Return {"searches":[]} when the input has no identifiable subject',
    );
    expect(instructions).toContain("Use one search per distinct subject");
    expect(instructions).toContain("up to three");
    expect(instructions).toContain("Each search contains 1-3 short query variants");
  });

  it("uses the text planner only for text-only auto-inject input", () => {
    const cfg = testConfig();
    cfg.conversation.thread.autoInject = {
      ...cfg.conversation.thread.autoInject,
      plannerModel: "openai/gpt-5.6-luna",
      textPlannerModel: "openai/gpt-5.3-codex-spark",
    };

    expect(selectAutoInjectPlannerModel(cfg)).toEqual({
      model: "openai/gpt-5.3-codex-spark",
      source: "conversation.thread.autoInject.textPlannerModel",
    });
    expect(selectAutoInjectPlannerModel(cfg, "plain text")).toEqual({
      model: "openai/gpt-5.3-codex-spark",
      source: "conversation.thread.autoInject.textPlannerModel",
    });
    expect(
      selectAutoInjectPlannerModel(cfg, [
        { type: "text", text: "multipart text" },
        { type: "text", text: "more text" },
      ]),
    ).toEqual({
      model: "openai/gpt-5.3-codex-spark",
      source: "conversation.thread.autoInject.textPlannerModel",
    });
    expect(
      selectAutoInjectPlannerModel(cfg, [
        { type: "text", text: "see image" },
        {
          type: "file",
          data: new Uint8Array([1, 2, 3]),
          filename: "diagram.png",
          mediaType: "image/png",
        },
      ]),
    ).toEqual({
      model: "openai/gpt-5.6-luna",
      source: "conversation.thread.autoInject.plannerModel",
    });
  });

  it("retains plannerModel for text input when textPlannerModel is unset", () => {
    const cfg = testConfig();
    cfg.conversation.thread.autoInject = {
      ...cfg.conversation.thread.autoInject,
      plannerModel: "openai/gpt-5.6-luna",
    };

    expect(selectAutoInjectPlannerModel(cfg, "plain text")).toEqual({
      model: "openai/gpt-5.6-luna",
      source: "conversation.thread.autoInject.plannerModel",
    });
  });

  it("truncates overlong auto-inject search groups and query variants", async () => {
    const dbPath = await createDbPath();
    const threadStore = new ConversationThreadStore(dbPath);
    const aboutness = (intentSummary: string) => ({
      domains: [],
      situations: [],
      targets: [],
      entities: [],
      userWouldAskForThisAs: [intentSummary],
      intentSummary,
    });
    const service = threadService(threadStore, {
      autoInjectQueryPlanner: async () => ({
        searches: [
          {
            queries: ["one", "one alias", "one exact", "one extra"],
            aboutness: aboutness("Find first search threads."),
          },
          { queries: ["two"], aboutness: aboutness("Find second search threads.") },
          { queries: ["three"], aboutness: aboutness("Find third search threads.") },
          { queries: ["four"], aboutness: aboutness("Find fourth search threads.") },
        ],
      }),
    });

    const plan = okValue(
      await service.planAutoInjectSearch({ text: "Long message with many facets" }),
    );

    expect(plan.searches).toHaveLength(3);
    expect(plan.searches[0]?.queries).toEqual(["one", "one alias", "one exact"]);
    expect(plan.searches.map((search) => search.aboutness.intentSummary)).toEqual([
      "Find first search threads.",
      "Find second search threads.",
      "Find third search threads.",
    ]);

    threadStore.close();
  });

  it("falls back safely when request-time aboutness capture fails", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "fb-1", userId: "u1", text: "fallback topic", ts: 1 }),
      msg({ messageId: "fb-2", userId: "u2", text: "fallback reply", ts: 2 }),
      msg({ messageId: "fb-3", userId: "u1", text: "fallback later", ts: 2 * HOUR }),
      msg({ messageId: "fb-4", userId: "u2", text: "fallback later reply", ts: 2 * HOUR + 1 }),
    ]);

    const service = threadService(threadStore, {
      getEmbeddingAdapter: async () => equalEmbeddingAdapter,
      queryAboutnessSummarizer: async () => {
        throw new ConversationThreadOperationFailed({
          operation: "capture-query-aboutness",
          message: "query capture unavailable",
        });
      },
      summarizer: async ({ threadId }) => ({
        title: threadId.endsWith(":fb-3") ? "Newer fallback" : "Older fallback",
        brief: "Fallback summary",
        topics: [],
      }),
    });

    await service.runSummarization({ now: Date.now() + 2 * HOUR });
    const result = await serviceSearch(service, {
      query: ["fallback topic", "fallback later"],
      verbose: true,
    });
    expect(result.meta.queryAboutnessError).toContain("query capture unavailable");
    expect(result.results).toHaveLength(2);
    expect(result.results.every((item) => item.aboutnessCoverage?.multiplier === 1)).toBe(true);
    expect(
      result.results.every(
        (item) => item.aboutnessCoverage?.matchReason === "no-specific-aboutness",
      ),
    ).toBe(true);
  });

  it("ignores the description in recall unless it was embedded", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "ab-1", userId: "u1", text: "session tokens", ts: 1 }),
      msg({ messageId: "ab-2", userId: "u2", text: "session reply", ts: 2 }),
    ]);
    const embedded: string[] = [];
    const lexical = threadService(threadStore, {
      summarizer: async () => ({ title: "Auth", brief: "Tokens now use JWT", topics: [] }),
    });
    const failing = threadService(threadStore, {
      getEmbeddingAdapter: async () => ({
        ...equalEmbeddingAdapter,
        embed: async () => {
          throw new ConversationThreadOperationFailed({
            operation: "search-embedding",
            message: "embedding server unavailable",
          });
        },
      }),
    });
    const semantic = threadService(threadStore, {
      getEmbeddingAdapter: async () => ({
        ...equalEmbeddingAdapter,
        embed: async (input) => {
          embedded.push(input.text);
          return await equalEmbeddingAdapter.embed(input);
        },
      }),
    });
    await lexical.runSummarization({ now: Date.now() + 2 * HOUR });

    const about = "Moving the auth service from sessions to JWT";
    const plain = await serviceSearch(lexical, { query: "jwt", verbose: true });
    expect(plain.results).toHaveLength(1);
    for (const service of [lexical, failing]) {
      const described = await serviceSearch(service, { query: "jwt", about, verbose: true });
      expect(described.results.map(({ title, score }) => ({ title, score }))).toEqual(
        plain.results.map(({ title, score }) => ({ title, score })),
      );
    }

    await serviceSearch(semantic, { query: "jwt", about });
    expect(embedded.sort()).toEqual([about, "jwt"]);

    embedded.length = 0;
    await serviceSearch(semantic, { query: "jwt", about: "JWT" });
    expect(embedded).toEqual(["jwt"]);
  });

  it("interprets search queries with the planner model", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "pm-1", userId: "u1", text: "planner topic", ts: 1 }),
      msg({ messageId: "pm-2", userId: "u2", text: "planner reply", ts: 2 }),
      msg({ messageId: "pm-3", userId: "u1", text: "planner later", ts: 2 * HOUR }),
      msg({ messageId: "pm-4", userId: "u2", text: "planner later reply", ts: 2 * HOUR + 1 }),
    ]);
    const cfg = testConfig();
    cfg.conversation.thread.autoInject = {
      ...cfg.conversation.thread.autoInject,
      plannerModel: "unknown-planner",
    };
    const service = threadService(threadStore, {
      getConfig: async () => cfg,
      getEmbeddingAdapter: async () => equalEmbeddingAdapter,
      summarizer: async () => ({ title: "Planner", brief: "Planner summary", topics: [] }),
    });

    await service.runSummarization({ now: Date.now() + 2 * HOUR });
    const result = await serviceSearch(service, { query: "planner", verbose: true });
    expect(result.meta.queryAboutnessError).toContain(
      "conversation.thread.autoInject.plannerModel",
    );
  });

  it("clears matching summaries through the summarization runner", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "clear-1", userId: "u1", text: "clear topic", ts: 1 }),
      msg({ messageId: "clear-2", userId: "u2", text: "clear reply", ts: 2 }),
      msg({ messageId: "clear-other-1", userId: "u1", text: "other clear topic", ts: 2 * HOUR }),
      msg({
        messageId: "clear-other-2",
        userId: "u2",
        text: "other clear reply",
        ts: 2 * HOUR + 1,
      }),
    ]);

    let calls = 0;
    const service = threadService(threadStore, {
      summarizer: async () => {
        calls += 1;
        return {
          title: `Clear summary ${calls}`,
          brief: `Clear summary ${calls}`,
          topics: ["clear topic"],
          retrievalHints: [`clear hint ${calls}`],
        };
      },
    });

    const now = Date.now() + 2 * HOUR;
    expect((await service.runSummarization({ now })).summarized).toBe(2);
    expect(summaryTitle(threadStore, "discord:channel:c1:clear-1")).toBe("Clear summary 1");

    const dryRun = await service.runSummarization({
      clear: true,
      dryRun: true,
      threadId: "discord:channel:c1:clear-1",
      now,
    });
    expect(dryRun.cleared).toBe(0);
    expect(dryRun.threadIds).toEqual(["discord:channel:c1:clear-1"]);
    expect(summaryTitle(threadStore, "discord:channel:c1:clear-1")).toBe("Clear summary 1");

    const rerun = await service.runSummarization({
      clear: true,
      threadId: "discord:channel:c1:clear-1",
      now,
    });
    expect(rerun.cleared).toBe(1);
    expect(rerun.summarized).toBe(1);
    expect(summaryTitle(threadStore, "discord:channel:c1:clear-1")).toBe("Clear summary 3");
    expect(summaryTitle(threadStore, "discord:channel:c1:clear-other-1")).toBe("Clear summary 2");
  });

  it("passes gated prompt context to summarization in file order", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    using _promptData = await usePromptContext({
      memory: "---\nprivate: true\n---\nMemory context",
      user: "User context",
      entities: "Entity context",
    });

    searchStore.upsertMessages([
      msg({ messageId: "p1", userId: "u1", text: "prompt topic", ts: 1 }),
      msg({ messageId: "p2", userId: "u2", text: "prompt reply", ts: 2 }),
    ]);

    let promptContextText = "";
    const service = threadService(threadStore, {
      getConfig: async () => testConfigWithSummarization({ includePromptContext: true }),
      summarizer: async ({ promptContext }) => {
        promptContextText = promptContext?.text ?? "";
        return {
          title: "Prompt context thread",
          brief: "Prompt context summary",
          topics: [],
        };
      },
    });

    await service.runSummarization({ now: Date.now() + 2 * HOUR });
    expect(promptContextText).toBe(
      [
        "### MEMORY.md\nMemory context",
        "### USER.md\nUser context",
        "### ENTITIES.md\nEntity context",
      ].join("\n\n"),
    );
  });

  it("does not globally invalidate summaries when prompt context changes", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    using promptData = await usePromptContext({
      memory: "Memory context v1",
      user: "User context",
    });

    searchStore.upsertMessages([
      msg({ messageId: "pc1", userId: "u1", text: "context topic", ts: 1 }),
      msg({ messageId: "pc2", userId: "u2", text: "context reply", ts: 2 }),
    ]);

    let calls = 0;
    const seenPromptContexts: string[] = [];
    const service = threadService(threadStore, {
      getConfig: async () => testConfigWithSummarization({ includePromptContext: true }),
      summarizer: async ({ promptContext }) => {
        calls += 1;
        seenPromptContexts.push(promptContext?.text ?? "");
        return {
          title: `Prompt stale ${calls}`,
          brief: `Prompt stale ${calls}`,
          topics: [],
        };
      },
    });

    const now = Date.now() + 2 * HOUR;
    expect((await service.runSummarization({ now })).summarized).toBe(1);
    expect((await service.runSummarization({ now: now + 1 })).eligible).toBe(0);

    await fs.writeFile(path.join(promptData.dir, "prompts", "MEMORY.md"), "Memory context v2");
    const rerun = await service.runSummarization({ now: now + 2 });
    expect(rerun.eligible).toBe(0);
    expect(rerun.summarized).toBe(0);
    expect(calls).toBe(1);

    threadStore.invalidateMaterializedMessages({ channelId: "c1", messageIds: ["pc2"] });
    const contentRerun = await service.runSummarization({ now: now + 3 });
    expect(contentRerun.summarized).toBe(1);
    expect(calls).toBe(2);
    expect(seenPromptContexts[1]).toContain("Memory context v2");
  });

  it("adds maintenance retry columns to existing thread tables", async () => {
    const dbPath = await createEmptyDbPath();
    const db = new Database(dbPath);
    db.run(`
      CREATE TABLE conversation_threads (
        thread_id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        guild_id TEXT,
        parent_channel_id TEXT,
        kind TEXT NOT NULL,
        start_message_id TEXT NOT NULL,
        end_message_id TEXT NOT NULL,
        start_ts INTEGER NOT NULL,
        end_ts INTEGER NOT NULL,
        message_count INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_summarized_at INTEGER,
        last_embedded_at INTEGER,
        summary_input_hash TEXT,
        summary_prompt_context_hash TEXT,
        embedding_input_hash TEXT,
        summary_version INTEGER NOT NULL DEFAULT 1,
        embedding_version INTEGER NOT NULL DEFAULT 1
      );
    `);
    db.close();

    const threadStore = new ConversationThreadStore(dbPath);
    threadStore.close();
    const migrated = new Database(dbPath);
    const columns = migrated.query("PRAGMA table_info(conversation_threads)").all() as Array<{
      name: string;
    }>;
    expect(columns.map((column) => column.name)).toContain("maintenance_attempted_at");
    expect(columns.map((column) => column.name)).toContain("maintenance_retry_after");
    migrated.close();
  });

  it("drops legacy persisted facet weights during migration", async () => {
    const dbPath = await createEmptyDbPath();
    const db = new Database(dbPath);
    db.run(`
      CREATE TABLE conversation_thread_facets (
        thread_id TEXT NOT NULL,
        facet TEXT NOT NULL,
        text TEXT NOT NULL,
        weight REAL NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (thread_id, facet)
      );
    `);
    db.close();

    const threadStore = new ConversationThreadStore(dbPath);
    const migrated = new Database(dbPath);
    const columns = migrated.query("PRAGMA table_info(conversation_thread_facets)").all() as Array<{
      name: string;
    }>;
    expect(columns.map((column) => column.name)).not.toContain("weight");

    migrated.close();
    threadStore.close();
  });

  it("applies allowlist before search result limits", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ channelId: "c1", messageId: "allowed", userId: "u1", text: "needle allowed", ts: 1 }),
      ...Array.from({ length: 5 }, (_, index) =>
        msg({
          channelId: "c2",
          messageId: `disallowed-${index}`,
          userId: "u2",
          text: "needle disallowed",
          ts: 2 * HOUR + index * 2 * HOUR,
        }),
      ),
    ]);

    threadStore.refreshInferredThreads();
    threadStore.upsertSummary("discord:channel:c1:allowed", "allowed", {
      title: "Allowed needle",
      brief: "needle allowed result",
      topics: [],
    });
    for (let index = 0; index < 5; index++) {
      threadStore.upsertSummary(`discord:channel:c2:disallowed-${index}`, `disallowed-${index}`, {
        title: `Disallowed needle ${index}`,
        brief: "needle disallowed result",
        topics: [],
      });
    }

    const service = threadService(threadStore);

    const result = await serviceSearch(service, { query: "needle", limit: 1, mode: "lexical" });
    expect(result.results.map((item) => item.threadId)).toEqual(["discord:channel:c1:allowed"]);
  });

  it("summarizes first 40 and last 160 text messages for long threads", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages(
      Array.from({ length: 250 }, (_, index) =>
        msg({ messageId: `m${index}`, userId: "u1", text: `text message ${index}`, ts: index + 1 }),
      ),
    );

    let summarizedMessageIds: string[] = [];
    let omittedMessages = 0;
    const service = threadService(threadStore, {
      summarizer: async ({ messages, omittedMessages: omitted }) => {
        summarizedMessageIds = messages.map((message) => message.messageId);
        omittedMessages = omitted ?? 0;
        return {
          title: "Long thread",
          brief: "Long thread summary",
          topics: [],
        };
      },
    });

    await service.runSummarization({ now: Date.now() + 2 * HOUR });

    expect(summarizedMessageIds).toHaveLength(200);
    expect(omittedMessages).toBe(50);
    expect(summarizedMessageIds.slice(0, 40)).toEqual(
      Array.from({ length: 40 }, (_, index) => `m${index}`),
    );
    expect(summarizedMessageIds.slice(40)).toEqual(
      Array.from({ length: 160 }, (_, index) => `m${index + 90}`),
    );
  });

  it("includes newly indexed attachment-only messages and hydrates summary media", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({
        messageId: "m1",
        userId: "u1",
        text: "",
        ts: 1,
        raw: {
          attachments: [
            {
              id: "a1",
              url: "https://cdn.discordapp.com/attachments/1/2/old.png",
              filename: "diagram.png",
              mimeType: "image/png",
              size: 123,
            },
          ],
        },
      }),
      msg({ messageId: "m2", userId: "u2", text: "What do you think?", ts: 2 }),
    ]);
    threadStore.refreshInferredThreads();

    let summarizedUrl = "";
    const service = threadService(threadStore, {
      attachmentHydrator: async ({ refs }) =>
        Result.ok(
          refs.map((ref) => ({
            ref,
            attachments: [
              {
                id: "a1",
                url: "https://cdn.discordapp.com/attachments/1/2/fresh.png",
                filename: "diagram.png",
                mimeType: "image/webp",
                size: 456,
              },
            ],
          })),
        ),
      summarizer: async ({ messages }) => {
        summarizedUrl = messages[0]?.attachments[0]?.url ?? "";
        return { title: "Diagram discussion", brief: "A discussion about a diagram.", topics: [] };
      },
    });

    const result = await service.runSummarization({ now: Date.now() + 2 * HOUR });

    expect(result.summarized).toBe(1);
    expect(summarizedUrl).toContain("fresh.png");
    expect(threadStore.listMessages("discord:channel:c1:m1", 0, 10)[0]?.attachments).toEqual([
      { id: "a1", filename: "diagram.png", mimeType: "image/png", size: 123 },
    ]);
  });

  it("builds ordered multipart summary content with in-memory attachment bytes", async () => {
    using _fetch = stubFetch(
      async () =>
        new Response(new Uint8Array([1, 2, 3]), {
          headers: { "content-type": "image/png" },
        }),
    );
    const messages = await buildThreadSummaryModelMessages(diagramSummaryInput);
    const content = multipartUserContent(messages);
    expect(content.map((part) => part.type)).toEqual(["text", "text", "file"]);
    const file = content[2];
    expect(file?.type).toBe("file");
    if (file?.type === "file") expect(file.data).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("cuts the longest messages of a summary to a total size and keeps the others", async () => {
    const long = `start ${"長い文章".repeat(200_000)} end`;
    const message = diagramSummaryInput.messages[0]!;
    const texts = [long, "a short question", long, "x".repeat(3_000), long];
    const messages = await buildThreadSummaryModelMessages({
      ...diagramSummaryInput,
      messages: texts.map((text, ordinal) => ({ ...message, ordinal, text, attachments: [] })),
    });
    const parts = multipartUserContent(messages).flatMap((part) =>
      part.type === "text" ? [part.text] : [],
    );
    const [introduction, first, second, , fourth, last] = parts;
    expect(introduction).toContain("## Transcript");
    expect(Buffer.byteLength(parts.join(""))).toBeLessThan(301_000);
    expect(Buffer.byteLength(parts.join(""))).toBeGreaterThan(299_000);
    expect(second).toEndWith("\na short question");
    expect(fourth).toEndWith(texts[3]!);
    for (const part of [first!, last!]) {
      expect(part).toMatch(
        /\nstart [長い文章]+\n\[text truncated: \d+ middle characters omitted\]\n/u,
      );
      expect(part).toEndWith(" end");
      const omitted = Number(/truncated: (\d+)/u.exec(part)![1]);
      const marker = `\n[text truncated: ${omitted} middle characters omitted]\n`;
      const header = part.indexOf("\nstart ") + 1;
      expect(part.length - header - marker.length + omitted).toBe(long.length);
    }
  });

  it("omits unsupported utility media before downloading it", async () => {
    let fetchCalls = 0;
    using _fetch = stubFetch(async () => {
      fetchCalls += 1;
      return new Response(new Uint8Array([1, 2, 3]));
    });
    const messages = await buildThreadSummaryModelMessages({
      ...diagramSummaryInput,
      capability: null,
    });
    const content = multipartUserContent(messages);
    expect(content.map((part) => part.type)).toEqual(["text", "text", "text"]);
    expect(fetchCalls).toBe(0);
  });

  it("encodes inline file bytes as base64 and leaves other parts unchanged", () => {
    const bytes = new Uint8Array([0, 1, 2, 3, 4, 250, 251, 252]).subarray(2, 6);
    const text = { type: "text" as const, text: "See this diagram" };
    const url = new URL("https://example.com/diagram.png");
    const linked = { type: "file" as const, data: url, mediaType: "image/png" };
    const [encoded] = encodeInlineFileData([
      {
        role: "user",
        content: [
          text,
          linked,
          { type: "file", data: bytes, filename: "diagram.png", mediaType: "image/png" },
        ],
      },
    ]);

    expect(encoded).toEqual({
      role: "user",
      content: [
        text,
        linked,
        {
          type: "file",
          data: Buffer.from([2, 3, 4, 250]).toString("base64"),
          filename: "diagram.png",
          mediaType: "image/png",
        },
      ],
    });
  });

  it("filters planner media using the utility model capability", () => {
    const input = [
      {
        role: "user" as const,
        content: [
          {
            type: "file" as const,
            data: new Uint8Array([1, 2, 3]),
            filename: "diagram.png",
            mediaType: "image/png",
          },
        ],
      },
    ];
    const unsupported = filterUtilityModelAttachments(input, null);
    const supported = filterUtilityModelAttachments(input, {
      provider: "test",
      model: "vision",
      attachment: true,
      limit: { context: 10_000, output: 1_000 },
      modalities: { input: ["text", "image"] },
    });

    expect(
      unsupported[0]?.role === "user" && Array.isArray(unsupported[0].content)
        ? unsupported[0].content[0]?.type
        : null,
    ).toBe("text");
    expect(
      supported[0]?.role === "user" && Array.isArray(supported[0].content)
        ? supported[0].content[0]?.type
        : null,
    ).toBe("file");
  });

  it("treats summary and embedding version mismatches as stale", async () => {
    using stores = await openStores();
    const { dbPath, searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "m1", userId: "u1", text: "versioned thread", ts: 1 }),
      msg({ messageId: "m2", userId: "u2", text: "versioned reply", ts: 2 }),
    ]);
    threadStore.refreshInferredThreads();
    threadStore.upsertSummary("discord:channel:c1:m1", "hash", {
      title: "Versioned thread",
      brief: "A summary with old versions.",
      topics: [],
    });

    const db = new Database(dbPath);
    db.run(
      `
      UPDATE conversation_threads
      SET summary_version = 0,
          embedding_version = 0,
          last_embedded_at = last_summarized_at,
          updated_at = last_summarized_at
      WHERE thread_id = ?
      `,
      ["discord:channel:c1:m1"],
    );
    db.close();
    threadStore.refreshInferredThreads();
    expect(threadStore.getThread("discord:channel:c1:m1")?.summary_version).toBe(0);

    expect(
      threadStore
        .listEligibleForSummarization({ now: Date.now() + 2 * HOUR })
        .map((item) => item.thread.thread_id),
    ).toEqual(["discord:channel:c1:m1"]);

    const db2 = new Database(dbPath);
    db2.run(
      `
      UPDATE conversation_threads
      SET summary_version = ?,
          embedding_version = 0,
          last_embedded_at = last_summarized_at,
          updated_at = last_summarized_at
      WHERE thread_id = ?
      `,
      [CONVERSATION_THREAD_SUMMARY_VERSION, "discord:channel:c1:m1"],
    );
    db2.close();

    expect(
      threadStore
        .listEligibleForSummarization({
          now: Date.now() + 2 * HOUR,
          includeEmbeddingStale: true,
        })
        .map((item) => item.thread.thread_id),
    ).toEqual(["discord:channel:c1:m1"]);
  });

  it("uses sqlite-vec semantic search when embeddings are available", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "m1", userId: "u1", text: "we discussed sqlite storage internals", ts: 1 }),
      msg({ messageId: "m2", userId: "u2", text: "database indexing tradeoffs", ts: 2 }),
      msg({ messageId: "m3", userId: "u1", text: "later cooking discussion", ts: 2 + 2 * HOUR }),
      msg({ messageId: "m4", userId: "u3", text: "banana dessert follow-up", ts: 3 + 2 * HOUR }),
    ]);

    const service = threadService(threadStore, {
      getEmbeddingAdapter: async () => fakeEmbeddingAdapter,
      queryAboutnessSummarizer: echoQueryAboutness,
      summarizer: async ({ threadId }) =>
        threadId.endsWith(":m3") ? dessertSummary : databaseSummary,
    });

    const run = await service.runSummarization({ now: Date.now() + 2 * HOUR });
    expect(run.summarized).toBe(2);
    expect(threadStore.isVectorSearchAvailable()).toBe(true);

    const result = await serviceSearch(service, {
      query: "yellow fruit",
      mode: "semantic",
      verbose: true,
    });
    expect(result.meta.vectorAvailable).toBe(true);
    expect(result.results[0]?.title).toBe("Dessert planning");
    expect(result.results[0]?.semanticScore).toBeGreaterThan(0);

    const participantFiltered = await serviceSearch(service, {
      query: "conversation",
      mode: "lexical",
      participantId: "u2",
    });
    expect(participantFiltered.results.map((item) => item.title)).toEqual(["Database storage"]);

    const timeFiltered = await serviceSearch(service, {
      query: "conversation",
      mode: "lexical",
      afterTs: HOUR,
    });
    expect(timeFiltered.results.map((item) => item.title)).toEqual(["Dessert planning"]);
  });

  it("merges lexical and semantic auto-inject candidates even when a word matches", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "m1", userId: "u1", text: "sqlite storage", ts: 1 }),
      msg({ messageId: "m2", userId: "u2", text: "database indexing", ts: 2 }),
      msg({ messageId: "m3", userId: "u1", text: "later cooking discussion", ts: 2 + 2 * HOUR }),
      msg({ messageId: "m4", userId: "u3", text: "banana dessert follow-up", ts: 3 + 2 * HOUR }),
    ]);
    const embeddedTexts: string[] = [];
    const service = threadService(threadStore, {
      getEmbeddingAdapter: async () => ({
        ...fakeEmbeddingAdapter,
        embed: async (input) => {
          embeddedTexts.push(input.text);
          return fakeEmbeddingAdapter.embed(input);
        },
      }),
      summarizer: async ({ threadId }) =>
        threadId.endsWith(":m3") ? dessertSummary : databaseSummary,
    });
    await service.runSummarization({ now: Date.now() + 2 * HOUR });
    const shortlist = async (
      input: Partial<
        Parameters<RuntimeConversationThreadService["shortlistAutoInjectCandidates"]>[0]
      >,
    ) =>
      okValue(
        await service.shortlistAutoInjectCandidates({
          text: "",
          limit: 5,
          semanticFallback: true,
          ...input,
        }),
      );

    // One matching word is enough; the planner-style search would require every token.
    const lexical = await shortlist({ text: "what did we decide on sqlite pragmas last week?" });
    expect(lexical.source).toBe("hybrid");
    expect(lexical.results.map((result) => result.title)).toContain("Database storage");
    expect(new Set(lexical.results.map((result) => result.threadId)).size).toBe(
      lexical.results.length,
    );
    expect(lexical.results.length).toBeLessThanOrEqual(5);
    expect(lexical.results[0]?.timeRange).toBeDefined();

    const combined = await shortlist({ text: "sqlite yellow fruit", limit: 2 });
    expect(combined.source).toBe("hybrid");
    expect(combined.results.map((result) => result.title)).toEqual([
      "Database storage",
      "Dessert planning",
    ]);
    const oneSemantic = await shortlist({ text: "yellow fruit", limit: 1 });
    expect(oneSemantic.source).toBe("semantic");
    expect(oneSemantic.results.map((result) => result.title)).toEqual(["Dessert planning"]);
    expect((await shortlist({ text: "sqlite yellow fruit", limit: 1 })).results).toHaveLength(1);
    const lexicalOnly = await shortlist({ text: "sqlite yellow fruit", semanticFallback: false });
    expect(lexicalOnly.results.map((result) => result.title)).toEqual(["Database storage"]);

    const excluded = await shortlist({
      text: "sqlite yellow fruit",
      excludeThreadIds: [lexical.results[0]!.threadId],
    });
    expect(excluded.source).toBe("semantic");
    expect(excluded.results[0]?.title).toBe("Dessert planning");
    expect(excluded.results.map((result) => result.threadId)).not.toContain(
      lexical.results[0]!.threadId,
    );

    for (const url of [
      "https://example.test/banana",
      "http://example.test/banana",
      "www.example.test/banana",
      "https://example.test/Banana_(fruit)",
    ]) {
      const withoutUrl = await shortlist({ text: `sqlite ${url}`, limit: 2 });
      expect(embeddedTexts.at(-1)).toBe("sqlite");
      expect(withoutUrl.results.map((result) => result.title)).toEqual(["Database storage"]);
    }
    const embeddingCount = embeddedTexts.length;
    expect(await shortlist({ text: "https://example.test/banana" })).toEqual({
      source: "none",
      results: [],
    });
    expect(embeddedTexts).toHaveLength(embeddingCount);

    const noFallback = await shortlist({ text: "黃色水果", semanticFallback: false });
    expect(noFallback).toEqual({ source: "none", results: [] });

    const stopwordsOnly = await shortlist({ text: "what was that about", semanticFallback: false });
    expect(stopwordsOnly).toEqual({ source: "none", results: [] });
  });

  it("uses the latest embedding adapter on subsequent runs", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "hot-a1", userId: "u1", text: "sqlite storage", ts: 1 }),
      msg({ messageId: "hot-a2", userId: "u2", text: "database indexing", ts: 2 }),
      msg({ messageId: "hot-b1", userId: "u1", text: "cooking discussion", ts: 2 + 2 * HOUR }),
      msg({
        messageId: "hot-b2",
        userId: "u3",
        text: "banana dessert follow-up",
        ts: 3 + 2 * HOUR,
      }),
    ]);

    let currentAdapter: ConversationThreadEmbeddingAdapter | null = null;
    const service = threadService(threadStore, {
      getEmbeddingAdapter: async () => currentAdapter,
      queryAboutnessSummarizer: echoQueryAboutness,
      summarizer: async ({ threadId }) =>
        threadId.endsWith(":hot-b1") ? dessertSummary : databaseSummary,
    });

    const now = Date.now() + 2 * HOUR;
    expect((await service.runSummarization({ now })).summarized).toBe(2);
    const searchYellowFruit = () =>
      serviceSearch(service, { query: "yellow fruit", mode: "semantic", verbose: true });
    const disabled = await searchYellowFruit();
    expect(disabled.meta.vectorAvailable).toBe(false);

    currentAdapter = fakeEmbeddingAdapter;
    expect((await service.runSummarization({ now: now + 1, force: true })).summarized).toBe(2);
    const enabled = await searchYellowFruit();
    expect(enabled.meta.vectorAvailable).toBe(true);
    expect(enabled.results[0]?.title).toBe("Dessert planning");

    currentAdapter = { ...fakeEmbeddingAdapter, modelId: "fake-2d-v2" };
    const beforeReembed = await searchYellowFruit();
    expect(beforeReembed.meta.vectorAvailable).toBe(true);
    expect(beforeReembed.results).toEqual([]);

    const reembedded = await service.runSummarization({ now: now + 2 });
    expect(reembedded.eligible).toBe(2);
    expect(reembedded.eligibleTotal).toBe(2);
    expect(reembedded.eligibility.summary).toBe(0);
    expect(reembedded.eligibility.embeddingOnly).toBe(2);
    expect(reembedded.eligibility.reasons["embedding-model"]).toBe(2);
    expect(reembedded.summarized).toBe(0);
    const afterReembed = await searchYellowFruit();
    expect(afterReembed.results[0]?.title).toBe("Dessert planning");
  });

  it("embeds summary facets and query text directly", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "e1", userId: "u1", text: "design handoff", ts: 1 }),
      msg({ messageId: "e2", userId: "u2", text: "legacy frontend", ts: 2 }),
    ]);

    const embedded: Array<{ facet: string | undefined; text: string }> = [];
    const recordingAdapter: ConversationThreadEmbeddingAdapter = {
      modelId: "recording-2d",
      dimensions: 2,
      async embed(input) {
        embedded.push({ facet: input.facet, text: input.text });
        return new Float32Array([1, 0]);
      },
    };
    const service = threadService(threadStore, {
      getEmbeddingAdapter: async () => recordingAdapter,
      queryAboutnessSummarizer: echoQueryAboutness,
      summarizer: async () => ({
        title: "Design handoff problem",
        brief: "A designer prototype does not match the production frontend.",
        topics: ["designer workflow"],
        retrievalHints: ["design handoff rant", "legacy frontend complaint"],
        aboutness: {
          domains: ["day job", "frontend work"],
          situations: ["design handoff mismatch"],
          complaintTargets: ["designer prototype", "legacy frontend process"],
          entities: ["designer", "frontend"],
          userWouldAskForThisAs: ["job rant about design handoff"],
        },
      }),
    });

    await service.runSummarization({ now: Date.now() + 2 * HOUR });
    expect(embedded).toEqual([
      {
        facet: "combined",
        text: [
          "Design handoff problem",
          "A designer prototype does not match the production frontend.",
          "design handoff rant\nlegacy frontend complaint",
          "job rant about design handoff",
          "designer prototype\nlegacy frontend process",
          "day job\nfrontend work",
          "design handoff mismatch",
          "designer\nfrontend",
          "designer workflow",
        ].join("\n\n"),
      },
      { facet: "userWouldAskForThisAs", text: "job rant about design handoff" },
      {
        facet: "aboutnessComplaintTargets",
        text: "designer prototype\nlegacy frontend process",
      },
      { facet: "aboutnessDomains", text: "day job\nfrontend work" },
      { facet: "aboutnessSituations", text: "design handoff mismatch" },
      { facet: "aboutnessEntities", text: "designer\nfrontend" },
      { facet: "retrievalHints", text: "design handoff rant\nlegacy frontend complaint" },
      { facet: "title", text: "Design handoff problem" },
      {
        facet: "brief",
        text: "A designer prototype does not match the production frontend.",
      },
      { facet: "topics", text: "designer workflow" },
    ]);

    await serviceSearch(service, { query: "design handoff complaint", mode: "semantic" });
    expect(embedded.at(-1)).toEqual({ facet: "query", text: "design handoff complaint" });
  });

  it("aggregates semantic facet scores with normalized runtime weights", async () => {
    using stores = await openStores();
    const { searchStore, threadStore } = stores;
    searchStore.upsertMessages([
      msg({ messageId: "a1", userId: "u1", text: "single strong facet", ts: 1 }),
      msg({ messageId: "b1", userId: "u1", text: "multiple medium facets", ts: 2 * HOUR }),
    ]);

    threadStore.refreshInferredThreads();
    threadStore.upsertSummary("discord:channel:c1:a1", "ha", {
      title: "Single strong facet",
      brief: "Only combined matches.",
      topics: [],
    });
    threadStore.upsertSummary("discord:channel:c1:b1", "hb", {
      title: "Multiple weighted facets",
      brief: "Brief, topics, and title match together.",
      topics: ["topic match"],
    });

    const match = new Float32Array([1, 0]);
    const miss = new Float32Array([0, 1]);
    threadStore.upsertEmbeddings({
      threadId: "discord:channel:c1:a1",
      embeddingInputHash: "ea",
      modelId: "test-2d",
      dimensions: 2,
      embeddings: [
        { entryOrdinal: 0, facet: "combined", embedding: match },
        { entryOrdinal: 0, facet: "brief", embedding: miss },
        { entryOrdinal: 0, facet: "topics", embedding: miss },
        { entryOrdinal: 0, facet: "title", embedding: miss },
      ],
    });
    threadStore.upsertEmbeddings({
      threadId: "discord:channel:c1:b1",
      embeddingInputHash: "eb",
      modelId: "test-2d",
      dimensions: 2,
      embeddings: [
        { entryOrdinal: 0, facet: "combined", embedding: miss },
        { entryOrdinal: 0, facet: "brief", embedding: match },
        { entryOrdinal: 0, facet: "topics", embedding: match },
        { entryOrdinal: 0, facet: "title", embedding: match },
      ],
    });

    const results = searchSemanticResult(threadStore, {
      embedding: match,
      modelId: "test-2d",
      dimensions: 2,
      limit: 2,
    });

    expect(results.map((item) => item.threadId)).toEqual([
      "discord:channel:c1:b1",
      "discord:channel:c1:a1",
    ]);
    expect(results[0]?.semanticScore).toBeGreaterThan(results[1]?.semanticScore ?? 0);
    expect(results[0]?.semanticScore).toBeLessThanOrEqual(1);
  });
});

it("keeps unchanged membership rows while refreshing edited message content", async () => {
  const dbPath = await createDbPath();
  const search = new DiscordSearchStore(dbPath);
  const threads = new ConversationThreadStore(dbPath);
  search.upsertMessages([msg({ messageId: "m1", userId: "u", text: "before", ts: 1 })]);
  threads.refreshInferredThreads();
  const db = new Database(dbPath);
  db.run(
    "CREATE TABLE membership_writes(count INTEGER); INSERT INTO membership_writes VALUES(0); CREATE TRIGGER count_membership_insert AFTER INSERT ON conversation_thread_messages BEGIN UPDATE membership_writes SET count=count+1; END; CREATE TRIGGER count_membership_delete AFTER DELETE ON conversation_thread_messages BEGIN UPDATE membership_writes SET count=count+1; END;",
  );
  search.upsertMessages([msg({ messageId: "m1", userId: "u", text: "after", ts: 1 })]);
  threads.refreshInferredThreads();
  expect(db.query<{ count: number }, []>("SELECT count FROM membership_writes").get()?.count).toBe(
    0,
  );
  expect(threads.listMessages("discord:channel:c1:m1")[0]?.text).toBe("after");
  db.close();
  threads.close();
  search.close();
});
