import { Buffer } from "node:buffer";

import { afterEach, describe, expect, it, spyOn } from "bun:test";

import { Result } from "better-result";
import {
  BlobInvalidReference,
  type BlobDeleteError,
  type BlobHandleV1,
  type BlobRefV1,
  type BlobStore,
} from "@stanley2058/lilac-blob-storage";

import {
  appendDiscordAttachmentsToUserContent,
  createDiscordAttachmentState,
} from "@stanley2058/lilac-discord-store/discord-attachment-content";
import { prepareStoredMessagesForBus } from "@stanley2058/lilac-request-delivery/prepare-bus-messages";

const originalFetch = globalThis.fetch;
const PNG_BYTES = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  ),
);

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function objectId(index: number): string {
  return `b1_${index.toString(16).padStart(32, "0")}`;
}

function blobRef(index: number, byteLength = 5): BlobRefV1 {
  return {
    version: 1,
    objectId: objectId(index),
    sha256: index.toString(16).padStart(64, "0"),
    byteLength,
  };
}

function createBlobStore(input: {
  opened?: ReadonlyMap<string, { bytes: Uint8Array; completionOk: boolean }>;
  deleteFailure?: BlobDeleteError;
}) {
  const uploads: BlobHandleV1[] = [];
  const deleted: Array<BlobHandleV1 | BlobRefV1> = [];
  let nextId = 10;

  const store: BlobStore = {
    async startStagedUpload() {
      throw new Error("Staged uploads are not supported by this test store");
    },
    async adopt() {
      throw new Error("Blob adoption is not supported by this test store");
    },
    async startUpload() {
      const handle: BlobHandleV1 = { version: 1, objectId: objectId(nextId++) };
      uploads.push(handle);
      return Result.ok({ handle, completion: new Promise<never>(() => undefined) });
    },
    async resolve(handle) {
      return Result.ok(blobRef(99, handle.objectId.length));
    },
    async open(ref) {
      const opened = input.opened?.get(ref.objectId);
      if (!opened) return Result.err(new Error("absent") as never);
      return Result.ok({
        ref,
        stream: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(opened.bytes);
            controller.close();
          },
        }),
        completion: Promise.resolve(
          opened.completionOk
            ? Result.ok({
                sha256: ref.sha256,
                byteLength: opened.bytes.byteLength,
              })
            : Result.err(new Error("integrity") as never),
        ),
      });
    },
    async delete(target) {
      deleted.push(target);
      if (input.deleteFailure) return Result.err(input.deleteFailure);
      return Result.ok("deleted" as const);
    },
    async maintain() {
      return Result.ok({ inspected: 0, deleted: 0, remaining: false });
    },
    async close() {
      return Result.ok({ completedUploads: 0, interruptedUploads: 0 });
    },
  };
  return { store, uploads, deleted };
}

function respondWith(bytes: Uint8Array<ArrayBuffer>, contentType: string) {
  return (async () =>
    new Response(bytes, {
      headers: { "content-type": contentType },
    })) as unknown as typeof fetch;
}

