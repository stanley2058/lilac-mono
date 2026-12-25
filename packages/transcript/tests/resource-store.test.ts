import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { StoredMessageV1 } from "@stanley2058/lilac-event-bus";

import type { ResourceCacheV1, ResourceId } from "../src/resource/contracts";
import {
  CORE_SURFACE_PROJECTION_FORMAT_VERSION,
  SqliteTranscriptStore,
} from "../src/transcript-store";

function resourceId(hexPair: string): ResourceId {
  return `r1_${hexPair.repeat(16)}`;
}

function resourceMessage(id: ResourceId, filename = "notes.txt"): StoredMessageV1 {
  return {
    role: "user",
    content: [
      { type: "text", text: "inspect" },
      {
        type: "resource",
        uri: `resource://${id}`,
        filename,
        mediaType: "text/plain",
        size: 7,
      },
    ],
  };
}

function register(store: SqliteTranscriptStore, id: ResourceId, messageId = "message") {
  return store
    .registerOrGet({
      candidateResourceId: id,
      origin: {
        version: 1,
        kind: "discord-attachment",
        channelId: "channel",
        messageId,
        ordinal: 0,
        attachmentId: `attachment-${messageId}`,
      },
      filename: "notes.txt",
      declaredMediaType: "text/plain",
      reportedByteLength: 7,
      createdAt: 1,
    })
    .unwrap();
}

const cache: ResourceCacheV1 = {
  blob: {
    version: 1,
    objectId: `b1_${"34".repeat(16)}`,
    sha256: "56".repeat(32),
    byteLength: 7,
  },
  cachedAt: 2,
};

