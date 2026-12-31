import { z } from "zod";
import type { CacheScope } from "@stanley2058/lilac-client";
import {
  catalogIdentifierSchema,
  identitySchema,
  modelReasoningSchema,
  nativeInputSchema,
  revisionSchema,
} from "@stanley2058/lilac-client-protocol";
import {
  readyUploadReference,
  referencedAttachment,
  uploadReferenceSchema,
} from "./attachment-reference";
import type { WebNativeCache } from "./cache";
import type { DraftThread } from "./draft-thread";
import {
  LOST_FILES_ERROR,
  opensTurn,
  UNCERTAIN_SEND_ERROR,
  UNSENT_ERROR,
  type PendingInput,
} from "./pending-input";
import type { Attachment, UploadReference } from "./types";

/** A send without a receipt. Core has seen it at most as `input`, which is stored before it goes out. */
export const storedSendSchema = z.strictObject({
  commandId: identitySchema,
  createdAt: revisionSchema,
  opensTurn: z.boolean(),
  text: z.string(),
  attachmentText: z.string().optional(),
  skillIds: z.array(catalogIdentifierSchema),
  mode: z.enum(["steer", "followup"]),
  modelId: catalogIdentifierSchema.optional(),
  reasoning: modelReasoningSchema.optional(),
  command: z.strictObject({ id: catalogIdentifierSchema, arguments: z.string() }).optional(),
  questionReply: z.strictObject({ messageId: identitySchema, token: z.string() }).optional(),
  attachments: z.array(uploadReferenceSchema),
  /** The browser drops files that were not fully uploaded, so this send can no longer be prepared. */
  filesLost: z.boolean(),
  input: nativeInputSchema.optional(),
  error: z.string().optional(),
  questionClosed: z.boolean().optional(),
  /** Set while the send still has to create its conversation. */
  creation: z
    .strictObject({
      commandId: identitySchema,
      title: z.string(),
      autoTitle: z.boolean().optional(),
    })
    .optional(),
});
export type StoredSend = z.infer<typeof storedSendSchema>;
export type ThreadSend = { threadId: string; send: StoredSend };

function uploadedReference(attachment: Attachment): UploadReference | undefined {
  const reference = readyUploadReference(attachment);
  if (reference) return reference;
  // A file from an earlier message has no staging.
  if (!attachment.file || attachment.state !== "ready" || !attachment.resourceId) return undefined;
  const { key, resourceId, file } = attachment;
  return { key, resourceId, name: file.name, type: file.type, size: file.size };
}

export function storedSend(
  entry: PendingInput,
  uploads: readonly Attachment[],
  creation?: DraftThread["creation"],
): StoredSend {
  const { submission } = entry;
  const attachments = submission.attachments.flatMap((attachment) => {
    const latest = uploads.find((upload) => upload.key === attachment.key) ?? attachment;
    return uploadedReference(latest) ?? [];
  });
  const rejected = entry.state === "rejected";
  return {
    commandId: entry.commandId,
    createdAt: entry.createdAt,
    opensTurn: opensTurn(entry),
    text: submission.text,
    attachmentText: submission.attachmentText,
    skillIds: submission.skillIds,
    mode: submission.mode,
    modelId: submission.modelId,
    reasoning: submission.reasoning,
    command: submission.command,
    questionReply: submission.questionReply,
    attachments,
    filesLost: !!entry.filesLost || attachments.length < submission.attachments.length,
    // Core refused this one, so a retry prepares a new one.
    input: rejected ? undefined : entry.input,
    error: rejected ? entry.error : undefined,
    questionClosed: entry.questionClosed,
    creation: creation && {
      commandId: creation.commandId,
      title: creation.title,
      autoTitle: creation.autoTitle,
    },
  };
}

/** Without a refusal, nothing here shows whether Core has the send. The browser can miss what went out. */
function restoredState(send: StoredSend): Pick<PendingInput, "state" | "error"> {
  const isRefused = !send.input && (!!send.error || !!send.creation);
  const reason = send.error ?? (isRefused ? UNSENT_ERROR : UNCERTAIN_SEND_ERROR);
  return {
    state: isRefused ? "rejected" : "uncertain",
    error: send.filesLost && !send.input ? LOST_FILES_ERROR : reason,
  };
}

export function restoredInput(send: StoredSend): PendingInput {
  const { text, attachmentText, skillIds, mode, modelId, reasoning, command, questionReply } = send;
  return {
    commandId: send.commandId,
    text,
    createdAt: send.createdAt,
    submission: {
      text,
      attachmentText,
      skillIds,
      mode,
      modelId,
      reasoning,
      command,
      questionReply,
      attachments: send.attachments.map(referencedAttachment),
    },
    restored: { opensTurn: send.opensTurn },
    filesLost: send.filesLost,
    questionClosed: send.questionClosed,
    input: send.input,
    ...restoredState(send),
  };
}

/** Retrying the creation reuses its command ID, so Core returns the conversation it already made. */
export function restoredCreation(send: StoredSend): DraftThread["creation"] {
  if (!send.creation) return undefined;
  return {
    ...send.creation,
    modelId: send.modelId,
    reasoning: send.reasoning,
    entry: { ...restoredInput(send), restored: undefined },
  };
}

/** Without these methods a send stays in memory only. */
export type SendCache = Partial<
  Pick<WebNativeCache, "createSend" | "updateSend" | "deleteSend" | "restoreSends">
>;

/** Brings the stored sends of one thread in line with a change of its pending ones. */
export async function storePendingChange(
  cache: SendCache,
  scope: CacheScope,
  threadId: string,
  before: readonly PendingInput[],
  after: readonly PendingInput[],
  uploads: readonly Attachment[],
): Promise<void> {
  const writes: (Promise<void> | undefined)[] = [];
  const previous = new Map(before.map((entry) => [entry.commandId, entry]));
  for (const entry of after) {
    const old = previous.get(entry.commandId);
    if (old === entry) continue;
    if (entry.state === "accepted") {
      writes.push(cache.deleteSend?.(scope, threadId, entry.commandId));
      continue;
    }
    const send = storedSend(entry, uploads);
    const store = old ? cache.updateSend : cache.createSend;
    writes.push(store?.call(cache, scope, threadId, send));
  }
  const kept = new Set(after.map((entry) => entry.commandId));
  for (const id of previous.keys())
    if (!kept.has(id)) writes.push(cache.deleteSend?.(scope, threadId, id));
  await Promise.all(writes);
}
