import { heic, wideHeic } from "../../transcript/tests/resource/heic-fixture";
import { buildThreadSummaryModelMessages } from "@stanley2058/lilac-conversation-memory/thread-service";
import { hydrateNativeConversationAttachments } from "../src/conversation-attachments";
import { NativeSurfaceStore } from "@stanley2058/lilac-native-store/store-surface";
import { nativeUserDisplay } from "@stanley2058/lilac-native-store/identity";
import { authFailure } from "../src/auth";
import { nativeFailure } from "@stanley2058/lilac-native-store/errors";
import { afterEach, describe, expect, test, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import {
  BlobAdapterFailure,
  BlobReadSourceFailure,
  BlobResolveTimeout,
  type BlobRefV1,
  createMemoryBlobStore,
} from "@stanley2058/lilac-blob-storage";
import {
  ResourceCacheUnavailable,
  ResourceNotFound,
} from "@stanley2058/lilac-transcript/resource/errors";
import { Result } from "better-result";
import { event, text } from "./helpers/native-output";
import { createOutputFileSnapshots } from "../src/resources-live";
import { projectNativeOutput } from "../src/output-projection";
import { NativeStore } from "@stanley2058/lilac-native-store/store";
import { NativeResourceService, NativeUploadSettlementFailed } from "../src/resources";
import {
  CoreResourceService,
  consumeVerifiedResourceRead,
} from "@stanley2058/lilac-transcript/resource/service";
import { NativeDisplayImages } from "../src/display-image";
import { Semaphore } from "@stanley2058/lilac-workflow/workflow-semaphore";
import { ResourceOriginAdapterRegistry } from "@stanley2058/lilac-transcript/resource/origin";
import { TemporaryTranscriptStore } from "../../transcript/tests/helpers/migrated-transcript-db";

const opened: TemporaryTranscriptStore[] = [];
afterEach(() => {
  for (const store of opened.splice(0)) store.close();
});

async function fixture() {
  const db = new Database(":memory:");
  let clock = Date.now();
  const native = new NativeStore(db, () => clock);
  native.initialize().unwrap();
  for (const [id, role] of [
    ["owner", "owner"],
    ["alice", "participant"],
    ["bob", "participant"],
  ] as const)
    native.upsertUser({ id, role, providerId: id, displayName: id, toolMode: "full" }).unwrap();
  const thread = native.createThread("alice", { commandId: "thread" }).unwrap();
  native.shareThread("owner", { threadId: thread.id, userId: "bob", grant: "read" }).unwrap();
  const resources = new TemporaryTranscriptStore();
  opened.push(resources);
  const blobs = (await createMemoryBlobStore()).unwrap();
  const access = new CoreResourceService({
    store: resources,
    blobStore: blobs,
    originAdapters: new ResourceOriginAdapterRegistry([]),
  });
  const service = new NativeResourceService({
    reportFatalError: failTest,
    native,
    resources,
    access,
    blobs,
    now: () => clock++,
  });
  const bytes = new TextEncoder().encode("hello world");
  const reserve = () =>
    service
      .reserve("alice", {
        threadId: thread.id,
        filename: "notes.txt",
        mediaType: "text/plain",
        size: bytes.byteLength,
      })
      .unwrap();
  const source = () =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
  const publish = (id: string) =>
    native
      .acceptInput("alice", {
        threadId: thread.id,
        commandId: crypto.randomUUID(),
        historyGeneration: 0,
        mode: "prompt",
        text: "inspect",
        attachmentIds: [id],
        skillIds: [],
      })
      .unwrap();
  return {
    db,
    native,
    thread,
    resources,
    blobs,
    access,
    service,
    reserve,
    source,
    bytes,
    publish,
    advanceClock: (milliseconds: number) => {
      clock += milliseconds;
    },
  };
}

async function snapshotFixture() {
  const f = await fixture();
  const reads: string[] = [];
  const snapshot = createOutputFileSnapshots({
    files: {
      readRunFile: async (_actor, _thread, path) => {
        reads.push(path);
        return Result.ok({
          path: path === "./file.txt" ? "/workspace/file.txt" : path,
          bytes: Buffer.from(f.bytes),
        });
      },
    },
    resources: f.service,
    threadId: f.thread.id,
    starterId: () => "alice",
    sessionId: "session",
    getSafetyMode: () => "trusted",
  });
  return { reads, snapshot };
}

describe("native resources", () => {
  test("a split code example stays literal and equivalent destinations share a snapshot", async () => {
    const { reads, snapshot } = await snapshotFixture();
    for (const [index, marker] of ["> ~~~", "    ~~~", "- ~~~", "\t~~~", "~~~extra"].entries()) {
      const position = index + 1;
      await snapshot(
        event(text(position, "~~~md\n" + "x".repeat(8200) + "\n\n" + marker + "\n\n")),
      );
      const example = "![Example](./example.png)\n~~~\n";
      const result = await snapshot(
        event(text(position, example + "[A](./file.txt) [B](/workspace/file.txt)"), "attempt", 2),
      );
      if (result.payload.type !== "text") throw new Error("Expected text");
      expect(reads).not.toContain("./example.png");
      expect(result.payload.linkedUploadIds).toHaveLength(1);
      const href = "/api/resources/" + result.payload.linkedUploadIds![0];
      expect(result.payload.text).toBe(example + "[A](" + href + ") [B](" + href + ")");
    }
    await snapshot(event(text(6, "    ~~~\n\n")));
    await snapshot(event(text(6, "[Real](./real.txt)"), "attempt", 2));
    expect(reads).toContain("./real.txt");
  });

  test.each([
    [
      "a table with backticks in separate cells",
      "| Name | Report |\n| --- | --- |\n| ` | [B](./file.txt) |\n| ` | x |",
    ],
    ["math", "$$\n![Example](./ignored.png)\n$$\n\n[B](./file.txt)"],
    ["a bracket-heavy example", "~~~\n" + "]".repeat(2001) + "\n~~~\n\n[B](./file.txt)"],
    ["a long example", "```ts\n" + "line\n".repeat(5001) + "```\n\n[B](./file.txt)"],
  ])("captures only rendered links in %s", async (_name, source) => {
    const { reads, snapshot } = await snapshotFixture();
    const result = await snapshot(event(text(1, source)));
    expect(reads).toEqual(["./file.txt"]);
    if (result.payload.type !== "text") throw new Error("Expected text");
    expect(result.payload.text).toBe(
      source.replace("./file.txt", "/api/resources/" + result.payload.linkedUploadIds![0]),
    );
  });

  test("delegated files survive delayed replay and expire after parent rewind", async () => {
    const { native, thread, service, bytes, advanceClock } = await fixture();
    const receipt = native
      .acceptInput("alice", {
        threadId: thread.id,
        commandId: "parent",
        historyGeneration: 0,
        mode: "prompt",
        text: "Research",
        attachmentIds: [],
        skillIds: [],
      })
      .unwrap();
    const input = native.prepareInput(receipt.inputId).unwrap()!;
    native.settleInput(input.id, "admitted").unwrap();
    const stream = native
      .ensureAgentStream({
        parentThreadId: thread.id,
        parentRequestId: input.requestId,
        requestId: "child",
        runId: "job",
        messages: [],
        state: "running",
        startedAt: 1,
      })
      .unwrap();
    const pendingOutput = { turnId: stream.turnId, run: 1 };
    const stage = async () =>
      (
        await service.ingest("alice", thread.id, {
          filename: "file.txt",
          mediaType: "text/plain",
          bytes,
          pendingOutput,
        })
      ).unwrap();
    const upload = await stage();
    await stage();
    native.settleAgentStream(stream, "complete").unwrap();
    advanceClock(25 * 60 * 60_000);
    expect(service.reconcileReferences().unwrap()).toBe(0);
    const link = {
      ...text(1, "[A](/api/resources/" + upload.id + ")"),
      linkedUploadIds: [upload.id],
    };
    const output = { ...event(link), ...pendingOutput, threadId: stream.id };
    native
      .projectTurn(stream.id, 0, output.eventId, stream.turnId, (slot, prior) =>
        native
          .publishUpload("alice", upload.id, { turnKept: true })
          .map(() => projectNativeOutput(slot, output, prior)),
      )
      .unwrap();
    const end = {
      ...event({ type: "terminal", state: "complete" }, "attempt", 2),
      ...pendingOutput,
      threadId: stream.id,
    };
    native
      .projectTurn(stream.id, 0, end.eventId, stream.turnId, (slot, prior) =>
        Result.ok(projectNativeOutput(slot, end, prior)),
      )
      .unwrap();
    expect(service.reconcileReferences().unwrap()).toBe(1);
    expect(service.authorize("bob", upload.resourceUri!).isOk()).toBe(true);
    native.markInputCompleted(input.id).unwrap();
    const rewind = native
      .beginRewind("alice", {
        threadId: thread.id,
        commandId: "rewind",
        turnId: input.turnId!,
        historyGeneration: 0,
        revision: native.getThreadRecord(thread.id).unwrap().revision,
      })
      .unwrap();
    native.finishMutation(thread.id, rewind.historyGeneration!).unwrap();
    expect(native.getUpload(upload.id).unwrap().published).toBe(false);
    expect(service.reconcileReferences().unwrap()).toBe(1);
    expect(service.authorize("alice", upload.resourceUri!).isErr()).toBe(true);
  });

  test("rejects first admission of an expired upload and preserves an accepted command retry", async () => {
    const f = await fixture();
    const acceptedUpload = (await f.service.upload("alice", f.reserve().id, f.source())).unwrap();
    const unsent = (await f.service.upload("alice", f.reserve().id, f.source())).unwrap();
    const input = {
      threadId: f.thread.id,
      historyGeneration: 0,
      commandId: "send-upload",
      mode: "prompt" as const,
      text: "",
      attachmentIds: [acceptedUpload.id],
      skillIds: [],
    };
    const receipt = f.native.acceptInput("alice", input).unwrap();
    f.advanceClock(25 * 60 * 60_000);
    expect(f.service.reconcileReferences().unwrap()).toBe(1);
    expect((await f.access.maintain({ limit: 10 })).unwrap().deleted).toBe(1);
    expect(f.native.acceptInput("alice", input).unwrap()).toEqual(receipt);
    expect(
      f.native
        .acceptInput("alice", {
          ...input,
          commandId: "send-expired-upload",
          attachmentIds: [unsent.id],
        })
        .match({ ok: () => undefined, err: (error) => error.message }),
    ).toBe("Attachment expired. Reattach the file to send it.");
  });

  for (const deliverFirst of [false, true]) {
    test(`deferred attachments survive staging expiry and release on deletion, delivered=${deliverFirst}`, async () => {
      const f = await fixture();
      const ready = (await f.service.upload("alice", f.reserve().id, f.source())).unwrap();
      f.native
        .queueSurfaceSend(
          "alice",
          f.thread.id,
          "heartbeat:attachment",
          {
            id: "deferred-file",
            role: "assistant",
            parts: [
              {
                type: "data-resource",
                id: ready.id,
                data: {
                  resourceId: ready.id,
                  name: ready.filename,
                  mediaType: ready.mediaType,
                  size: ready.size,
                  state: "ready",
                },
              },
            ],
          },
          true,
        )
        .unwrap();
      f.advanceClock(48 * 60 * 60_000);
      expect(f.native.hasDeferredUpload(ready.id).unwrap()).toBe(true);
      expect(f.service.reconcileReferences().unwrap()).toBe(0);
      expect(f.resources.listNativeResourceReferences().unwrap()).toHaveLength(1);
      expect((await f.access.maintain({ limit: 10 })).unwrap().deleted).toBe(0);
      expect(f.native.getUpload(ready.id).unwrap().published).toBe(false);
      if (deliverFirst) {
        f.native.settleSurfaceSends("heartbeat:attachment").unwrap();
        const delivered = f.native.deliverSurfaceSends().unwrap();
        expect(delivered.requestIds).toEqual(["heartbeat:attachment"]);
        expect(delivered.notifications).toEqual([]);
        expect(f.native.hasDeferredUpload(ready.id).unwrap()).toBe(false);
        expect(f.native.getUpload(ready.id).unwrap().published).toBe(true);
        expect(f.service.reconcileReferences().unwrap()).toBe(0);
      }
      const deletion = f.native
        .deleteThread("alice", { threadId: f.thread.id, commandId: "delete-deferred" })
        .unwrap();
      f.native.finishMutation(f.thread.id, deletion.historyGeneration!).unwrap();
      expect(f.native.hasDeferredUpload(ready.id).unwrap()).toBe(false);
      expect(f.service.reconcileReferences().unwrap()).toBe(1);
      expect(f.resources.listNativeResourceReferences().unwrap()).toEqual([]);
      expect((await f.access.maintain({ limit: 10 })).unwrap().deleted).toBe(1);
    });
  }

  test("a deferred attachment with a long name can be read again", async () => {
    const f = await fixture();
    const ready = (
      await f.service.ingest("alice", f.thread.id, {
        filename: "n".repeat(1_024),
        mediaType: "text/plain",
        bytes: f.bytes,
      })
    ).unwrap();
    const { id, filename: name, mediaType, size } = ready;
    const part = {
      type: "data-resource" as const,
      id,
      data: { resourceId: id, name, mediaType, size, state: "ready" as const },
    };
    const message = { id: "deferred-file", role: "assistant" as const, parts: [part] };
    f.native.queueSurfaceSend("alice", f.thread.id, "request", message, false).unwrap();
    f.native.settleSurfaceSends("request").unwrap();
    expect(f.native.deliverSurfaceSends().unwrap().requestIds).toEqual(["request"]);
  });

  test("physical thread cleanup releases orphaned native resource ownership", async () => {
    const f = await fixture();
    const ready = (await f.service.upload("alice", f.reserve().id, f.source())).unwrap();
    f.publish(ready.id);
    const deletion = f.native
      .deleteThread("alice", { threadId: f.thread.id, commandId: "delete-upload-origin" })
      .unwrap();
    f.native.finishMutation(f.thread.id, deletion.historyGeneration!).unwrap();
    expect(f.native.getUpload(ready.id).status).toBe("error");
    expect(f.service.reconcileReferences().unwrap()).toBe(1);
    expect(f.resources.listNativeResourceReferences().unwrap()).toEqual([]);
    expect((await f.access.maintain({ limit: 10 })).unwrap().deleted).toBe(1);
  });

  test("a file whose upload does not decode stays, and the other orphans are released", async () => {
    const f = await fixture();
    const unreadable = (await f.service.upload("alice", f.reserve().id, f.source())).unwrap();
    (await f.service.upload("alice", f.reserve().id, f.source())).unwrap();
    f.db
      .query(
        "UPDATE native_records SET data_json=json_set(data_json,'$.value.size','large') WHERE kind='upload' AND id=?",
      )
      .run(unreadable.id);
    f.advanceClock(25 * 60 * 60_000);
    expect(f.service.reconcileReferences().unwrap()).toBe(1);
    expect(
      f.resources
        .listNativeResourceReferences()
        .unwrap()
        .map((reference) => reference.uploadId),
    ).toEqual([unreadable.id]);
  });

  test("reports both upload and failed-state persistence errors", async () => {
    const f = await fixture();
    const upload = f.reserve();
    const storageFailure = nativeFailure("sqlite", "Failed-state write failed");
    const settle = spyOn(f.native, "settleUpload").mockReturnValue(Result.err(storageFailure));
    const short = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
    const result = await f.service.upload("alice", upload.id, short);
    settle.mockRestore();
    const error = result.match({ ok: () => null, err: (failure) => failure });
    expect(error).toBeInstanceOf(NativeUploadSettlementFailed);
    if (!(error instanceof NativeUploadSettlementFailed))
      throw new Error("Expected settlement failure");
    expect(error.uploadFailure).toMatchObject({ code: "invalid" });
    expect(error.settlementFailure).toBe(storageFailure);
  });

  test("shutdown aborts transfers and waits for cancellation and state persistence", async () => {
    const f = await fixture();
    const upload = f.reserve();
    const cancelStarted = Promise.withResolvers<void>();
    const releaseCancel = Promise.withResolvers<void>();
    const source = new ReadableStream<Uint8Array>({
      cancel() {
        cancelStarted.resolve();
        return releaseCancel.promise;
      },
    });
    const uploading = f.service.upload("alice", upload.id, source);
    let stopped = false;
    const stopping = f.service.stop().then((result) => {
      stopped = true;
      return result;
    });
    await cancelStarted.promise;
    expect(stopped).toBe(false);
    releaseCancel.resolve();
    (await stopping).unwrap();
    expect((await uploading).status).toBe("error");
    expect(f.native.getUpload(upload.id).unwrap().state).toBe("failed");
    expect((await f.service.upload("alice", upload.id, f.source())).status).toBe("error");
  });

  test("a later try counts as progress, but not for ever", async () => {
    const f = await fixture();
    const { id, size } = f.reserve();
    const progress = () => f.service.uploadProgress(id);
    const breakOffAfter = async (bytes: number) => {
      const source = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(f.bytes.slice(0, bytes));
          controller.close();
        },
      });
      expect((await f.service.upload("alice", id, source)).isErr()).toBe(true);
      return progress();
    };
    const first = await breakOffAfter(5);
    const second = await breakOffAfter(4);
    expect(second).toBeGreaterThan(first);

    const seen: number[] = [];
    for (let tries = 0; tries < 10; tries += 1) seen.push(await breakOffAfter(5));
    expect(seen.at(-1)).toBe(seen.at(-2)!);
    expect(await breakOffAfter(6)).toBeGreaterThan(seen.at(-1)!);

    const last = progress();
    (await f.service.upload("alice", id, f.source())).unwrap();
    expect(progress()).toBeGreaterThan(last);
    expect(progress()).toBe(3 * size);
  });

  test("shutdown propagates failed-state persistence failures", async () => {
    const f = await fixture();
    const upload = f.reserve();
    const settle = spyOn(f.native, "settleUpload").mockReturnValue(
      Result.err(nativeFailure("sqlite", "State unavailable")),
    );
    const uploading = f.service.upload("alice", upload.id, new ReadableStream<Uint8Array>());
    const result = await f.service.stop();
    expect(result.match({ ok: () => null, err: (error) => error._tag })).toBe(
      "NativeUploadSettlementFailed",
    );
    expect((await uploading).status).toBe("error");
    settle.mockRestore();
  });

  test("thread deletion fences an in-flight upload before bytes can be published", async () => {
    const f = await fixture();
    const upload = f.reserve();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const source = new ReadableStream<Uint8Array>({
      async start(controller) {
        started.resolve();
        await finish.promise;
        controller.enqueue(f.bytes);
        controller.close();
      },
    });
    const pending = f.service.upload("alice", upload.id, source);
    await started.promise;
    f.native.deleteThread("alice", { threadId: f.thread.id, commandId: "delete" }).unwrap();
    finish.resolve();
    expect((await pending).status).toBe("error");
    expect(f.resources.listNativeResourceReferences().unwrap()).toEqual([]);
    expect(f.native.getUpload(upload.id).unwrap().resourceUri).toBeUndefined();
  });

  test("completed PUT retries return the same resource without replacing bytes", async () => {
    const f = await fixture();
    const upload = f.reserve();
    const first = (await f.service.upload("alice", upload.id, f.source())).unwrap();
    const second = (await f.service.upload("alice", upload.id, f.source())).unwrap();
    expect(second.resourceUri).toBe(first.resourceUri);
    expect(f.resources.listNativeResourceReferences().unwrap()).toHaveLength(1);
  });

  test("upload verifies bytes and preserves origin authority before and after publication", async () => {
    const f = await fixture();
    const reserved = f.reserve();
    expect(f.service.get("bob", reserved.id).status).toBe("error");
    const ready = (await f.service.upload("alice", reserved.id, f.source())).unwrap();
    expect(ready.state).toBe("ready");
    expect(f.service.authorize("bob", ready.resourceUri!).status).toBe("error");
    expect(f.service.authorize("owner", ready.resourceUri!).unwrap().origin).toMatchObject({
      threadId: f.thread.id,
      uploaderId: "alice",
    });
    f.publish(ready.id);
    expect(
      new TextDecoder().decode(
        (
          await consumeVerifiedResourceRead(
            (await f.service.open("bob", ready.resourceUri!)).unwrap(),
          )
        ).unwrap(),
      ),
    ).toBe("hello world");
    f.native.shareThread("owner", { threadId: f.thread.id, userId: "bob", grant: null }).unwrap();
    expect(
      (await f.service.scopedAccess("bob").open(ready.resourceUri!, { maxBytes: 100 })).status,
    ).toBe("error");
    expect(f.resources.listUnretained({ limit: 100 }).unwrap()).toEqual([]);
  });

  test("sending while uploading publishes pending state and does not admit partial bytes", async () => {
    const f = await fixture();
    const reserved = f.reserve();
    const receipt = f.publish(reserved.id);
    expect(receipt.state).toBe("uploading");
    expect(f.native.prepareInput(receipt.inputId).unwrap()).toBeNull();
    const ready = (await f.service.upload("alice", reserved.id, f.source())).unwrap();
    expect(ready.state).toBe("ready");
    expect(f.native.prepareInput(receipt.inputId).unwrap()?.state).toBe("queued");
  });

  test("rejects foreign handle, oversize and truncated content without resource publication", async () => {
    const f = await fixture();
    const reserved = f.reserve();
    expect((await f.service.upload("bob", reserved.id, f.source())).status).toBe("error");
    const short = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(2));
        controller.close();
      },
    });
    expect((await f.service.upload("alice", reserved.id, short)).status).toBe("error");
    expect(f.native.getUpload(reserved.id).unwrap().state).toBe("failed");
    expect((await f.service.upload("alice", reserved.id, f.source())).unwrap().state).toBe("ready");
    const huge = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(12));
        controller.close();
      },
    });
    expect((await f.service.upload("alice", f.reserve().id, huge)).status).toBe("error");
  });

  test("HTTP preview supports bounded ranges and forces unsafe media to download", async () => {
    const f = await fixture();
    const reserved = f.reserve();
    (await f.service.upload("alice", reserved.id, f.source())).unwrap();
    f.publish(reserved.id);
    const response = (await f.service.handle(
      new Request(`http://local/api/resources/${reserved.id}`, {
        headers: { range: "bytes=1-4", "if-range": '"unknown"' },
      }),
      "bob",
    ))!;
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 1-4/11");
    expect(await response.text()).toBe("ello");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const invalid = (await f.service.handle(
      new Request(`http://local/api/resources/${reserved.id}`, { headers: { range: "bytes=99-" } }),
      "bob",
    ))!;
    expect(invalid.status).toBe(416);
  });

  test("the storage is told to keep bytes only after their record names them", async () => {
    const f = await fixture();
    const upload = f.reserve();
    const kept: unknown[] = [];
    const adopt = f.blobs.adopt.bind(f.blobs);
    // The storage does what it was told, and its answer is lost.
    const lost = spyOn(f.blobs, "adopt").mockImplementationOnce(async (handle) => {
      kept.push((await adopt(handle)).unwrap().objectId);
      return Result.err(new BlobResolveTimeout({ message: "No answer" }));
    });
    const recorded = () =>
      f.resources
        .listNativeResourceReferences()
        .unwrap()
        .map(({ resourceId }) => {
          const record = f.resources.getRetained(resourceId).unwrap();
          return record?.cache?.blob.objectId;
        });
    expect((await f.service.upload("alice", upload.id, f.source())).isErr()).toBe(true);
    expect(recorded()).toEqual(kept as string[]);

    const ready = (await f.service.upload("alice", upload.id, f.source())).unwrap();

    lost.mockRestore();
    expect(ready.state).toBe("ready");
    expect(recorded()).not.toEqual(kept as string[]);
    expect(await f.blobs.delete({ version: 1, objectId: String(kept[0]) })).toMatchObject({
      value: "absent",
    });
    expect(
      new TextDecoder().decode(
        (await f.service.readBytes("alice", ready.resourceUri!)).unwrap().bytes,
      ),
    ).toBe("hello world");
  });

  test("a file answers 503 while its storage fails, and 404 when it is gone", async () => {
    const f = await fixture();
    const ready = (await f.service.upload("alice", f.reserve().id, f.source())).unwrap();
    const get = async () =>
      (await f.service.handle(new Request(`http://lilac/api/resources/${ready.id}`), "alice"))
        ?.status;
    const failing = spyOn(f.access, "open").mockResolvedValueOnce(
      Result.err(new ResourceCacheUnavailable({ retryable: true, message: "No answer" })),
    );
    expect(await get()).toBe(503);
    failing.mockResolvedValueOnce(Result.err(new ResourceNotFound({ message: "Gone" })));
    expect(await get()).toBe(404);
    failing.mockRestore();
    expect(await get()).toBe(200);
  });

  test("a file answers 503 when its storage breaks off a read, and then has its bytes again", async () => {
    const f = await fixture();
    const ready = (await f.service.upload("alice", f.reserve().id, f.source())).unwrap();
    const get = () =>
      f.service.handle(new Request(`http://lilac/api/resources/${ready.id}`), "alice");
    const { blob } = f.service.authorize("alice", ready.resourceUri!).unwrap().cache!;
    spyOn(f.blobs, "open").mockResolvedValueOnce(Result.ok(brokenRead(blob, f.bytes.slice(0, 5))));
    expect((await get())?.status).toBe(503);
    const again = await get();
    expect(again?.status).toBe(200);
    expect(await again?.text()).toBe("hello world");
  });

  test("a text preview answers 503 when its storage breaks off a read, and then has its text", async () => {
    const f = await fixture();
    const bytes = new TextEncoder().encode("line\n".repeat(40_000));
    const ready = (
      await f.service.ingest("alice", f.thread.id, {
        filename: "notes.txt",
        mediaType: "text/plain",
        bytes,
      })
    ).unwrap();
    const { blob } = f.service.authorize("alice", ready.resourceUri!).unwrap().cache!;
    const get = () =>
      f.service.handle(new Request(`http://lilac/api/resources/${ready.id}/preview`), "alice");
    // Core finds the type of the file in these bytes, so the read breaks off after that.
    spyOn(f.blobs, "open").mockResolvedValueOnce(
      Result.ok(brokenRead(blob, bytes.slice(0, 65_536))),
    );
    expect((await get())?.status).toBe(503);
    const again = await get();
    expect(again?.status).toBe(200);
    expect(await again?.json()).toMatchObject({ byteLength: bytes.byteLength });
  });

  test("native ownership cannot reparent resources and release permits existing maintenance", async () => {
    const f = await fixture();
    const upload = (await f.service.upload("alice", f.reserve().id, f.source())).unwrap();
    const record = f.service.authorize("alice", upload.resourceUri!).unwrap();
    expect(
      f.resources.retainNativeResource({
        uploadId: upload.id,
        threadId: "different",
        resourceId: record.resourceId,
      }).status,
    ).toBe("error");
    f.resources.releaseNativeResource(upload.id).unwrap();
    expect(f.resources.getRetained(record.resourceId).unwrap()).toBeNull();
    expect((await f.access.maintain({ limit: 10 })).unwrap().deleted).toBe(1);
  });
});

