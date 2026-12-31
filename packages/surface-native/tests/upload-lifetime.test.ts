import { afterEach, expect, spyOn, test } from "bun:test";
import { fixture } from "./execution-fixture";

const MINUTE = 60_000;
let elapsed = 0;
const uptime = spyOn(performance, "now").mockImplementation(() => elapsed);
afterEach(() => {
  elapsed = 0;
});
process.once("exit", () => uptime.mockRestore());

type Fixture = ReturnType<typeof fixture>;

function reserve(f: Fixture, threadId = f.thread.id, filename = "notes.txt") {
  return f.store
    .reserveUpload("owner", { threadId, filename, mediaType: "text/plain", size: 100 })
    .unwrap().id;
}

function settle(f: Fixture, id: string, state: "ready" | "failed") {
  const { attempt, historyGeneration } = f.store.claimUpload("owner", id).unwrap();
  const resourceUri = state === "ready" ? "resource://notes" : undefined;
  f.store.settleUpload(id, { attempt, historyGeneration, state, resourceUri }).unwrap();
}

async function pass(f: Fixture, minutes = 0) {
  elapsed += minutes * MINUTE;
  (await f.execution.kick()).unwrap();
}

const stateOf = (f: Fixture, inputId: string) => f.store.getInput(inputId).unwrap().state;
const turnOf = (f: Fixture, inputId: string) => {
  const { turnId } = f.store.getInput(inputId).unwrap();
  const reply = f.store.sync("owner", f.thread.id).unwrap();
  const slots = reply.kind === "window" ? reply.slots : [];
  return slots.find((slot) => slot.kind === "ready" && slot.turnId === turnId);
};

test("a message whose file makes no progress for ten minutes fails visibly, and the next one runs", async () => {
  const f = fixture();
  const file = reserve(f);
  const first = f.submit("use this file", "prompt", [file]);
  const next = f.submit("next", "followup");
  await pass(f);
  // Another try that comes no further is not progress.
  f.uploaded.set(file, 0);
  settle(f, file, "failed");
  await pass(f, 9);
  expect(stateOf(f, first.inputId)).toBe("uploading");

  await pass(f, 1);

  expect(stateOf(f, first.inputId)).toBe("failed");
  expect(turnOf(f, first.inputId)).toMatchObject({
    state: "failed",
    messages: [
      {
        role: "user",
        parts: [
          { type: "text", text: "use this file" },
          { type: "data-resource", data: { name: "notes.txt", state: "failed" } },
        ],
      },
    ],
  });
  expect(f.store.claimUpload("owner", file).isErr()).toBe(true);
  expect(stateOf(f, next.inputId)).toBe("admitted");
  f.close();
});

test("a file that comes further keeps its message waiting", async () => {
  const f = fixture();
  const file = reserve(f);
  const message = f.submit("a large file", "prompt", [file]);
  await pass(f);
  for (const bytes of [10, 20, 30]) {
    f.uploaded.set(file, bytes);
    await pass(f, 9);
  }
  expect(stateOf(f, message.inputId)).toBe("uploading");

  await pass(f, 10);

  expect(stateOf(f, message.inputId)).toBe("failed");
  f.close();
});

test("a message whose files are all there waits as long as the messages before it", async () => {
  const f = fixture();
  f.submit("first");
  await pass(f);
  const [lost, whole] = [reserve(f), reserve(f)];
  const stalled = f.submit("a lost file", "followup", [lost]);
  await pass(f);
  const waiting = f.submit("a whole file", "followup", [whole]);
  settle(f, whole, "ready");
  await pass(f);

  await pass(f, 60);
  expect(stateOf(f, waiting.inputId)).toBe("uploading");

  await f.finish();
  await pass(f);
  expect(stateOf(f, stalled.inputId)).toBe("failed");
  expect(stateOf(f, waiting.inputId)).toBe("admitted");
  f.close();
});

test("a steer whose file never arrives fails in a turn of its own", async () => {
  const f = fixture();
  f.submit("first");
  await pass(f);
  const steer = f.submit("use this file", "steer", [reserve(f)]);
  await pass(f);

  await pass(f, 10);

  expect(turnOf(f, steer.inputId)).toMatchObject({ state: "failed", messages: [{ role: "user" }] });
  const { deliveryId } = f.store.getInput(steer.inputId).unwrap();
  expect(f.published.map(({ data }) => data.requestDeliveryId)).not.toContain(deliveryId);
  f.close();
});

