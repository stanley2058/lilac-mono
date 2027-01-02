import {
  Collection,
  MessageFlagsBitField,
  type APIEmbed,
  type ActionRowBuilder,
  type ButtonBuilder,
  type Client,
  type EmbedBuilder,
} from "discord.js";
import type { SurfaceAttachment } from "@stanley2058/lilac-surface-contracts/types";
import { DiscordOutputStream } from "../../src/output/discord-output-stream";

const BOT_ID = "bot";

export function createFakeDiscordClient(opts?: {
  failEdit?: boolean;
  editFailure?: unknown;
  failEditWithFiles?: boolean;
  /** Discord attaches the files, but its answer does not arrive. */
  loseFileEditAnswer?: boolean;
  sendFailure?: unknown;
  failSendAt?: number;
  /** Discord stores the message of this attempt, but its answer does not arrive. */
  loseSendAnswerAt?: number;
  /** Runs before the client repeats its first creation, whose nonce Discord has forgotten by then. */
  onLateRepeat?: () => void;
  onSend?: (attempt: number) => void;
  failReplyAt?: number;
  /** As `loseSendAnswerAt`, for a reply. */
  loseReplyAnswerAt?: number;
  onReply?: (attempt: number) => void;
  replyFailure?: unknown;
  failResumeFetch?: boolean;
  /** What the cache of the client still has of each message. Only a forced fetch asks Discord. */
  cachedEmbeds?: readonly APIEmbed[];
  /** The next message fetches fail with these errors, in order. */
  messageFetchFailures?: Error[];
  /** So many messages of others are newer that the newest page has only these. */
  behindOthers?: boolean;
  onEdit?: (options: unknown) => void;
  guildPremiumTier?: number;
}): {
  client: Client;
  createdMessageIds: string[];
  deletedMessageIds: string[];
  /** Discord knows a nonce for some minutes only. */
  forgetNonces(): void;
  embedsOf(messageId: string): readonly APIEmbed[];
  attachedFiles(): string[][];
  deleteMessage(id: string): Promise<void>;
  /** The messages that still have a button. */
  messagesWithButton(): string[];
  sendAttempts: unknown[];
  replyAttemptOptions: unknown[];
  /** After which message each read of the channel looked, or null for the newest ones. */
  channelReads: (string | null)[];
  operations: Array<{
    kind: "send" | "reply" | "edit";
    messageId: string;
    parentId?: string;
    options: unknown;
  }>;
} {
  type RecordedOp = {
    kind: "send" | "reply" | "edit";
    messageId: string;
    parentId?: string;
    options: unknown;
  };

  type FakeMessage = {
    readonly id: string;
    readonly channelId: string;
    readonly attachments: Map<string, { id: string; name?: string }>;
    readonly author: { readonly id: string };
    readonly reference: { readonly messageId: string } | null;
    readonly flags: MessageFlagsBitField;
    content: string;
    embeds: readonly APIEmbed[];
    components: readonly object[];
    edit(options: unknown): Promise<FakeMessage>;
    reply(options: unknown): Promise<FakeMessage>;
    delete(): Promise<void>;
  };

  const operations: RecordedOp[] = [];
  const deletedMessageIds: string[] = [];
  const createdMessageIds: string[] = [];
  const messages = new Map<string, FakeMessage>();
  const messagesByNonce = new Map<unknown, FakeMessage>();
  let nextMessageId = 1;
  let nextAttachmentId = 1;
  let replyAttempts = 0;
  const sendAttempts: unknown[] = [];
  const replyAttemptOptions: unknown[] = [];
  const channelReads: (string | null)[] = [];
  const channelId = "chan";

  const fileCountFromOptions = (options: unknown): number => {
    if (!options || typeof options !== "object") return 0;
    const files = (options as { files?: unknown }).files;
    if (!Array.isArray(files)) return 0;
    return files.length;
  };

  const keepAttachmentIdsFromOptions = (options: unknown): Set<string> | null => {
    if (!options || typeof options !== "object") return null;
    const raw = (options as { attachments?: unknown }).attachments;
    if (!Array.isArray(raw)) return null;

    const keep = new Set<string>();
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const id = (item as { id?: unknown }).id;
      if (typeof id === "string") keep.add(id);
    }
    return keep;
  };

  const appendNewAttachments = (message: FakeMessage, options: unknown): void => {
    const names = uploadedFileNames(options);
    for (let i = 0; i < fileCountFromOptions(options); i++) {
      const id = `att_${nextAttachmentId++}`;
      message.attachments.set(id, { id, name: names[i] });
    }
  };

  const showOptions = (message: FakeMessage, options: unknown): void => {
    const { content, embeds } = options as {
      content?: string | null;
      embeds?: readonly EmbedBuilder[];
    };
    if (content !== undefined) message.content = content ?? "";
    if (embeds) message.embeds = embeds.map((embed) => embed.toJSON());
  };

  const replyTargetOf = (options: unknown): string | undefined =>
    (options as { reply?: { messageReference?: string } } | undefined)?.reply?.messageReference;

  const applyEditAttachments = (message: FakeMessage, options: unknown): void => {
    const keep = keepAttachmentIdsFromOptions(options);
    if (keep) {
      const idsToDelete: string[] = [];
      for (const id of message.attachments.keys()) {
        if (!keep.has(id)) {
          idsToDelete.push(id);
        }
      }
      for (const id of idsToDelete) {
        message.attachments.delete(id);
      }
    }

    appendNewAttachments(message, options);
  };

  const componentsFromOptions = (options: unknown): readonly object[] | undefined => {
    const { components } = options as { components?: readonly ActionRowBuilder<ButtonBuilder>[] };
    return components?.map((row) => ({
      type: row.data.type,
      components: row.components.map(({ data }) => ({
        customId: "custom_id" in data ? data.custom_id : null,
      })),
    }));
  };

  const createMessage = (params?: {
    operation: "send" | "reply";
    options: unknown;
    parentId?: string;
  }): FakeMessage => {
    const id = `m_${nextMessageId++}`;
    createdMessageIds.push(id);

    const attachments = new Map<string, { id: string; name?: string }>();
    const repliesTo = params?.parentId ?? replyTargetOf(params?.options);

    const message: FakeMessage = {
      id,
      channelId,
      attachments,
      author: { id: BOT_ID },
      reference: repliesTo ? { messageId: repliesTo } : null,
      flags: new MessageFlagsBitField((params?.options as { flags?: number } | undefined)?.flags),
      content: "",
      embeds: [],
      components: componentsFromOptions(params?.options ?? {}) ?? [],
      edit: async (options) => {
        operations.push({ kind: "edit", messageId: id, options });
        opts?.onEdit?.(options);
        if (opts?.editFailure) throw opts.editFailure;
        if (opts?.failEdit) throw new Error("edit failed");
        if (opts?.failEditWithFiles && fileCountFromOptions(options) > 0) {
          throw new Error("edit failed");
        }
        applyEditAttachments(message, options);
        showOptions(message, options);
        message.components = componentsFromOptions(options) ?? message.components;
        if (opts?.loseFileEditAnswer && fileCountFromOptions(options) > 0) {
          throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
        }
        return message;
      },
      reply: async (options) => {
        replyAttempts += 1;
        replyAttemptOptions.push(options);
        opts?.onReply?.(replyAttempts);
        if (replyAttempts === opts?.failReplyAt) {
          throw opts.replyFailure ?? new Error("reply failed");
        }
        const created = createMessage({ operation: "reply", parentId: id, options });
        if (replyAttempts === opts?.loseReplyAnswerAt) {
          throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
        }
        return created;
      },
      delete: async () => {
        deletedMessageIds.push(id);
        messages.delete(id);
      },
    };

    if (params) {
      operations.push({
        kind: params.operation,
        messageId: id,
        parentId: params.parentId,
        options: params.options,
      });
      appendNewAttachments(message, params.options);
      showOptions(message, params.options);
    }

    messages.set(id, message);
    return message;
  };

  const channel = {
    ...(opts?.guildPremiumTier === undefined
      ? {}
      : { guild: { premiumTier: opts.guildPremiumTier } }),
    send: async (options: unknown) => {
      if (opts?.sendFailure) throw opts.sendFailure;
      sendAttempts.push(options);
      opts?.onSend?.(sendAttempts.length);
      if (sendAttempts.length === opts?.failSendAt) {
        throw Object.assign(new Error("send unavailable"), { status: 503 });
      }
      const { nonce } = options as { nonce?: string };
      const message = messagesByNonce.get(nonce) ?? createMessage({ operation: "send", options });
      if (nonce) messagesByNonce.set(nonce, message);
      if (sendAttempts.length === 1 && opts?.onLateRepeat) {
        opts.onLateRepeat();
        return createMessage({ operation: "send", options });
      }
      if (sendAttempts.length === opts?.loseSendAnswerAt) {
        throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
      }
      return message;
    },
    messages: {
      fetch: async (
        options:
          | { readonly message: string; readonly force?: boolean }
          | { readonly after?: string; readonly limit: number },
      ) => {
        const failure = opts?.messageFetchFailures?.shift();
        if (failure) throw failure;
        if (opts?.failResumeFetch) throw new Error("resume fetch failed");
        if (!("message" in options)) {
          channelReads.push(options.after ?? null);
          if (!opts?.behindOthers || options.after) return new Collection(messages);
          return new Collection(
            Array.from({ length: 100 }, (_, index) => {
              const other = { id: `other_${index}`, author: { id: "other" } };
              return [other.id, other];
            }),
          );
        }
        const message = messages.get(options.message);
        if (!message) return null;
        if (options.force || !opts?.cachedEmbeds) return message;
        return { ...message, embeds: opts.cachedEmbeds };
      },
    },
  };

  const client = {
    user: { id: BOT_ID },
    channels: {
      fetch: async (id: string) => (id === channelId ? channel : null),
    },
  };

  return {
    client: client as unknown as Client,
    createdMessageIds,
    deletedMessageIds,
    forgetNonces: () => messagesByNonce.clear(),
    messagesWithButton: () =>
      [...messages.values()].filter(({ components }) => components.length > 0).map(({ id }) => id),
    embedsOf: (messageId) => messages.get(messageId)?.embeds ?? [],
    attachedFiles: () =>
      [...messages.values()].map((message) =>
        [...message.attachments.values()].map(({ name }) => name ?? ""),
      ),
    deleteMessage: (id) => messages.get(id)!.delete(),
    sendAttempts,
    replyAttemptOptions,
    channelReads,
    operations,
  };
}