describe("native identity and text previews", () => {
  test("owner identity survives persisted reads and avatar is readable outside origin threads", async () => {
    const f = await fixture();
    f.native
      .upsertUser({
        id: "lilac",
        providerId: "service:lilac",
        displayName: "Lilac",
        role: "service",
        toolMode: "full",
      })
      .unwrap();
    expect(f.native.setAgentIdentity("alice", { displayName: "Forged" }).status).toBe("error");
    f.native.setAgentIdentity("owner", { displayName: "Garden" }).unwrap();
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=",
      "base64",
    );
    const request = () =>
      new Request("http://native/api/identity/avatar", {
        method: "PUT",
        headers: { "content-type": "image/png" },
        body: png,
      });
    expect((await f.service.handle(request(), "alice"))?.status).toBe(403);
    const uploaded = await f.service.handle(request(), "owner");
    expect(uploaded?.status).toBe(200);
    expect(await uploaded?.json()).toMatchObject({
      id: "lilac",
      displayName: "Garden",
      avatarUrl: expect.stringContaining("/api/identity/avatar?revision="),
    });
    const read = await f.service.handle(new Request("http://native/api/identity/avatar"), "bob");
    expect(read?.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await read!.arrayBuffer())).toEqual(png);
    const avatar = f.native.getUser("lilac").unwrap().avatar!;
    const cached = await f.service.handle(
      new Request(`http://native/api/identity/avatar?revision=${avatar.blob.sha256}`),
      "bob",
    );
    expect(cached?.headers.get("cache-control")).toBe("private, max-age=86400, immutable");
    const unchanged = await f.service.handle(
      new Request("http://native/api/identity/avatar", {
        headers: { "if-none-match": `"${avatar.blob.sha256}"` },
      }),
      "bob",
    );
    expect(unchanged?.status).toBe(304);
    expect(
      (
        await f.service.handle(
          new Request("http://native/api/identity/avatar", {
            headers: { "if-none-match": `"${avatar.blob.sha256}"` },
          }),
          "unknown",
        )
      )?.status,
    ).toBe(404);
    expect(f.native.getUser("lilac").unwrap().avatar?.blob.byteLength).toBe(png.length);
    expect(
      (
        await f.service.handle(
          new Request("http://native/api/identity/avatar", { method: "DELETE" }),
          "bob",
        )
      )?.status,
    ).toBe(403);
    expect(
      (
        await f.service.handle(
          new Request("http://native/api/identity/avatar", { method: "DELETE" }),
          "owner",
        )
      )?.status,
    ).toBe(200);
    expect(
      (await f.service.handle(new Request("http://native/api/identity/avatar"), "bob"))?.status,
    ).toBe(404);
  });

  test("avatar size and bytes are validated instead of trusting the content type", async () => {
    const f = await fixture();
    f.native
      .upsertUser({
        id: "lilac",
        providerId: "service:lilac",
        displayName: "Lilac",
        role: "service",
        toolMode: "full",
      })
      .unwrap();
    for (const body of ["<svg></svg>", new Uint8Array(2_097_153)]) {
      const response = await f.service.handle(
        new Request("http://native/api/identity/avatar", {
          method: "PUT",
          headers: { "content-type": "image/png" },
          body,
        }),
        "owner",
      );
      expect(response?.status).toBe(400);
    }
    expect(f.native.getUser("lilac").unwrap().avatar).toBeUndefined();
  });

  test("text preview caps bytes, preserves UTF-8 and applies the origin thread ACL", async () => {
    const f = await fixture();
    const text = "a".repeat(65_535) + "🙂";
    const ready = (
      await f.service.ingest("alice", f.thread.id, {
        filename: "long.txt",
        mediaType: "text/plain",
        bytes: new TextEncoder().encode(text),
      })
    ).unwrap();
    f.publish(ready.id);
    const request = () =>
      new Request(`http://native/api/resources/${ready.id}/preview?limit=9999999`);
    const response = await f.service.handle(request(), "bob");
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({
      text: "a".repeat(65_535),
      truncated: true,
      byteLength: 65_539,
    });
    f.native.shareThread("owner", { threadId: f.thread.id, userId: "bob", grant: null }).unwrap();
    expect((await f.service.handle(request(), "bob"))?.status).toBe(403);
  });

  test("binary preview returns a displayable error", async () => {
    const f = await fixture();
    const ready = (
      await f.service.ingest("alice", f.thread.id, {
        filename: "data.bin",
        mediaType: "application/octet-stream",
        bytes: new Uint8Array([0, 1, 2]),
      })
    ).unwrap();
    f.publish(ready.id);
    const response = await f.service.handle(
      new Request(`http://native/api/resources/${ready.id}/preview`),
      "bob",
    );
    expect(response?.status).toBe(422);
    expect(await response?.json()).toEqual({
      error: "Text preview is unavailable for this binary file",
    });
  });
});

