import { expect, test } from "bun:test";
import { fixture } from "./execution-fixture";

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

async function pass(f: Fixture) {
  (await f.execution.kick()).unwrap();
}

const stateOf = (f: Fixture, inputId: string) => f.store.getInput(inputId).unwrap().state;
const turnOf = (f: Fixture, inputId: string) => {
  const { turnId } = f.store.getInput(inputId).unwrap();
  const reply = f.store.sync("owner", f.thread.id).unwrap();
  const slots = reply.kind === "window" ? reply.slots : [];
  return slots.find((slot) => slot.kind === "ready" && slot.turnId === turnId);
};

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