test("a queued message fails visibly when the thread of its file is deleted", async () => {
  const f = fixture();
  f.submit("first");
  await pass(f);
  const other = f.store.createThread("owner", { commandId: "other" }).unwrap();
  const file = reserve(f, other.id);
  settle(f, file, "ready");
  f.submit("has the file", "prompt", [file], "owner", other.id);
  const queued = f.submit("the same file", "followup", [file]);
  const next = f.submit("next", "followup");
  (await f.execution.deleteThread("owner", { threadId: other.id, commandId: "delete" })).unwrap();
  expect(f.store.getUpload(file).isErr()).toBe(true);

  await f.finish();

  expect(turnOf(f, queued.inputId)).toMatchObject({ state: "failed" });
  expect(stateOf(f, next.inputId)).toBe("admitted");
  f.close();
});

test("a message whose file never arrives fails after the messages before it", async () => {
  const f = fixture();
  f.submit("first");
  await pass(f);
  const [large, lost] = [reserve(f), reserve(f)];
  const earlier = f.submit("a large file", "followup", [large]);
  const stalled = f.submit("a lost file", "followup", [lost]);
  await f.finish();
  await pass(f);
  f.uploaded.set(large, 10);

  await pass(f, 10);

  expect(stateOf(f, stalled.inputId)).toBe("uploading");
  expect(f.store.getUpload(lost).unwrap().state).toBe("pending");

  settle(f, large, "ready");
  await pass(f);

  expect(stateOf(f, earlier.inputId)).toBe("admitted");
  expect(stateOf(f, stalled.inputId)).toBe("failed");
  expect(turnOf(f, stalled.inputId)?.position).toBeGreaterThan(
    turnOf(f, earlier.inputId)?.position ?? Number.POSITIVE_INFINITY,
  );
  expect(f.store.claimUpload("owner", lost).isErr()).toBe(true);
  f.close();
});

for (const action of ["remove", "stop"] as const)
  test(`${action} ends the uploads of its message, and no other`, async () => {
    const f = fixture();
    f.submit("first");
    await pass(f);
    const [sent, inField] = [reserve(f), reserve(f)];
    const queued = f.submit("queued", "followup", [sent]);

    if (action === "remove") f.store.removeInput("owner", queued.inputId).unwrap();
    else f.store.cancelRun("owner", f.thread.id).unwrap();

    expect(f.store.getUpload(sent).unwrap().state).toBe("canceled");
    expect(f.store.getUpload(inField).unwrap().state).toBe("pending");
    f.close();
  });

const isPublished = (f: Fixture, id: string) => f.store.getUpload(id).unwrap().published;

function removedWithFile(f: Fixture) {
  const file = reserve(f);
  settle(f, file, "ready");
  const removed = f.submit("queued", "followup", [file]);
  return { file, remove: () => f.store.removeInput("owner", removed.inputId).unwrap() };
}

test("a message that is removed from the queue gives up its files", async () => {
  const f = fixture();
  f.submit("first");
  await pass(f);
  const { file, remove } = removedWithFile(f);
  expect(isPublished(f, file)).toBe(true);
  remove();
  expect(isPublished(f, file)).toBe(false);

  // Its user can send the file again, and remove that message, too.
  const again = f.submit("again", "followup", [file]);
  expect(isPublished(f, file)).toBe(true);
  f.store.removeInput("owner", again.inputId).unwrap();
  expect(isPublished(f, file)).toBe(false);
  f.close();
});

for (const [place, refer] of [
  ["another message", (f, file) => f.submit("also", "followup", [file])],
  [
    "a message of another thread",
    (f, file) => {
      const other = f.store.createThread("owner", { commandId: "other" }).unwrap();
      f.submit("also", "prompt", [file], "owner", other.id);
    },
  ],
  ["a link", (f, file) => f.submit(`see /api/resources/${file}`, "followup")],
  [
    "a send that waits",
    (f, file) =>
      f.store
        .queueSurfaceSend(
          "owner",
          f.thread.id,
          f.request().requestId,
          {
            id: "sent-message",
            role: "assistant",
            parts: [
              {
                type: "data-resource",
                id: file,
                data: { resourceId: file, name: "a", mediaType: "a/b", size: 1, state: "ready" },
              },
            ],
          },
          true,
        )
        .unwrap(),
  ],
] satisfies [string, (f: Fixture, file: string) => unknown][])
  test(`a removed message leaves a file that ${place} refers to`, async () => {
    const f = fixture();
    f.submit("first");
    await pass(f);
    const { file, remove } = removedWithFile(f);
    refer(f, file);

    remove();

    expect(isPublished(f, file)).toBe(true);
    f.close();
  });