const ONE_PIXEL_PNG = Uint8Array.fromBase64(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
);

describe("native display images", () => {
  async function ingestPng(f: Awaited<ReturnType<typeof fixture>>, width: number, height: number) {
    const bytes = await new Bun.Image(ONE_PIXEL_PNG).resize(width, height).png().bytes();
    const ready = (
      await f.service.ingest("alice", f.thread.id, {
        filename: "sheet.png",
        mediaType: "image/png",
        bytes,
      })
    ).unwrap();
    f.publish(ready.id);
    return { id: ready.id, bytes };
  }

  test.each([
    ["image/heic", heic, { width: 16, height: 16 }, { width: 16, height: 16 }],
    [
      "application/octet-stream",
      wideHeic,
      { width: 1024, height: 512 },
      { width: 1088, height: 544 },
    ],
  ] as const)(
    "displays HEIC uploads as WebP and full JPEG while preserving the %s original",
    async (mediaType, bytes, tileSize, fullSize) => {
      const f = await fixture();
      const { id } = (
        await f.service.ingest("alice", f.thread.id, {
          filename: "photo.HEIC",
          mediaType,
          bytes,
        })
      ).unwrap();
      const url = `http://native/api/resources/${id}`;
      const request = (suffix: string, actor = "alice", headers?: HeadersInit) =>
        f.service.handle(new Request(url + suffix, { headers }), actor);
      const [tile, full] = await Promise.all([request("/display"), request("/display?size=full")]);
      expect(tile?.headers.get("content-type")).toBe("image/webp");
      expect(full?.headers.get("content-type")).toBe("image/jpeg");
      expect(await new Bun.Image(await tile!.bytes()).metadata()).toMatchObject({
        format: "webp",
        ...tileSize,
      });
      expect(await new Bun.Image(await full!.bytes()).metadata()).toMatchObject({
        format: "jpeg",
        ...fullSize,
      });
      const etag = full!.headers.get("etag")!;
      expect(tile?.headers.get("etag")).not.toBe(etag);
      expect(
        (await request("/display?size=full", "alice", { "if-none-match": etag }))?.status,
      ).toBe(304);
      expect((await request("/display?size=full", "bob"))?.status).toBe(403);
      const download = await request("?download=1");
      expect(download?.headers.get("content-type")).toBe("image/heic");
      expect(await download!.bytes()).toEqual(bytes);
    },
  );

  test("serves a downscaled WebP copy that revalidates by digest and keeps access checks", async () => {
    const f = await fixture();
    const { id } = await ingestPng(f, 2400, 600);
    const request = (headers?: HeadersInit) =>
      new Request(`http://native/api/resources/${id}/display`, { headers });
    const response = (await f.service.handle(request(), "bob"))!;
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/webp");
    expect(response.headers.get("cache-control")).toBe("private, no-cache");
    const metadata = await new Bun.Image(await response.bytes()).metadata();
    expect(metadata).toMatchObject({ format: "webp", width: 1024, height: 256 });
    const etag = response.headers.get("etag")!;
    expect(etag).toStartWith('"display-1-');
    const cached = (await f.service.handle(request(), "bob"))!;
    expect(cached.headers.get("etag")).toBe(etag);
    expect((await cached.bytes()).byteLength).toBeGreaterThan(0);
    expect((await f.service.handle(request({ "if-none-match": etag }), "bob"))!.status).toBe(304);
    const weak = request({ "if-none-match": `"other", W/${etag}` });
    expect((await f.service.handle(weak, "bob"))!.status).toBe(304);
    expect((await f.service.handle(request({ "if-none-match": "*" }), "bob"))!.status).toBe(304);
    f.native.shareThread("owner", { threadId: f.thread.id, userId: "bob", grant: null }).unwrap();
    expect((await f.service.handle(request({ "if-none-match": etag }), "bob"))!.status).toBe(403);
  });

  test("original images revalidate by digest and keep access checks", async () => {
    const f = await fixture();
    const { id, bytes } = await ingestPng(f, 2400, 600);
    const request = async (headers?: HeadersInit) =>
      (await f.service.handle(
        new Request(`http://native/api/resources/${id}`, { headers }),
        "bob",
      ))!;
    const response = await request();
    expect(response.headers.get("cache-control")).toBe("private, no-cache");
    expect(await response.bytes()).toEqual(new Uint8Array(bytes));
    const etag = response.headers.get("etag")!;
    const unchanged = await request({ "if-none-match": etag, range: "bytes=0-3" });
    expect(unchanged.status).toBe(304);
    expect(unchanged.headers.get("etag")).toBe(etag);
    expect((await request({ "if-none-match": '"other"' })).status).toBe(200);
    expect((await request({ "if-range": etag, range: "bytes=0-3" })).status).toBe(206);
    const changed = await request({ "if-range": '"other"', range: "bytes=0-3" });
    expect(changed.status).toBe(200);
    expect(await changed.bytes()).toEqual(new Uint8Array(bytes));
    f.native.shareThread("owner", { threadId: f.thread.id, userId: "bob", grant: null }).unwrap();
    expect((await request({ "if-none-match": etag })).status).toBe(403);
  });

  test("serves the original for small images and other media", async () => {
    const f = await fixture();
    const small = await ingestPng(f, 300, 200);
    const response = (await f.service.handle(
      new Request(`http://native/api/resources/${small.id}/display`),
      "bob",
    ))!;
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(await response.bytes()).toEqual(new Uint8Array(small.bytes));
    const digest = new Bun.CryptoHasher("sha256").update(small.bytes).digest("hex");
    const guessed = (await f.service.handle(
      new Request(`http://native/api/resources/${small.id}/display`, {
        headers: { "if-none-match": `"display-1-${digest}"` },
      }),
      "bob",
    ))!;
    expect(guessed.status).toBe(200);
    expect(guessed.headers.get("content-type")).toBe("image/png");
    const still = await new Bun.Image(ONE_PIXEL_PNG).resize(2400, 600).png().bytes();
    const displayType = async (filename: string, chunks: Uint8Array[]) => {
      // Insert chunks after IHDR; chunk names inside a text chunk must not count.
      const bytes = new Uint8Array([
        ...still.subarray(0, 33),
        ...chunks.flatMap((c) => [...c]),
        ...still.subarray(33),
      ]);
      const ingested = (
        await f.service.ingest("alice", f.thread.id, { filename, mediaType: "image/png", bytes })
      ).unwrap();
      f.publish(ingested.id);
      const response = (await f.service.handle(
        new Request(`http://native/api/resources/${ingested.id}/display`),
        "bob",
      ))!;
      return response.headers.get("content-type");
    };
    const frameControl = new Uint8Array(26);
    new DataView(frameControl.buffer).setUint32(4, 2400);
    new DataView(frameControl.buffer).setUint32(8, 600);
    const animationControl = new Uint8Array([0, 0, 0, 1, 0, 0, 0, 0]);
    expect(
      await displayType("animated.png", [
        pngChunk("tEXt", "Comment\0IDAT"),
        pngChunk("acTL", animationControl),
        pngChunk("fcTL", frameControl),
      ]),
    ).toBe("image/apng");
    expect(await displayType("still.png", [pngChunk("tEXt", "Comment\0acTL")])).toBe("image/webp");
    const text = (
      await f.service.ingest("alice", f.thread.id, {
        filename: "notes.txt",
        mediaType: "text/plain",
        bytes: f.bytes,
      })
    ).unwrap();
    f.publish(text.id);
    const fallback = (await f.service.handle(
      new Request(`http://native/api/resources/${text.id}/display`),
      "bob",
    ))!;
    expect(await fallback.text()).toBe("hello world");
    const tagged = (await f.service.handle(
      new Request(`http://native/api/resources/${text.id}/display`, {
        headers: { "if-none-match": "*" },
      }),
      "bob",
    ))!;
    expect(tagged.status).toBe(200);
    expect(await tagged.text()).toBe("hello world");
  });

  test("a disconnected request does not cancel a render that others joined", async () => {
    const f = await fixture();
    const { id } = await ingestPng(f, 2400, 600);
    const url = `http://native/api/resources/${id}/display`;
    const disconnected = new AbortController();
    disconnected.abort();
    const [first, second] = await Promise.all([
      f.service.handle(new Request(url, { signal: disconnected.signal }), "bob"),
      f.service.handle(new Request(url), "bob"),
    ]);
    expect(first?.headers.get("content-type")).not.toBe("image/webp");
    expect(second?.headers.get("content-type")).toBe("image/webp");
  });

  test("concurrent display requests share one read and render", async () => {
    const fatal: Error[] = [];
    const images = new NativeDisplayImages((error) => fatal.push(error));
    const bytes = await new Bun.Image(ONE_PIXEL_PNG).resize(2048, 512).png().bytes();
    let reads = 0;
    const source = async () => {
      reads += 1;
      return { sha256: "digest", bytes };
    };
    // A record without a cached digest still shares its render and caches it by the read digest.
    const [first, second] = await Promise.all([
      images.render("resource://a", undefined, source),
      images.render("resource://a", undefined, source),
    ]);
    expect(first).toBe(second);
    expect(first).toMatchObject({ kind: "display", sha256: "digest" });
    expect(await images.render("resource://b", "digest", source)).toBe(first);
    expect(reads).toBe(1);
    expect(await images.render("resource://c", "none", async () => undefined)).toBeUndefined();
    expect(images.cached("none")).toBeUndefined();
    // A joiner retries with its own source when the shared render's source fails.
    const [failed, joined] = await Promise.all([
      images.render("resource://d", "retry", async () => undefined),
      images.render("resource://d", "retry", async () => ({ sha256: "retry", bytes })),
    ]);
    expect(failed).toBeUndefined();
    expect(joined?.kind).toBe("display");
    // Another resource with the same recorded digest renders from its own bytes, since a refill
    // can change what the first resource returns.
    const refilled = { sha256: "refilled", bytes };
    const [other, own] = await Promise.all([
      images.render("resource://e", "shared", async () => refilled),
      images.render("resource://f", "shared", async () => ({ sha256: "shared", bytes })),
    ]);
    expect(other).toMatchObject({ sha256: "refilled" });
    expect(own).toMatchObject({ sha256: "shared" });
    const broken = await images.render("resource://g", undefined, async () => {
      throw new Error("broken source");
    });
    expect(broken).toBeUndefined();
    expect(fatal.map((error) => error.message)).toEqual(["broken source"]);
  });
});

