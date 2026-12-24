import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";

import type { ModelMessage } from "ai";
import type { StoredMessageV1 } from "@stanley2058/lilac-event-bus";
import { Result } from "better-result";

import { persistBlobBackedAgentRunCheckpoint } from "../src/agent-run-checkpoint-persistence";
import {
  AgentRunJournalConflict,
  SqliteAgentRunJournal,
  type AgentRunJournalHandle,
} from "../src/agent-run-journal";
import { materializeStoredMessagesV1 } from "@stanley2058/lilac-transcript/stored-message-materialization";
import { CoreOwnedBlobIntegrityError } from "@stanley2058/lilac-transcript/transcript-store";

import {
  checkpointFixture,
  localImageRead,
  removeCheckpointDirectories,
  resultValue,
  storedBlobs,
} from "./helpers/agent-run-checkpoint";

afterEach(removeCheckpointDirectories);

describe("blob-backed agent run checkpoints", () => {
  it("persists the exact native output frontier beside canonical history", async () => {
    const { blobStore, transcriptStore, owner, journal, identityProjection, journalDbPath } =
      await checkpointFixture();
    const handle = resultValue(journal.openRun(owner));
    resultValue(
      await persistBlobBackedAgentRunCheckpoint({
        handle,
        journal,
        identityProjection,
        blobStore,
        transcriptStore,
        messages: [{ role: "user", content: "checkpoint" }],
        nativeOutput: { ordinal: 12, position: 7 },
        retainedRequestDeliveries: [],
      }),
    );
    journal.close();
    const reopened = new SqliteAgentRunJournal({ dbPath: journalDbPath });
    const recovered = resultValue(reopened.loadRecoveryHeads());
    expect(recovered.heads[0]?.checkpoint?.nativeOutput).toEqual({ ordinal: 12, position: 7 });
    reopened.close();
    transcriptStore.close();
    await blobStore.close({ deadlineAtMs: Date.now() + 1_000 });
  });

  it("keeps ingress resource identity after the agent clones checkpoint messages", async () => {
    const { blobStore, transcriptStore, owner, journal, identityProjection } =
      await checkpointFixture();
    const handle = resultValue(journal.openRun(owner));
    const uri = "resource://r1_00000000000000000000000000000001" as const;
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const providerMessages = [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `[attachment uri="${uri}" filename="image.png" mime="image/png"]`,
          },
          { type: "file", data: bytes, mediaType: "image/png", filename: "image.png" },
        ],
      },
    ] satisfies ModelMessage[];
    const storedMessages = [
      {
        role: "user",
        content: [{ type: "resource", uri, filename: "image.png", mediaType: "image/png" }],
      },
    ] satisfies StoredMessageV1[];
    resultValue(identityProjection.remember(providerMessages, storedMessages));
    const agentClone = providerMessages.map((message): ModelMessage => ({
      ...message,
      content: message.content.map((part) => ({ ...part })),
    }));

    const persisted = resultValue(
      await persistBlobBackedAgentRunCheckpoint({
        handle,
        journal,
        messages: agentClone,
        identityProjection,
        blobStore,
        transcriptStore,
        retainedRequestDeliveries: [],
      }),
    );

    expect(persisted.messages).toEqual(storedMessages);
    journal.close();
    transcriptStore.close();
    resultValue(await blobStore.close({ deadlineAtMs: Date.now() + 1_000 }));
  });

  it("keeps the stored form of the messages before the first change", async () => {
    const { blobStore, transcriptStore, owner, journal, identityProjection } =
      await checkpointFixture();
    const projected: unknown[] = [];
    const persist = async (
      handle: AgentRunJournalHandle,
      messages: readonly ModelMessage[],
      previousCheckpoint?: Parameters<
        typeof persistBlobBackedAgentRunCheckpoint
      >[0]["previousCheckpoint"],
    ) =>
      resultValue(
        await persistBlobBackedAgentRunCheckpoint({
          handle,
          journal,
          messages,
          ...(previousCheckpoint ? { previousCheckpoint } : {}),
          identityProjection: {
            ...identityProjection,
            project: (input) => {
              projected.push(input);
              return identityProjection.project(input);
            },
          },
          blobStore,
          transcriptStore,
          retainedRequestDeliveries: [],
        }),
      );
    const result = (toolCallId: string): ModelMessage => ({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId,
          toolName: "lookup",
          output: { type: "text", value: toolCallId },
        },
      ],
    });
    const call: ModelMessage = {
      role: "assistant",
      content: ["first", "second"].map((toolCallId) => ({
        type: "tool-call" as const,
        toolCallId,
        toolName: "lookup",
        input: {},
      })),
    };
    const question: ModelMessage = { role: "user", content: "question" };

    const before = [question, call, result("second")];
    const saved = await persist(resultValue(journal.openRun(owner)), before);
    const after = [question, call, result("first"), result("second")];
    const next = await persist(saved.handle, after, {
      providerMessages: before,
      storedMessages: saved.messages,
    });

    expect(projected).toEqual([before, after.slice(2)]);
    expect(next.messages.slice(0, 2)).toEqual(saved.messages.slice(0, 2));
    expect(next.messages).toHaveLength(4);
    journal.close();
    transcriptStore.close();
    resultValue(await blobStore.close({ deadlineAtMs: Date.now() + 1_000 }));
  });

  it("uploads local reads alongside remembered ingress images", async () => {
    const { blobStore, transcriptStore, owner, journal, identityProjection } =
      await checkpointFixture();
    const handle = resultValue(journal.openRun(owner));
    const uri = "resource://r1_00000000000000000000000000000001" as const;
    const ingressBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const providerMessages = [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `[attachment uri="${uri}" filename="image.png" mime="image/png"]`,
          },
          { type: "file", data: ingressBytes, mediaType: "image/png", filename: "image.png" },
        ],
      },
    ] satisfies ModelMessage[];
    const storedMessages = [
      {
        role: "user",
        content: [{ type: "resource", uri, filename: "image.png", mediaType: "image/png" }],
      },
    ] satisfies StoredMessageV1[];
    resultValue(identityProjection.remember(providerMessages, storedMessages));
    const agentClone = providerMessages.map((message): ModelMessage => ({
      ...message,
      content: message.content.map((part) => ({ ...part })),
    }));
    const cropRead = localImageRead({
      toolCallId: "read-crop",
      path: "/tmp/crop.png",
      filename: "crop.png",
      bytes: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1]),
    });

    const persisted = resultValue(
      await persistBlobBackedAgentRunCheckpoint({
        handle,
        journal,
        messages: [...agentClone, ...cropRead],
        identityProjection,
        blobStore,
        transcriptStore,
        retainedRequestDeliveries: [],
      }),
    );

    expect(persisted.messages[0]).toEqual(storedMessages[0]);
    expect(storedBlobs(persisted.messages)).toHaveLength(1);
    journal.close();
    transcriptStore.close();
    resultValue(await blobStore.close({ deadlineAtMs: Date.now() + 1_000 }));
  });

  it("stores URL read bytes as a blob and restores them without refetching", async () => {
    const { blobStore, transcriptStore, owner, journal, identityProjection } =
      await checkpointFixture();
    const handle = resultValue(journal.openRun(owner));
    const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const messages = localImageRead({
      toolCallId: "read-url-image",
      path: "https://cdn.example.test/image.png?signature=secret",
      filename: "image.png",
      bytes,
    });

    const persisted = resultValue(
      await persistBlobBackedAgentRunCheckpoint({
        handle,
        journal,
        messages: structuredClone(messages),
        identityProjection,
        blobStore,
        transcriptStore,
        retainedRequestDeliveries: [],
      }),
    );

    expect(storedBlobs(persisted.messages)).toHaveLength(1);
    expect(JSON.stringify(persisted.messages)).not.toContain(Buffer.from(bytes).toString("base64"));
    expect(
      resultValue(
        await materializeStoredMessagesV1({
          messages: persisted.messages,
          blobStore,
        }),
      ),
    ).toEqual(messages);

    journal.close();
    transcriptStore.close();
    resultValue(await blobStore.close({ deadlineAtMs: Date.now() + 1_000 }));
  });

  it("stores and restores the frames and audio of a video read, but no file of another tool with its call ID", async () => {
    const { blobStore, transcriptStore, owner, journal, identityProjection } =
      await checkpointFixture();
    const handle = resultValue(journal.openRun(owner));
    const media = [
      { mediaType: "image/jpeg", bytes: Uint8Array.from([0xff, 0xd8, 1]) },
      { mediaType: "image/jpeg", bytes: Uint8Array.from([0xff, 0xd8, 2]) },
      { mediaType: "audio/wav", bytes: Uint8Array.from([0x52, 0x49, 3]) },
    ];
    const toolCall = { toolCallId: "read-video", toolName: "read_video" };
    const messages: ModelMessage[] = [
      {
        role: "assistant",
        content: [{ type: "tool-call", ...toolCall, input: { path: "/tmp/clip.mp4" } }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            ...toolCall,
            output: {
              type: "content",
              value: [
                { type: "text", text: JSON.stringify({ frameCount: 2 }) },
                ...media.map(({ mediaType, bytes }) => ({
                  type: "file" as const,
                  mediaType,
                  data: { type: "data" as const, data: Buffer.from(bytes).toString("base64") },
                })),
              ],
            },
          },
        ],
      },
    ];

    const persisted = resultValue(
      await persistBlobBackedAgentRunCheckpoint({
        handle,
        journal,
        messages,
        identityProjection,
        blobStore,
        transcriptStore,
        retainedRequestDeliveries: [],
      }),
    );

    expect(storedBlobs(persisted.messages)).toHaveLength(3);
    const checkpoint = resultValue(journal.loadRecoveryHeads()).heads[0]?.checkpoint;
    const restored = resultValue(
      await materializeStoredMessagesV1({ messages: checkpoint!.messages, blobStore }),
    );
    expect(restored).toMatchObject(messages);

    const otherTool = localImageRead({
      toolCallId: "read-video",
      toolName: "download",
      path: "/tmp/download.png",
      filename: "download.png",
      bytes: Uint8Array.from([4]),
    });
    const refused = await persistBlobBackedAgentRunCheckpoint({
      handle: persisted.handle,
      journal,
      messages: [...messages, ...otherTool],
      identityProjection,
      blobStore,
      transcriptStore,
      retainedRequestDeliveries: [],
    });
    expect(refused.match({ ok: () => null, err: (error) => error.message })).toBe(
      "Agent run checkpoint cannot store an inline file from the tool download",
    );
    journal.close();
    transcriptStore.close();
    resultValue(await blobStore.close({ deadlineAtMs: Date.now() + 1_000 }));
  });

  it("uploads local reads and keeps every blob reachable from the cumulative checkpoint", async () => {
    const { transcriptDbPath, blobStore, transcriptStore, owner, journal, identityProjection } =
      await checkpointFixture();
    let handle = resultValue(journal.openRun(owner));
    const image1Bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1]);
    const image1 = localImageRead({
      toolCallId: "read-image-1",
      path: "/tmp/image1.png",
      filename: "image1.png",
      bytes: image1Bytes,
    });
    const first = resultValue(
      await persistBlobBackedAgentRunCheckpoint({
        handle,
        journal,
        messages: structuredClone(image1),
        identityProjection,
        blobStore,
        transcriptStore,
        retainedRequestDeliveries: [],
      }),
    );
    handle = first.handle;

    const image2Bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 2]);
    const image2 = localImageRead({
      toolCallId: "read-image-2",
      path: "/tmp/image2.png",
      filename: "image2.png",
      bytes: image2Bytes,
    });
    const second = resultValue(
      await persistBlobBackedAgentRunCheckpoint({
        handle,
        journal,
        messages: structuredClone([...image1, ...image2]),
        previousCheckpoint: {
          providerMessages: image1,
          storedMessages: first.messages,
        },
        identityProjection,
        blobStore,
        transcriptStore,
        retainedRequestDeliveries: [],
      }),
    );
    expect(second.cleanupError).toBeUndefined();
    expect(second.advanced).toBe(true);
    expect(second.messages.slice(0, image1.length)).toEqual([...first.messages]);

    const repeated = resultValue(
      await persistBlobBackedAgentRunCheckpoint({
        handle: second.handle,
        journal,
        messages: structuredClone([...image1, ...image2]),
        previousCheckpoint: {
          providerMessages: [...image1, ...image2],
          storedMessages: second.messages,
        },
        retainedPredecessorMessages: first.messages,
        identityProjection,
        blobStore,
        transcriptStore,
        retainedRequestDeliveries: [],
      }),
    );
    expect(repeated.advanced).toBe(false);

    const loaded = resultValue(journal.loadRecoveryHeads());
    expect(loaded.heads).toHaveLength(1);
    const checkpoint = loaded.heads[0]?.checkpoint;
    expect(checkpoint).toBeDefined();
    expect([...(loaded.heads[0]?.previousCheckpoint?.messages ?? [])]).toEqual([...first.messages]);
    expect(JSON.stringify(checkpoint)).not.toContain(Buffer.from(image1Bytes).toString("base64"));
    expect(JSON.stringify(checkpoint)).not.toContain(Buffer.from(image2Bytes).toString("base64"));
    const replayed = resultValue(
      await materializeStoredMessagesV1({
        messages: checkpoint!.messages,
        blobStore,
      }),
    );
    expect(replayed).toEqual([...image1, ...image2]);

    const latestBlobs = storedBlobs(checkpoint!.messages);
    const previousBlobs = new Set(
      storedBlobs(loaded.heads[0]?.previousCheckpoint?.messages ?? []).map((blob) => blob.objectId),
    );
    const latestOnlyBlob = latestBlobs.find((blob) => !previousBlobs.has(blob.objectId));
    expect(latestOnlyBlob).toBeDefined();
    resultValue(await blobStore.delete(latestOnlyBlob!));
    expect(
      (
        await materializeStoredMessagesV1({
          messages: checkpoint!.messages,
          blobStore,
        })
      ).match({ ok: () => "ok", err: () => "error" }),
    ).toBe("error");
    expect(
      resultValue(
        await materializeStoredMessagesV1({
          messages: loaded.heads[0]!.previousCheckpoint!.messages,
          blobStore,
        }),
      ),
    ).toEqual(image1);

    const inspection = new Database(transcriptDbPath);
    expect(
      inspection
        .query(
          `SELECT request_delivery_id, blob_owner_id
           FROM core_agent_run_checkpoint_blobs
           ORDER BY blob_owner_id`,
        )
        .all(),
    ).toHaveLength(2);
    inspection.close();

    journal.close();
    transcriptStore.close();
    resultValue(await blobStore.close({ deadlineAtMs: Date.now() + 1_000 }));
  });

  it("keeps the previous checkpoint across projection, pin, write, and cleanup failures", async () => {
    const { transcriptDbPath, blobStore, transcriptStore, owner, journal, identityProjection } =
      await checkpointFixture();
    let handle = resultValue(journal.openRun(owner));
    const image1 = localImageRead({
      toolCallId: "read-image-1",
      path: "/tmp/image1.png",
      filename: "image1.png",
      bytes: Uint8Array.from([1]),
    });
    const first = resultValue(
      await persistBlobBackedAgentRunCheckpoint({
        handle,
        journal,
        messages: image1,
        identityProjection,
        blobStore,
        transcriptStore,
        retainedRequestDeliveries: [],
      }),
    );
    handle = first.handle;

    const nonReadBinary = localImageRead({
      toolCallId: "download-image",
      toolName: "download",
      path: "/tmp/download.png",
      filename: "download.png",
      bytes: Uint8Array.from([2]),
    });
    const rejectedProjection = await persistBlobBackedAgentRunCheckpoint({
      handle,
      journal,
      messages: [...image1, ...nonReadBinary],
      previousCheckpoint: { providerMessages: image1, storedMessages: first.messages },
      identityProjection,
      blobStore,
      transcriptStore,
      retainedRequestDeliveries: [],
    });
    expect(rejectedProjection.match({ ok: () => null, err: (error) => error })).toMatchObject({
      _tag: "AgentRunCheckpointPreparationFailed",
      message: "Agent run checkpoint cannot store an inline file from the tool download",
    });
    expect(resultValue(journal.loadRecoveryHeads()).heads[0]?.checkpoint?.messages).toEqual([
      ...first.messages,
    ]);

    const image2 = localImageRead({
      toolCallId: "read-image-2",
      path: "/tmp/image2.png",
      filename: "image2.png",
      bytes: Uint8Array.from([3]),
    });
    const originalRetain = transcriptStore.retainAgentRunCheckpointBlobs;
    transcriptStore.retainAgentRunCheckpointBlobs = () =>
      Result.err(new CoreOwnedBlobIntegrityError("checkpoint pin failed"));
    const rejectedPin = await persistBlobBackedAgentRunCheckpoint({
      handle,
      journal,
      messages: [...image1, ...image2],
      previousCheckpoint: { providerMessages: image1, storedMessages: first.messages },
      identityProjection,
      blobStore,
      transcriptStore,
      retainedRequestDeliveries: [],
    });
    transcriptStore.retainAgentRunCheckpointBlobs = originalRetain;
    expect(rejectedPin.match({ ok: () => null, err: (error) => error._tag })).toBe(
      "AgentRunCheckpointPreparationFailed",
    );
    expect(resultValue(journal.loadRecoveryHeads()).heads[0]?.handle).toEqual(handle);

    const rejectedWrite = await persistBlobBackedAgentRunCheckpoint({
      handle,
      journal: {
        writeCheckpoint: () =>
          Result.err(
            new AgentRunJournalConflict({
              runId: owner.requestDeliveryId,
              message: "controlled checkpoint conflict",
            }),
          ),
      },
      messages: [...image1, ...image2],
      previousCheckpoint: { providerMessages: image1, storedMessages: first.messages },
      identityProjection,
      blobStore,
      transcriptStore,
      retainedRequestDeliveries: [],
    });
    expect(rejectedWrite.match({ ok: () => null, err: (error) => error._tag })).toBe(
      "AgentRunJournalConflict",
    );
    expect(resultValue(journal.loadRecoveryHeads()).heads[0]?.handle).toEqual(handle);
    const inspection = new Database(transcriptDbPath, { readonly: true });
    expect(
      inspection
        .query(
          `SELECT blob_owner_id
           FROM core_agent_run_checkpoint_blobs
           WHERE request_delivery_id = ?
           ORDER BY blob_owner_id`,
        )
        .all(owner.requestDeliveryId),
    ).toEqual(storedBlobs(first.messages).map((blob) => ({ blob_owner_id: blob.objectId })));
    inspection.close();

    const originalReplace = transcriptStore.replaceAgentRunCheckpointBlobs;
    transcriptStore.replaceAgentRunCheckpointBlobs = () =>
      Result.err(new CoreOwnedBlobIntegrityError("checkpoint cleanup failed"));
    const rejectedWriteAndRollback = await persistBlobBackedAgentRunCheckpoint({
      handle,
      journal: {
        writeCheckpoint: () =>
          Result.err(
            new AgentRunJournalConflict({
              runId: owner.requestDeliveryId,
              message: "controlled checkpoint conflict",
            }),
          ),
      },
      messages: [...image1, ...image2],
      previousCheckpoint: { providerMessages: image1, storedMessages: first.messages },
      identityProjection,
      blobStore,
      transcriptStore,
      retainedRequestDeliveries: [],
    });
    expect(rejectedWriteAndRollback.match({ ok: () => null, err: (error) => error._tag })).toBe(
      "AgentRunCheckpointOwnershipRollbackFailed",
    );
    const cleanupDeferred = resultValue(
      await persistBlobBackedAgentRunCheckpoint({
        handle,
        journal,
        messages: [...image1, ...image2],
        previousCheckpoint: { providerMessages: image1, storedMessages: first.messages },
        identityProjection,
        blobStore,
        transcriptStore,
        retainedRequestDeliveries: [],
      }),
    );
    transcriptStore.replaceAgentRunCheckpointBlobs = originalReplace;
    expect(cleanupDeferred.cleanupError?.name).toBe("CoreOwnedBlobIntegrityError");
    const latest = resultValue(journal.loadRecoveryHeads()).heads[0]?.checkpoint;
    expect(latest).toBeDefined();
    expect(
      resultValue(await materializeStoredMessagesV1({ messages: latest!.messages, blobStore })),
    ).toEqual([...image1, ...image2]);

    journal.close();
    transcriptStore.close();
    resultValue(await blobStore.close({ deadlineAtMs: Date.now() + 1_000 }));
  });
});