export function createTestOutput(
  client: Client,
  overrides: Partial<ConstructorParameters<typeof DiscordOutputStream>[0]> = {},
): DiscordOutputStream {
  return new DiscordOutputStream({
    client,
    sessionRef: { platform: "discord", channelId: "chan" },
    outputMode: "inline",
    reasoningDisplayMode: "none",
    workingIndicators: ["Working"],
    ...overrides,
  });
}

export function hasFiles(options: unknown): boolean {
  if (!options || typeof options !== "object") return false;
  const files = (options as { files?: unknown }).files;
  return Array.isArray(files) && files.length > 0;
}

export function contentFromOptions(options: unknown): string | undefined {
  if (!options || typeof options !== "object") return undefined;
  const content = (options as { content?: unknown }).content;
  return typeof content === "string" ? content : undefined;
}

export function hasEmbeds(options: unknown): boolean {
  if (!options || typeof options !== "object") return false;
  const embeds = (options as { embeds?: unknown }).embeds;
  return Array.isArray(embeds) && embeds.length > 0;
}

export function embedDescriptionsFromOptions(options: unknown): string[] {
  if (!options || typeof options !== "object") return [];
  const embeds = (options as { embeds?: unknown }).embeds;
  if (!Array.isArray(embeds)) return [];

  return embeds.flatMap((embed) => {
    let serialized: unknown = embed;
    if (embed && typeof embed === "object") {
      const toJSON = (embed as { toJSON?: unknown }).toJSON;
      if (typeof toJSON === "function") serialized = toJSON.call(embed);
    }
    if (!serialized || typeof serialized !== "object") return [];
    const description = (serialized as { description?: unknown }).description;
    return typeof description === "string" ? [description] : [];
  });
}