function failTest(error: Error): never {
  throw error;
}

function pngChunk(type: string, data: string | Uint8Array): Uint8Array {
  const body = new Uint8Array([
    ...new TextEncoder().encode(type),
    ...(typeof data === "string" ? new TextEncoder().encode(data) : data),
  ]);
  const chunk = new Uint8Array(body.length + 8);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, body.length - 4);
  chunk.set(body, 4);
  view.setUint32(body.length + 4, Bun.hash.crc32(body));
  return chunk;
}

test("semaphore hands a released slot to the next waiter", async () => {
  const semaphore = new Semaphore(1);
  let active = 0;
  let peak = 0;
  const job = () =>
    semaphore.use(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active -= 1;
    });
  const held = Promise.withResolvers<void>();
  const jobs = [semaphore.use(() => held.promise), job()];
  // Runs after the holder releases its slot but before the queued job resumes.
  const late = held.promise.then(() => job());
  held.resolve();
  await Promise.all([...jobs, late]);
  expect(peak).toBe(1);
});

test("participants upload and remove only their own public avatar", async () => {
  const f = await fixture();
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=",
    "base64",
  );
  const uploaded = await f.service.handle(
    new Request("http://native/api/profile/avatar", {
      method: "PUT",
      headers: { "content-type": "image/png" },
      body: png,
    }),
    "alice",
  );
  expect(uploaded?.status).toBe(200);
  expect(await uploaded?.json()).toMatchObject({
    id: "alice",
    avatarUrl: expect.stringContaining("/api/users/alice/avatar?revision="),
  });
  expect(f.native.getUser("bob").unwrap().avatar).toBeUndefined();
  const read = await f.service.handle(new Request("http://native/api/users/alice/avatar"), "bob");
  expect(Buffer.from(await read!.arrayBuffer())).toEqual(png);
  expect(
    await f.service.handle(
      new Request("http://native/api/users/alice/avatar", { method: "DELETE" }),
      "bob",
    ),
  ).toBeUndefined();
  const invalid = await f.service.handle(
    new Request("http://native/api/profile/avatar", {
      method: "PUT",
      headers: { "content-type": "image/png" },
      body: "not an image",
    }),
    "alice",
  );
  expect(invalid?.status).toBe(400);
  const deleted = await f.service.handle(
    new Request("http://native/api/profile/avatar", { method: "DELETE" }),
    "alice",
  );
  expect(deleted?.status).toBe(200);
  expect(f.native.getUser("alice").unwrap().avatar).toBeUndefined();
  expect(
    (await f.service.handle(new Request("http://native/api/users/alice/avatar"), "bob"))?.status,
  ).toBe(404);
});