describe("Core resource SQLite store", () => {
  it("registers a stable canonical origin and resolves only retained records", () => {
    const store = new SqliteTranscriptStore(":memory:");
    const id = resourceId("12");
    expect(register(store, id)).toEqual({
      kind: "created",
      record: expect.objectContaining({ resourceId: id, filename: "notes.txt" }),
    });
    expect(store.getRetained(id)).toMatchObject({ status: "ok", value: null });

    const reused = store
      .registerOrGet({
        candidateResourceId: resourceId("13"),
        origin: {
          version: 1,
          kind: "discord-attachment",
          channelId: "channel",
          messageId: "message",
          ordinal: 0,
          attachmentId: "attachment-message",
        },
        filename: "edited-name.txt",
        declaredMediaType: "text/plain",
        reportedByteLength: 9,
        createdAt: 9,
      })
      .unwrap();
    expect(reused.kind).toBe("existing");
    if (reused.kind !== "collision") expect(reused.record.resourceId).toBe(id);
    expect(
      store
        .registerOrGet({
          candidateResourceId: id,
          origin: {
            version: 1,
            kind: "discord-attachment",
            channelId: "channel",
            messageId: "different-message",
            ordinal: 0,
          },
          createdAt: 10,
        })
        .unwrap(),
    ).toEqual({ kind: "collision" });

    store
      .saveRequestTranscript({
        requestId: "request",
        sessionId: "session",
        requestClient: "discord",
        messages: [resourceMessage(id)],
      })
      .unwrap();
    expect(store.getRetained(id).unwrap()?.resourceId).toBe(id);
    store.close();
  });

  it("atomically replaces transcript references and rejects an unknown resource", () => {
    const store = new SqliteTranscriptStore(":memory:");
    const id = resourceId("21");
    register(store, id);
    store
      .saveRequestTranscript({
        requestId: "request",
        sessionId: "session",
        requestClient: "discord",
        messages: [resourceMessage(id)],
      })
      .unwrap();

    const missingId = resourceId("22");
    expect(
      store.saveRequestTranscript({
        requestId: "request",
        sessionId: "session",
        requestClient: "discord",
        messages: [resourceMessage(missingId)],
      }).status,
    ).toBe("error");
    expect(store.getRequestTranscript({ requestId: "request" }).unwrap()?.messages).toEqual([
      resourceMessage(id),
    ]);
    expect(store.getRetained(id).unwrap()?.resourceId).toBe(id);

    store
      .saveRequestTranscript({
        requestId: "request",
        sessionId: "session",
        requestClient: "discord",
        messages: [{ role: "user", content: "replacement" }],
      })
      .unwrap();
    expect(store.getRetained(id).unwrap()).toBeNull();
    expect(
      store
        .listUnretained({ limit: 10 })
        .unwrap()
        .map((record) => record.resourceId),
    ).toEqual([id]);
    store.close();
  });

  it("supports cache CAS, detected media CAS, and final-reference cleanup", () => {
    const store = new SqliteTranscriptStore(":memory:");
    const id = resourceId("31");
    register(store, id);
    store
      .saveRequestTranscript({
        requestId: "request",
        sessionId: "session",
        requestClient: "discord",
        messages: [resourceMessage(id)],
      })
      .unwrap();

    expect(
      store
        .compareAndSwapCache({
          resourceId: id,
          next: cache,
          detectedMediaType: "text/plain",
        })
        .unwrap(),
    ).toMatchObject({ kind: "attached", record: { cache, detectedMediaType: "text/plain" } });
    expect(store.clearCache({ resourceId: id, expected: { ...cache, cachedAt: 3 } }).unwrap()).toBe(
      false,
    );
    expect(store.clearCache({ resourceId: id, expected: cache }).unwrap()).toBe(true);
    expect(
      store
        .compareAndSwapCache({
          resourceId: id,
          next: cache,
          detectedMediaType: "text/plain",
        })
        .unwrap().kind,
    ).toBe("attached");
    expect(
      store
        .compareAndSwapCache({
          resourceId: id,
          next: { ...cache, cachedAt: 3 },
        })
        .unwrap().kind,
    ).toBe("lost");
    expect(
      store
        .recordDetectedMediaType({
          resourceId: id,
          expected: "application/pdf",
          next: "image/png",
        })
        .unwrap(),
    ).toBe(false);

    store
      .saveRequestTranscript({
        requestId: "request",
        sessionId: "session",
        requestClient: "discord",
        messages: [{ role: "user", content: "released" }],
      })
      .unwrap();
    expect(store.listUnretained({ limit: 1 }).unwrap()[0]?.cache).toEqual(cache);

    store
      .saveRequestTranscript({
        requestId: "request",
        sessionId: "session",
        requestClient: "discord",
        messages: [resourceMessage(id)],
      })
      .unwrap();
    const retained = store.finalizeUnretained({ resourceId: id, expectedCache: cache }).unwrap();
    expect(retained).toMatchObject({ kind: "retained", record: { resourceId: id } });
    if (retained.kind === "retained") expect(retained.record.cache).toBeUndefined();

    store
      .saveRequestTranscript({
        requestId: "request",
        sessionId: "session",
        requestClient: "discord",
        messages: [{ role: "user", content: "released again" }],
      })
      .unwrap();
    expect(store.finalizeUnretained({ resourceId: id }).unwrap()).toEqual({ kind: "deleted" });
    expect(store.finalizeUnretained({ resourceId: id }).unwrap()).toEqual({ kind: "absent" });
    store.close();
  });

  it("retains a resource through a projection until that projection is deleted", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "lilac-projection-resource-"));
    const dbPath = path.join(directory, "transcripts.db");
    const store = new SqliteTranscriptStore(dbPath);
    const id = resourceId("41");
    register(store, id, "projection-message");
    store
      .admitCoreSurfaceProjection({
        requestClient: "discord",
        surfaceId: "discord:channel",
        sessionId: "channel",
        messageId: "projection-message",
        projectionFormatVersion: CORE_SURFACE_PROJECTION_FORMAT_VERSION,
        canonicalMessages: [resourceMessage(id)],
        sourceFacts: {},
        ownedBlobs: [],
      })
      .unwrap();
    expect(store.getRetained(id).unwrap()?.resourceId).toBe(id);
    store.close();

    const restarted = new SqliteTranscriptStore(dbPath);
    expect(restarted.getRetained(id).unwrap()?.resourceId).toBe(id);
    const reused = restarted
      .registerOrGet({
        candidateResourceId: resourceId("42"),
        origin: {
          version: 1,
          kind: "discord-attachment",
          channelId: "channel",
          messageId: "projection-message",
          ordinal: 0,
          attachmentId: "attachment-projection-message",
        },
        filename: "renamed.txt",
        declaredMediaType: "text/plain",
        reportedByteLength: 8,
        createdAt: 3,
      })
      .unwrap();
    expect(reused).toMatchObject({ kind: "existing", record: { resourceId: id } });
    restarted.close();

    const raw = new Database(dbPath);
    raw.run("PRAGMA foreign_keys = ON");
    raw.run("DELETE FROM core_surface_projections WHERE message_id = ?", ["projection-message"]);
    expect(raw.query("PRAGMA foreign_key_check").all()).toEqual([]);
    raw.close();

    const reopened = new SqliteTranscriptStore(dbPath);
    expect(reopened.getRetained(id).unwrap()).toBeNull();
    reopened.close();
    await fs.rm(directory, { recursive: true, force: true });
  });

  it("reports corrupt resource rows before returning failure", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "lilac-corrupt-resource-"));
    const dbPath = path.join(directory, "transcripts.db");
    const diagnostics: Array<{ readonly recordId: string; readonly field: string }> = [];
    const store = new SqliteTranscriptStore(dbPath, undefined, (diagnostic) => {
      diagnostics.push({ recordId: diagnostic.recordId, field: diagnostic.field });
    });
    const id = resourceId("51");
    register(store, id, "corrupt-resource");
    store
      .saveRequestTranscript({
        requestId: "corrupt-resource-owner",
        sessionId: "session",
        requestClient: "discord",
        messages: [resourceMessage(id)],
      })
      .unwrap();
    const raw = new Database(dbPath);
    raw.run("UPDATE core_resources SET origin_json = '{' WHERE resource_id = ?", [id]);

    const failed = store.getRetained(id);
    expect(failed.status).toBe("error");
    if (failed.status === "error") {
      expect(failed.error).toMatchObject({
        _tag: "ResourceStoreFailure",
        operation: "get-retained-resource",
      });
    }
    expect(diagnostics).toEqual([{ recordId: id, field: "origin_json" }]);

    raw.close();
    store.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
});

