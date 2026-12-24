import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ModelMessage } from "ai";
import { createMemoryBlobStore, type BlobRefV1 } from "@stanley2058/lilac-blob-storage";
import type { StoredMessageV1 } from "@stanley2058/lilac-event-bus";
import { createStoredMessageIdentityProjectionV1 } from "@stanley2058/lilac-transcript/stored-message-materialization";
import { SqliteTranscriptStore } from "@stanley2058/lilac-transcript/transcript-store";
import type { Result as ResultType } from "better-result";

import { migratedTranscriptDb } from "../../../transcript/tests/helpers/migrated-transcript-db";
import { SqliteAgentRunJournal } from "../../src/agent-run-journal";

const directories: string[] = [];

export async function removeCheckpointDirectories(): Promise<void> {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
}

export function resultValue<T, E>(result: ResultType<T, E>): T {
  if (result.status === "error") throw result.error;
  return result.value;
}

export function localImageRead(input: {
  readonly toolCallId: string;
  readonly path: string;
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly toolName?: string;
}): ModelMessage[] {
  const toolName = input.toolName ?? "read";
  return [
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: input.toolCallId,
          toolName,
          input: { path: input.path },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: input.toolCallId,
          toolName,
          output: {
            type: "content",
            value: [
              { type: "text", text: `Attached file from read: ${input.filename}` },
              {
                type: "file",
                data: { type: "data", data: Buffer.from(input.bytes).toString("base64") },
                mediaType: "image/png",
                filename: input.filename,
              },
            ],
          },
        },
      ],
    },
  ];
}

export function storedBlobs(messages: readonly StoredMessageV1[]): BlobRefV1[] {
  return messages.flatMap((message) => {
    if (typeof message.content === "string") return [];
    return message.content.flatMap((part) => {
      if (part.type === "blob") return [part.blob];
      if (part.type !== "tool-result" || part.output.type !== "content") return [];
      return part.output.value.flatMap((output) => (output.type === "blob" ? [output.blob] : []));
    });
  });
}

export async function checkpointFixture() {
  const directory = await mkdtemp(join(tmpdir(), "lilac-agent-run-checkpoint-blobs-"));
  directories.push(directory);
  const transcriptDbPath = join(directory, "transcripts.db");
  const journalDbPath = join(directory, "request-delivery.db");
  const blobStore = resultValue(await createMemoryBlobStore());
  const transcriptStore = new SqliteTranscriptStore(migratedTranscriptDb(transcriptDbPath));
  const owner = {
    requestDeliveryId: "11111111-1111-4111-8111-111111111111",
    requestId: "request-1",
    sessionId: "session-1",
  };
  const requestDeliveryDatabase = new Database(journalDbPath);
  requestDeliveryDatabase.run(`
    CREATE TABLE request_delivery_records (
      request_delivery_id TEXT PRIMARY KEY NOT NULL,
      request_id TEXT NOT NULL,
      state TEXT NOT NULL
    ) STRICT
  `);
  requestDeliveryDatabase.run(
    `INSERT INTO request_delivery_records (request_delivery_id, request_id, state)
     VALUES (?, ?, 'accepted')`,
    [owner.requestDeliveryId, owner.requestId],
  );
  requestDeliveryDatabase.close();
  const journal = new SqliteAgentRunJournal({ dbPath: journalDbPath });
  return {
    transcriptDbPath,
    journalDbPath,
    directory,
    blobStore,
    transcriptStore,
    owner,
    journal,
    identityProjection: createStoredMessageIdentityProjectionV1(),
  };
}