test("Clerk avatars are validated, saved in the provider, and projected without local blobs", async () => {
  const f = await fixture();
  const calls: Array<{ id: string; file: File | null }> = [];
  let fail = false;
  const service = new NativeResourceService({
    ...f.service.dependencies,
    profileProvider: {
      updateAvatar: async (id, file) => {
        calls.push({ id, file });
        if (fail) return Result.err(authFailure("unavailable", "Clerk unavailable"));
        return Result.ok({
          providerUserId: id,
          displayName: "Alice",
          ...(file ? { avatarUrl: "https://img.clerk.com/alice.png" } : {}),
        });
      },
    },
  });
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=",
    "base64",
  );
  const uploaded = await service.handle(
    new Request("http://native/api/profile/avatar", {
      method: "PUT",
      headers: { "content-type": "image/png" },
      body: png,
    }),
    "alice",
  );
  expect(uploaded?.status).toBe(200);
  expect(await uploaded?.json()).toMatchObject({ avatarUrl: "https://img.clerk.com/alice.png" });
  expect(calls[0]?.id).toBe("alice");
  expect(calls[0]?.file?.type).toBe("image/png");
  expect(Buffer.from(await calls[0]!.file!.arrayBuffer())).toEqual(png);
  expect(f.native.getUser("alice").unwrap().avatar).toBeUndefined();
  fail = true;
  expect(
    (
      await service.handle(
        new Request("http://native/api/profile/avatar", { method: "DELETE" }),
        "alice",
      )
    )?.status,
  ).toBe(503);
  expect(f.native.getUser("alice").unwrap().providerAvatarUrl).toBe(
    "https://img.clerk.com/alice.png",
  );
  fail = false;
  expect(
    (
      await service.handle(
        new Request("http://native/api/profile/avatar", { method: "DELETE" }),
        "alice",
      )
    )?.status,
  ).toBe(200);
  expect(f.native.getUser("alice").unwrap().providerAvatarUrl).toBeUndefined();
  const invalid = await service.handle(
    new Request("http://native/api/profile/avatar", { method: "PUT", body: "fake image" }),
    "alice",
  );
  expect(invalid?.status).toBe(400);
  expect(calls).toHaveLength(3);
});