it("persists image previews across reopen and rejects stale or unretained sources", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "resource-preview-"));
  const dbPath = path.join(dir, "transcript.sqlite");
  let store = new SqliteTranscriptStore(dbPath);
  const id = resourceId("91");
  const preview = {
    policyVersion: 1 as const,
    sourceSha256: cache.blob.sha256,
    blob: { ...cache.blob, objectId: `b1_${"92".repeat(16)}`, expiresAt: Date.now() + 60_000 },
    mediaType: "image/png" as const,
    originalWidth: 2000,
    originalHeight: 1000,
    width: 1000,
    height: 500,
  };
  try {
    register(store, id);
    store
      .saveRequestTranscript({
        requestId: "preview-request",
        sessionId: "session",
        requestClient: "discord",
        messages: [resourceMessage(id)],
      })
      .unwrap();
    store.compareAndSwapCache({ resourceId: id, next: cache }).unwrap();
    expect(store.setImagePreview({ resourceId: id, source: cache, preview }).unwrap()).toBe(true);
    store.close();
    store = new SqliteTranscriptStore(dbPath);
    expect(store.getRetained(id).unwrap()?.imagePreview).toEqual(preview);
    expect(store.getRetained(id).unwrap()?.cache).toEqual(cache);
    expect(
      store
        .setImagePreview({ resourceId: id, source: { ...cache, cachedAt: 99 }, preview })
        .unwrap(),
    ).toBe(false);
    store
      .saveRequestTranscript({
        requestId: "preview-request",
        sessionId: "session",
        requestClient: "discord",
        messages: [{ role: "user", content: "removed" }],
      })
      .unwrap();
    expect(store.setImagePreview({ resourceId: id, source: cache, preview }).unwrap()).toBe(false);
  } finally {
    store.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