export function embedFieldValuesFromOptions(options: unknown): string[] {
  if (!options || typeof options !== "object") return [];
  const embeds = (options as { embeds?: unknown }).embeds;
  if (!Array.isArray(embeds)) return [];

  const values: string[] = [];
  for (const embed of embeds) {
    let serialized: unknown = embed;
    if (embed && typeof embed === "object") {
      const toJSON = (embed as { toJSON?: unknown }).toJSON;
      if (typeof toJSON === "function") {
        serialized = toJSON.call(embed);
      }
    }

    if (!serialized || typeof serialized !== "object") continue;
    const fields = (serialized as { fields?: unknown }).fields;
    if (!Array.isArray(fields)) continue;

    for (const field of fields) {
      if (!field || typeof field !== "object") continue;
      const value = (field as { value?: unknown }).value;
      if (typeof value === "string") values.push(value);
    }
  }

  return values;
}

export function filesCount(options: unknown): number {
  if (!options || typeof options !== "object") return 0;
  const files = (options as { files?: unknown }).files;
  return Array.isArray(files) ? files.length : 0;
}

export function uploadedFileNames(options: unknown): string[] {
  if (!options || typeof options !== "object") return [];
  const files = (options as { files?: unknown }).files;
  if (!Array.isArray(files)) return [];

  const names: string[] = [];
  for (const file of files) {
    if (!file || typeof file !== "object") continue;
    const name = (file as { name?: unknown }).name;
    if (typeof name === "string") names.push(name);
  }
  return names;
}

export function allUploadedFileNames(
  operations: ReadonlyArray<{
    kind: "send" | "reply" | "edit";
    options: unknown;
  }>,
): string[] {
  return operations
    .filter((op) => hasFiles(op.options))
    .flatMap((op) => uploadedFileNames(op.options));
}

export function makeAttachment(index: number): SurfaceAttachment {
  return {
    kind: "image",
    mimeType: "image/png",
    filename: `image-${index}.png`,
    bytes: new Uint8Array([index]),
  };
}