test("public avatar URLs round-trip encoded user IDs and reject malformed encoding", async () => {
  const f = await fixture();
  const id = "owner@example.com";
  f.native
    .upsertUser({
      id,
      providerId: id,
      displayName: "Owner",
      role: "participant",
      toolMode: "restricted",
    })
    .unwrap();
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=",
    "base64",
  );
  await f.service.handle(
    new Request("http://native/api/profile/avatar", { method: "PUT", body: png }),
    id,
  );
  const url = nativeUserDisplay(f.native.getUser(id).unwrap()).avatarUrl!;
  expect((await f.service.handle(new Request(`http://native${url}`), "bob"))?.status).toBe(200);
  expect(
    (await f.service.handle(new Request("http://native/api/users/%ZZ/avatar"), "bob"))?.status,
  ).toBe(400);
});

/** The storage sends these bytes, and then its connection is gone. */
function brokenRead(ref: BlobRefV1, bytes: Uint8Array) {
  let pulls = 0;
  return {
    ref,
    stream: new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulls++ === 0) return controller.enqueue(bytes);
        controller.error(new Error("The storage reset the connection"));
      },
    }),
    completion: Promise.resolve(
      Result.err(new BlobReadSourceFailure({ message: "The storage reset the connection" })),
    ),
  };
}