describe("Discord request attachment blob composition", () => {
  it("stops a download from a host that never answers", async () => {
    const limit = new AbortController();
    const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
    const requested = Promise.withResolvers<void>();
    globalThis.fetch = Object.assign(
      (_url: unknown, init?: RequestInit) => {
        requested.resolve();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("timed out")));
        });
      },
      { preconnect: originalFetch.preconnect },
    );
    const parts: Parameters<typeof appendDiscordAttachmentsToUserContent>[0] = [];
    const appended = appendDiscordAttachmentsToUserContent(
      parts,
      [
        {
          url: "https://cdn.discordapp.com/attachments/1/2/notes.txt",
          filename: "notes.txt",
          mimeType: "text/plain",
        },
      ],
      createDiscordAttachmentState(),
    );
    await requested.promise;
    limit.abort();

    await appended.finally(() => timeout.mockRestore());

    expect(JSON.stringify(parts)).toContain("notes.txt");
  });

  it("keeps an attachment with no declared or inferable type after sniffing it", async () => {
    globalThis.fetch = respondWith(new TextEncoder().encode("FROM oven/bun"), "text/plain");
    const parts: Parameters<typeof appendDiscordAttachmentsToUserContent>[0] = [];

    await appendDiscordAttachmentsToUserContent(
      parts,
      [{ url: "https://cdn.discordapp.com/attachments/1/2/Dockerfile", filename: "Dockerfile" }],
      createDiscordAttachmentState({ inlineFileData: true }),
    );

    expect(parts).toEqual([
      { type: "text", text: expect.stringMatching(/filename="Dockerfile".*\nFROM oven\/bun$/u) },
    ]);
  });

  it("extracts text by the declared type, or by the filename when none is declared", async () => {
    globalThis.fetch = respondWith(new TextEncoder().encode("hello"), "application/octet-stream");
    const parts: Parameters<typeof appendDiscordAttachmentsToUserContent>[0] = [];

    await appendDiscordAttachmentsToUserContent(
      parts,
      [
        {
          url: "https://cdn.discordapp.com/attachments/1/2/notes",
          filename: "notes",
          mimeType: "text/plain; charset=utf-8",
        },
        { url: "https://cdn.discordapp.com/attachments/1/3/data.json", filename: "data.json" },
      ],
      createDiscordAttachmentState(),
    );

    expect(parts).toEqual([
      { type: "text", text: expect.stringMatching(/"notes" mime="text\/plain".*\nhello$/u) },
      {
        type: "text",
        text: expect.stringMatching(/"data\.json" mime="application\/json".*\nhello$/u),
      },
    ]);
  });

  it("links binary attachments, and a declared binary type wins over the filename", async () => {
    const archive = Uint8Array.from(
      { length: 22 },
      (_, index) => [0x50, 0x4b, 0x05, 0x06][index] ?? 0,
    );
    globalThis.fetch = respondWith(archive, "application/octet-stream");
    const parts: Parameters<typeof appendDiscordAttachmentsToUserContent>[0] = [];

    await appendDiscordAttachmentsToUserContent(
      parts,
      [
        {
          url: "https://cdn.discordapp.com/attachments/1/2/notes.txt",
          filename: "notes.txt",
          mimeType: "application/octet-stream",
        },
        { url: "https://cdn.discordapp.com/attachments/1/3/blob", filename: "blob" },
      ],
      createDiscordAttachmentState(),
    );

    expect(parts).toEqual([
      {
        type: "text",
        text: expect.stringMatching(
          /"notes\.txt" mime="application\/octet-stream".*\n\(binary attachment;/u,
        ),
      },
      {
        type: "text",
        text: expect.stringMatching(/"blob" mime="application\/zip".*\n\(binary attachment;/u),
      },
    ]);
  });

  describe("media that cannot be inlined", () => {
    const image = {
      url: "https://cdn.discordapp.com/attachments/1/2/image.png",
      filename: "image.png",
      mimeType: "image/png",
    };

    async function inlineAttachments(
      attachments: Parameters<typeof appendDiscordAttachmentsToUserContent>[1],
    ) {
      const parts: Parameters<typeof appendDiscordAttachmentsToUserContent>[0] = [];
      const state = createDiscordAttachmentState({ inlineFileData: true });
      await appendDiscordAttachmentsToUserContent(parts, attachments, state);
      return parts;
    }

    it("notes a declared or inferred image whose download fails", async () => {
      globalThis.fetch = (async () =>
        new Response("gone", { status: 404 })) as unknown as typeof fetch;

      const parts = await inlineAttachments([image, { ...image, mimeType: undefined }]);

      const note = {
        type: "text" as const,
        text: expect.stringMatching(/image\.png.*\n\(attachment could not be inlined/u),
      };
      expect(parts).toEqual([note, note]);
    });

    it("notes an oversized image without downloading it", async () => {
      let fetches = 0;
      globalThis.fetch = (async () => {
        fetches += 1;
        return new Response(PNG_BYTES);
      }) as unknown as typeof fetch;

      const parts = await inlineAttachments([{ ...image, size: 26 * 1024 * 1024 }]);

      expect(parts).toEqual([
        { type: "text", text: expect.stringContaining("(attachment too large to inline") },
      ]);
      expect(fetches).toBe(0);
    });

    it("notes the image that passes the total size limit and keeps the earlier ones", async () => {
      const bytes = new Uint8Array(20 * 1024 * 1024);
      globalThis.fetch = (async () => new Response(bytes)) as unknown as typeof fetch;

      const parts = await inlineAttachments(
        ["a", "b", "c"].map((name) => ({ ...image, url: `${image.url}?${name}` })),
      );

      expect(parts.map((part) => part.type)).toEqual(["file", "file", "text"]);
    });
  });

  it("passes structured resources from stored projections to the request bus unchanged", async () => {
    const resource = {
      type: "resource" as const,
      uri: `resource://r1_${"ab".repeat(16)}`,
      filename: "diagram.png",
      mediaType: "image/png",
      size: 321,
    };
    const prepared = await prepareStoredMessagesForBus({
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "inspect" }, resource],
        },
        {
          role: "assistant",
          content: [resource],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "call-1",
              toolName: "inspect",
              output: { type: "content", value: [resource] },
            },
          ],
        },
      ],
    });

    const value = prepared.match({
      ok: (result) => result,
      err: (error) => {
        throw error;
      },
    });
    expect(value.messages).toEqual([
      {
        role: "user",
        content: [{ type: "text", text: "inspect" }, resource],
      },
      { role: "assistant", content: [resource] },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "inspect",
            output: { type: "content", value: [resource] },
          },
        ],
      },
    ]);
    expect(value.inputHandles).toEqual([]);
  });

  it("materializes a stored reference into a request handle without awaiting upload completion", async () => {
    const storedRef = blobRef(1);
    const blobs = createBlobStore({
      opened: new Map([
        [storedRef.objectId, { bytes: new Uint8Array([1, 2, 3, 4, 5]), completionOk: true }],
      ]),
    });

    const prepared = await prepareStoredMessagesForBus({
      blobStore: blobs.store,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "blob",
              blob: storedRef,
              mediaType: "image/png",
              filename: "image.png",
            },
          ],
        },
      ],
    });

    const value = prepared.match({
      ok: (result) => result,
      err: (error) => {
        throw error;
      },
    });
    expect(value.messages).toEqual([
      {
        role: "user",
        content: [
          {
            type: "blob",
            blob: blobs.uploads[0]!,
            mediaType: "image/png",
            filename: "image.png",
          },
        ],
      },
    ]);
    expect(value.inputHandles).toEqual([blobs.uploads[0]!]);
  });

  it("fences request handles when preparing a later stored reference fails", async () => {
    const readableRef = blobRef(1);
    const absentRef = blobRef(2);
    const blobs = createBlobStore({
      opened: new Map([
        [readableRef.objectId, { bytes: new Uint8Array([1, 2, 3, 4, 5]), completionOk: true }],
      ]),
    });

    const prepared = await prepareStoredMessagesForBus({
      blobStore: blobs.store,
      messages: [
        {
          role: "user",
          content: [
            { type: "blob", blob: readableRef, mediaType: "image/png" },
            { type: "blob", blob: absentRef, mediaType: "application/pdf" },
          ],
        },
      ],
    });

    expect(prepared.status).toBe("error");
    expect(blobs.deleted).toEqual([blobs.uploads[0]!]);
  });

  it("reports both stored-reference preparation and request-handle cleanup failures", async () => {
    const readableRef = blobRef(1);
    const absentRef = blobRef(2);
    const cleanupFailure = new BlobInvalidReference({
      issues: ["forced cleanup failure"],
      message: "forced cleanup failure",
    });
    const blobs = createBlobStore({
      opened: new Map([
        [readableRef.objectId, { bytes: new Uint8Array([1, 2, 3, 4, 5]), completionOk: true }],
      ]),
      deleteFailure: cleanupFailure,
    });

    const prepared = await prepareStoredMessagesForBus({
      blobStore: blobs.store,
      messages: [
        {
          role: "user",
          content: [
            { type: "blob", blob: readableRef, mediaType: "image/png" },
            { type: "blob", blob: absentRef, mediaType: "application/pdf" },
          ],
        },
      ],
    });

    expect(prepared.status).toBe("error");
    if (prepared.status === "error") {
      expect(prepared.error._tag).toBe("DiscordStoredBlobPreparationAndCleanupFailed");
      if (prepared.error._tag === "DiscordStoredBlobPreparationAndCleanupFailed") {
        expect(prepared.error.primary._tag).toBe("DiscordStoredBlobPreparationFailed");
        expect(prepared.error.cleanup.failures).toEqual([cleanupFailure]);
      }
    }
    expect(blobs.deleted).toEqual([blobs.uploads[0]!]);
  });
});