async function retainedDiscordAttachment(bytes: Uint8Array, filename: string, mediaType: string) {
  const f = await fixture();
  const id = `r1_${"a".repeat(32)}` as const;
  f.resources
    .registerOrGet({
      candidateResourceId: id,
      origin: {
        version: 1,
        kind: "discord-attachment",
        channelId: "123",
        messageId: "456",
        ordinal: 0,
      },
      filename,
      declaredMediaType: mediaType,
      createdAt: 1,
    })
    .unwrap();
  f.resources
    .retainNativeResource({
      uploadId: "external-test",
      threadId: f.thread.id,
      resourceId: id,
    })
    .unwrap();
  const upload = (
    await f.blobs.startUpload({ source: bytes, retention: { kind: "durable" } })
  ).unwrap();
  const blob = (await upload.completion).unwrap();
  f.resources.compareAndSwapCache({ resourceId: id, next: { blob, cachedAt: 1 } }).unwrap();
  return { ...f, blob, url: `http://local/api/resources/${id}` };
}

test.each([
  ["image/heic", false],
  ["image/png", false],
  ["image/png", true],
] as const)(
  "keeps Discord HEIC bytes declared as %s with native cache primed: %s",
  async (mediaType, prime) => {
    const f = await retainedDiscordAttachment(heic, "photo.heic", mediaType);
    if (prime) await primeNativeHeicThumbnail(f);
    for (const suffix of ["/display", "/display?size=full"]) {
      const response = await f.service.handle(new Request(f.url + suffix), "owner");
      expect(response?.headers.get("content-type")).toBe("image/heic");
      expect(await response?.bytes()).toEqual(heic);
    }
  },
);

async function primeNativeHeicThumbnail(f: Awaited<ReturnType<typeof fixture>>) {
  const { id } = (
    await f.service.ingest("alice", f.thread.id, {
      filename: "photo.heic",
      mediaType: "image/heic",
      bytes: heic,
    })
  ).unwrap();
  const request = new Request(`http://local/api/resources/${id}/display`);
  expect((await f.service.handle(request, "alice"))?.headers.get("content-type")).toBe(
    "image/webp",
  );
}

test("external Discord resources use retained bytes, keep owner authorization, and fail explicitly when missing", async () => {
  const f = await retainedDiscordAttachment(
    new TextEncoder().encode("hello world"),
    "image.png",
    "image/png",
  );
  const request = () => new Request(f.url);
  expect((await f.service.handle(request(), "alice"))?.status).toBe(403);
  const response = (await f.service.handle(request(), "owner"))!;
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("hello world");
  (await f.blobs.delete(f.blob)).unwrap();
  expect((await f.service.handle(request(), "owner"))?.status).toBe(404);
});

test("retained transcript files support previews and ranges without exposing blob references", async () => {
  const f = await fixture();
  const upload = (
    await f.blobs.startUpload({ source: f.bytes, retention: { kind: "durable" } })
  ).unwrap();
  const blob = (await upload.completion).unwrap();
  const service = new NativeResourceService({
    reportFatalError: failTest,
    native: f.native,
    resources: f.resources,
    access: f.access,
    blobs: f.blobs,
    externalFile: (actorId, id) =>
      actorId === "owner" && id === "xo_test"
        ? Result.ok({
            type: "pending-blob",
            blob: upload.handle,
            filename: "notes.txt",
            mediaType: "text/plain",
          })
        : Result.err(nativeFailure("forbidden", "Only the owner can read external threads")),
  });
  expect(
    (await service.handle(new Request("http://local/api/resources/xo_test"), "alice"))?.status,
  ).toBe(403);
  const response = (await service.handle(
    new Request("http://local/api/resources/xo_test", { headers: { range: "bytes=1-4" } }),
    "owner",
  ))!;
  expect(response.status).toBe(206);
  expect(await response.text()).toBe("ello");
  const preview = (await service.handle(
    new Request("http://local/api/resources/xo_test/preview"),
    "owner",
  ))!;
  expect(preview.status).toBe(200);
  expect(await preview.json()).toMatchObject({ text: "hello world" });

  const unreachable = new BlobAdapterFailure({
    kind: "unavailable",
    operation: "read",
    message: "No answer",
  });
  const status = async (suffix = "") =>
    (await service.handle(new Request(`http://local/api/resources/xo_test${suffix}`), "owner"))
      ?.status;
  const resolving = spyOn(f.blobs, "resolve");
  const opening = spyOn(f.blobs, "open");
  for (const suffix of ["", "/preview"]) {
    resolving.mockResolvedValueOnce(Result.err(unreachable));
    expect(await status(suffix)).toBe(503);
    resolving.mockResolvedValueOnce(
      Result.err(new BlobResolveTimeout({ message: "Still uploading" })),
    );
    expect(await status(suffix)).toBe(503);
    opening.mockResolvedValueOnce(Result.err(unreachable));
    expect(await status(suffix)).toBe(503);
    opening.mockResolvedValueOnce(Result.ok(brokenRead(blob, f.bytes.slice(0, 5))));
    expect(await status(suffix)).toBe(503);
    expect(await status(suffix)).toBe(200);
  }
  (await f.blobs.delete(blob)).unwrap();
  expect(
    (await service.handle(new Request("http://local/api/resources/xo_test"), "owner"))?.status,
  ).toBe(404);
});

function publishSummaryMessage(f: Awaited<ReturnType<typeof fixture>>, uploadId: string) {
  f.publish(uploadId);
  const surface = new NativeSurfaceStore(f.db, f.native);
  surface.initialize().unwrap();
  const message = surface.listMessages("alice", f.thread.id, { limit: 10 }).unwrap()[0]!;
  const ref = { surface: "native" as const, channelId: f.thread.id, messageId: message.message.id };
  return { surface, ref };
}

async function buildHeicSummaryInput(bytes: Uint8Array, mediaType = "image/heic") {
  const f = await fixture();
  const upload = (
    await f.service.ingest("alice", f.thread.id, {
      filename: "photo.heic",
      mediaType,
      bytes,
    })
  ).unwrap();
  const { surface, ref } = publishSummaryMessage(f, upload.id);
  const { attachments } = (
    await hydrateNativeConversationAttachments(
      { store: f.native, surface, resources: f.service },
      ref,
      1024,
    )
  ).unwrap();
  const [message] = await buildThreadSummaryModelMessages({
    previous: "",
    promptContextSection: null,
    omittedMessages: 0,
    messages: [{ ...ref, ordinal: 0, userId: "alice", text: "inspect", ts: 0, attachments }],
  });
  if (message?.role !== "user" || typeof message.content === "string")
    throw new Error("Expected multipart summary input");
  return { content: message.content, service: f.service, uri: upload.resourceUri! };
}

test("native summaries use a PNG preview and preserve the original HEIC upload", async () => {
  const { content, service, uri } = await buildHeicSummaryInput(heic);
  const file = content.find((part) => part.type === "file");
  expect(file?.mediaType).toBe("image/png");
  if (!(file?.data instanceof Uint8Array)) throw new Error("Expected inline preview bytes");
  expect(await new Bun.Image(file.data).metadata()).toMatchObject({ format: "png" });
  expect((await service.readBytes("alice", uri)).unwrap().bytes).toEqual(heic);
});

test("native summaries keep only metadata when HEIC conversion fails", async () => {
  const { content } = await buildHeicSummaryInput(heic.slice(0, 48));
  expect(content.every((part) => part.type === "text")).toBe(true);
  expect(content).toContainEqual({
    type: "text",
    text: expect.stringContaining('native_attachment filename="photo.heic" mime="image/heic"'),
  });
});

test("native summaries do not promote text uploads to images based on their bytes", async () => {
  const { content } = await buildHeicSummaryInput(heic, "text/plain");
  expect(content.every((part) => part.type === "text")).toBe(true);
});

test("conversation summary hydration reads verified native upload bytes", async () => {
  const f = await fixture();
  const upload = (await f.service.upload("alice", f.reserve().id, f.source())).unwrap();
  const { surface, ref } = publishSummaryMessage(f, upload.id);
  const result = await hydrateNativeConversationAttachments(
    { store: f.native, surface, resources: f.service },
    ref,
    1024,
  );
  expect(result.unwrap().attachments[0]).toMatchObject({ filename: "notes.txt", data: f.bytes });
  const open = spyOn(f.service, "scopedAccess");
  const oversized = (
    await hydrateNativeConversationAttachments(
      { store: f.native, surface, resources: f.service },
      ref,
      1,
    )
  ).unwrap();
  expect(oversized.attachments[0]?.data).toBeUndefined();
  expect(oversized.attachments[0]?.filename).toBe("notes.txt");
  expect(open).not.toHaveBeenCalled();
  open.mockRestore();
  f.resources.releaseNativeResource(upload.id).unwrap();
  (await f.access.maintain({ limit: 10 })).unwrap();
  const unavailable = (
    await hydrateNativeConversationAttachments(
      { store: f.native, surface, resources: f.service },
      ref,
      1024,
    )
  ).unwrap();
  expect(unavailable.attachments[0]?.data).toBeUndefined();
  expect(unavailable.attachments[0]?.filename).toBe("notes.txt");
  const modelMessages = await buildThreadSummaryModelMessages({
    previous: "",
    promptContextSection: null,
    omittedMessages: 0,
    messages: [
      {
        surface: "native",
        channelId: f.thread.id,
        messageId: ref.messageId,
        ordinal: 0,
        userId: "alice",
        text: "Keep this useful conversation text",
        ts: Date.now(),
        attachments: unavailable.attachments,
      },
    ],
  });
  const content = JSON.stringify(modelMessages);
  expect(content).toContain("Keep this useful conversation text");
  expect(content).toContain("native_attachment");
  expect(content).toContain("content unavailable");
});
