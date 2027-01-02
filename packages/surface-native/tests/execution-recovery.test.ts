import { expect, spyOn, test } from "bun:test";
import { EventPublishTransportFailed, lilacEventTypes } from "@stanley2058/lilac-event-bus";
import { nativeFailure } from "@stanley2058/lilac-native-store/errors";
import { TranscriptStoreSqliteDriverFailure } from "@stanley2058/lilac-transcript/transcript-store";
import { Result } from "better-result";
import { fixture } from "./execution-fixture";

type DeliveryState = "missing" | "owned" | "completed" | "failed" | "cancelled" | "abandoned";

function deliveries() {
  const states = new Map<string, DeliveryState>();
  const f = fixture(undefined, false, (id) => Result.ok(states.get(id) ?? "missing"));
  const deliveryOf = (inputId: string) => f.store.getInput(inputId).unwrap().deliveryId;
  return {
    ...f,
    states,
    deliveryOf,
    set: (inputId: string, state: DeliveryState) => states.set(deliveryOf(inputId), state),
    kick: async () => (await f.execution.kick(f.thread.id)).unwrap(),
    sentTo: (inputId: string) =>
      f.published.filter(
        ({ data }) => data.requestDeliveryId === f.store.getInput(inputId).unwrap().deliveryId,
      ).length,
  };
}

test("maintenance releases a run whose input an earlier build had already ended", async () => {
  const f = deliveries();
  const first = f.submit("first");
  await f.kick();
  f.set(first.inputId, "completed");
  f.store.markInputCompleted(first.inputId).unwrap();
  const next = f.submit("next", "followup");
  expect(f.store.getThreadRecord(f.thread.id).unwrap().activeRunId).toBeDefined();

  (await f.execution.kick()).unwrap();

  expect(f.sentTo(next.inputId)).toBe(1);
  f.close();
});

test("a leftover run is released although no message waits for it", async () => {
  const f = deliveries();
  const first = f.submit("first");
  await f.kick();
  f.store.markInputCompleted(first.inputId).unwrap();

  (await f.execution.kick()).unwrap();

  expect(f.store.getThreadRecord(f.thread.id).unwrap().activeRunId).toBeUndefined();
  f.close();
});

test("an input and its run end together, and the next pass repeats an end that failed", async () => {
  const f = deliveries();
  const first = f.submit("first");
  await f.kick();
  const run = f.request();
  const refused = spyOn(f.store, "setActiveRun").mockReturnValueOnce(
    Result.err(nativeFailure("sqlite", "SQLITE_FULL")),
  );
  expect((await f.execution.runnerLifecycle.settled(run, "completed")).isErr()).toBe(true);
  refused.mockRestore();
  expect(f.store.getInput(first.inputId).unwrap().completedAt).toBeUndefined();

  f.set(first.inputId, "completed");
  await f.kick();

  expect(f.store.getInput(first.inputId).unwrap().completedAt).toBeDefined();
  expect(f.store.getThreadRecord(f.thread.id).unwrap().activeRunId).toBeUndefined();
  f.close();
});

test("the end of an earlier delivery leaves a requeued steer alone", async () => {
  const f = deliveries();
  const first = f.submit("first");
  await f.kick();
  const run = f.request();
  f.set(first.inputId, "owned");
  const steer = f.submit("steer", "steer");
  await f.kick();
  const steered = f.request();
  f.set(steer.inputId, "abandoned");
  (await f.execution.runnerLifecycle.settled(run, "completed")).unwrap();
  expect(f.store.getInput(steer.inputId).unwrap().mode).toBe("followup");

  (await f.execution.runnerLifecycle.settled(steered, "failed")).unwrap();

  expect(f.store.getInput(steer.inputId).unwrap().state).toBe("admitted");
  f.close();
});

test("a pass goes by what a steer has become while it published another", async () => {
  const f = deliveries();
  const first = f.submit("first");
  await f.kick();
  const run = f.request();
  f.set(first.inputId, "owned");
  const steers = ["one", "two"].map((text) => f.submit(text, "steer"));
  await f.kick();
  const second = f.request();
  for (const { inputId } of steers) f.set(inputId, "owned");
  f.states.set(run.requestDeliveryId!, "completed");
  f.store.markInputCompleted(first.inputId).unwrap();
  f.set(steers[0]!.inputId, "abandoned");

  const sent = f.published.length;
  const passing = f.execution.kick(f.thread.id);
  while (f.published.length === sent) await Promise.resolve();
  // The runner refuses the second steer while the pass publishes the first.
  expect(f.execution.runnerLifecycle.validate(second).isErr()).toBe(true);
  f.states.set(second.requestDeliveryId!, "cancelled");
  (await passing).unwrap();

  expect(f.store.getInput(steers[1]!.inputId).unwrap()).toMatchObject({
    mode: "followup",
    state: "queued",
  });
  f.close();
});

test("a steer whose request was never stored becomes a follow-up when its run is over", async () => {
  const f = deliveries();
  const first = f.submit("first");
  await f.kick();
  f.set(first.inputId, "owned");
  const steer = f.submit("steer", "steer");
  await f.kick();
  expect(f.store.getInput(steer.inputId).unwrap().state).toBe("admitted");

  (await f.execution.runnerLifecycle.settled(f.request(0), "completed")).unwrap();

  expect(f.store.getInput(steer.inputId).unwrap()).toMatchObject({
    mode: "followup",
    state: "admitted",
  });
  f.close();
});

test("a missed steer of a former writer fails and lets later messages run", async () => {
  const f = deliveries();
  const share = (grant: "edit" | "read") =>
    f.store.shareThread("owner", { threadId: f.thread.id, userId: "guest", grant }).unwrap();
  share("edit");
  const first = f.submit("first");
  await f.kick();
  f.set(first.inputId, "owned");
  const steer = f.submit("steer", "steer", [], "guest");
  await f.kick();
  f.set(steer.inputId, "abandoned");
  const next = f.submit("next", "followup");
  share("read");

  (await f.execution.runnerLifecycle.settled(f.request(0), "completed")).unwrap();

  const failed = f.store.getInput(steer.inputId).unwrap();
  expect(failed.state).toBe("failed");
  expect(JSON.stringify(f.store.getTurnMessages(failed.turnId!).unwrap())).toContain("steer");
  expect(f.sentTo(next.inputId)).toBe(1);
  f.close();
});

test("a steer that is requeued after a later run stands behind it in the history", async () => {
  const f = deliveries();
  const first = f.submit("first");
  await f.kick();
  f.set(first.inputId, "owned");
  const steer = f.submit("late steer", "steer");
  await f.kick();
  f.set(steer.inputId, "owned");
  await f.finish({ index: 0, answer: "first answer", turnRow: true });
  f.states.set(f.request(0).requestDeliveryId!, "completed");
  const later = f.submit("later prompt");
  await f.kick();
  await f.finish({ answer: "later answer", turnRow: true });
  f.set(later.inputId, "completed");

  f.set(steer.inputId, "abandoned");
  await f.kick();
  await f.finish({ answer: "steer answer", turnRow: true });
  f.set(steer.inputId, "completed");
  f.submit("last");
  await f.kick();

  const history = JSON.stringify(f.sent());
  const places = ["first answer", "later answer", "steer answer"].map((text) =>
    history.indexOf(text),
  );
  expect(places).toEqual(places.toSorted((a, b) => a - b));
  expect(places).not.toContain(-1);
  f.close();
});

test("a clock that was set back hides no earlier turn", async () => {
  const f = deliveries();
  for (const [text, at] of [
    ["first", 9_000],
    ["second", 1_000],
  ] as const) {
    f.setNow(at);
    f.submit(text);
    await f.kick();
    await f.finish({ answer: `answer to ${text}`, turnRow: true });
  }
  f.setNow(1_100);
  f.submit("third");
  await f.kick();
  expect(JSON.stringify(f.sent())).toContain("answer to first");
  f.close();
});

test("a transcript that cannot be read now is a failure to repeat, not a refusal", async () => {
  const f = deliveries();
  f.submit("first");
  await f.kick();
  await f.finish();
  f.submit("second");
  await f.kick();
  const read = spyOn(f.transcripts, "getRequestTranscript").mockReturnValue(
    Result.err(
      new TranscriptStoreSqliteDriverFailure({
        operation: "get-request-transcript",
        message: "disk I/O error",
        code: "SQLITE_IOERR",
      }),
    ),
  );
  expect(f.execution.runnerLifecycle.validate(f.request())).toMatchObject({
    error: { _tag: "NativeStoreFailure", code: "sqlite" },
  });
  read.mockRestore();
  expect(f.execution.runnerLifecycle.validate(f.request()).isOk()).toBe(true);
  f.close();
});

test("one input that cannot be moved on does not stop the others", async () => {
  let unreadable: string | undefined;
  const f = fixture(undefined, false, (id) =>
    id === unreadable ? Result.err(new Error("damaged delivery")) : Result.ok("missing"),
  );
  f.submit("first");
  (await f.execution.kick(f.thread.id)).unwrap();
  const damaged = f.submit("damaged", "steer");
  (await f.execution.kick(f.thread.id)).unwrap();
  unreadable = f.store.getInput(damaged.inputId).unwrap().deliveryId;
  const steer = f.submit("steer", "steer");

  (await f.execution.kick(f.thread.id)).unwrap();

  expect(f.store.getInput(steer.inputId).unwrap().state).toBe("admitted");
  expect(f.warnings.map(({ error }) => error.message)).toContain("damaged delivery");
  f.close();
});

test("a rewind or deletion that cannot finish does not stop the others", async () => {
  const f = fixture();
  const [stuck, other] = ["stuck", "other"].map((commandId) =>
    f.store.createThread("owner", { commandId }).unwrap(),
  );
  for (const { id } of [stuck!, other!])
    f.store.deleteThread("owner", { threadId: id, commandId: `delete-${id}` }).unwrap();
  const isPending = (id: string) => f.store.getThreadRecord(id).unwrap().mutationPending;
  const finish = f.store.finishMutation.bind(f.store);
  const failing = spyOn(f.store, "finishMutation").mockImplementation((id, generation) =>
    id === stuck!.id ? Result.err(nativeFailure("sqlite", "disk full")) : finish(id, generation),
  );

  (await f.execution.recoverMutations()).unwrap();

  expect([stuck!, other!].map(({ id }) => isPending(id))).toEqual([true, false]);
  expect(f.warnings.map(({ error }) => error.message)).toEqual(["disk full"]);

  failing.mockRestore();
  (await f.execution.recoverMutations()).unwrap();
  expect(isPending(stuck!.id)).toBe(false);
  f.close();
});

test("a stop tells the runner which requests it has ended", async () => {
  const f = deliveries();
  const prompt = f.submit("first");
  await f.kick();
  const steer = f.submit("more", "steer");
  await f.kick();
  f.submit("later", "followup");
  await f.kick();

  (await f.execution.cancel("owner", f.thread.id)).unwrap();

  const { requestId } = f.request(0);
  expect(f.stoppedRequests).toEqual([
    { requestId, requestDeliveryId: f.deliveryOf(prompt.inputId) },
    { requestId, requestDeliveryId: f.deliveryOf(steer.inputId) },
  ]);
  f.close();
});

test("a stop after the end of a request does not change how its message ended", async () => {
  const f = deliveries();
  const first = f.submit("first");
  await f.kick();
  f.set(first.inputId, "failed");

  (await f.execution.cancel("owner", f.thread.id)).unwrap();

  expect(f.store.getInput(first.inputId).unwrap().state).toBe("failed");
  expect(f.stoppedRequests).toEqual([]);
  f.close();
});

for (const [outcome, shown, end] of [
  ["cancelled", "complete", "canceled"],
  ["failed", "canceled", "failed"],
] as const)
  test(`a stopped message that shows ${shown} ends as its request, which is ${outcome}`, async () => {
    const f = deliveries();
    const first = f.submit("first");
    await f.kick();
    const run = f.request();
    (await f.execution.cancel("owner", f.thread.id)).unwrap();
    f.store
      .projectTurn(f.thread.id, 0, "terminal", first.turnId!, (slot) =>
        Result.ok({ slot: { ...slot, state: shown }, changes: [] }),
      )
      .unwrap();

    (await f.execution.runnerLifecycle.settled(run, outcome)).unwrap();

    const reply = f.store.sync("owner", f.thread.id).unwrap();
    if (reply.kind !== "window") throw new Error("Expected the window");
    expect(reply.slots.at(-1)).toMatchObject({ kind: "ready", state: end });
    f.close();
  });

test("a message takes the end that its request has already, and gets no other one", async () => {
  const f = deliveries();
  const first = f.submit("first");
  await f.kick();
  const run = f.request();
  f.set(first.inputId, "failed");
  const { rejected } = f.execution.runnerLifecycle;

  (await rejected(run.requestDeliveryId!)).unwrap();
  expect(f.store.getInput(first.inputId).unwrap().state).toBe("failed");

  f.set(first.inputId, "cancelled");
  (await rejected(run.requestDeliveryId!)).unwrap();
  expect(f.store.getInput(first.inputId).unwrap().state).toBe("failed");
  f.close();
});

test("a stop does not wait for a message whose publication hangs", async () => {
  const f = deliveries();
  f.submit("first");
  await f.kick();
  const outage = Promise.withResolvers<void>();
  const hangs = Promise.withResolvers<void>();
  f.waitForPublication(() => {
    hangs.resolve();
    return outage.promise;
  });
  const input = f.submit("more", "steer");
  const publication = f.execution.kick(f.thread.id);
  await hangs.promise;
  const steer = f.request();
  const stopped = Promise.withResolvers<void>();
  f.waitForCancellation(async () => {
    (await f.execution.runnerLifecycle.rejected(steer.requestDeliveryId!)).unwrap();
    stopped.resolve();
  });

  const stop = f.execution.cancel("owner", f.thread.id);
  await stopped.promise;
  outage.resolve();
  (await stop).unwrap();
  (await publication).unwrap();

  expect(f.store.getInput(input.inputId).unwrap().state).toBe("canceled");
  f.close();
});

test("a stop leaves a finished answer finished, and a stopped message is not complete without its answer", async () => {
  for (const isShown of [true, false]) {
    const f = deliveries();
    const first = f.submit("first");
    await f.kick();
    const run = f.request();
    if (isShown)
      f.store
        .projectTurn(f.thread.id, 0, "terminal", first.turnId!, (slot) =>
          Result.ok({ slot: { ...slot, state: "complete" }, changes: [] }),
        )
        .unwrap();
    (await f.execution.cancel("owner", f.thread.id)).unwrap();
    (await f.execution.runnerLifecycle.settled(run, "completed")).unwrap();

    const reply = f.store.sync("owner", f.thread.id).unwrap();
    if (reply.kind !== "window") throw new Error("Expected the window");
    expect(reply.slots.at(-1)).toMatchObject({ state: isShown ? "complete" : "canceled" });
    f.close();
  }
});

test("redelivery cannot mark a completed steer as too late", async () => {
  const f = deliveries();
  const first = f.submit("first");
  await f.kick();
  f.set(first.inputId, "owned");
  const steer = f.submit("steer", "steer");
  await f.kick();
  const redelivery = f.request();
  f.set(steer.inputId, "completed");
  f.set(first.inputId, "completed");
  await f.kick();

  expect(f.store.getInput(steer.inputId).unwrap().completedAt).toBeDefined();
  expect(f.execution.runnerLifecycle.validate(redelivery).isErr()).toBe(true);
  expect(f.store.getInput(steer.inputId).unwrap().state).toBe("admitted");
  f.close();
});

test("a delivery canceled during publication no longer waits for admission", async () => {
  const f = deliveries();
  const first = f.submit("first");
  await f.kick();
  f.set(first.inputId, "owned");
  const steer = f.submit("steer", "steer");
  f.waitForPublication(async () => {
    f.set(steer.inputId, "cancelled");
  });
  f.failPublication(
    new EventPublishTransportFailed({
      eventType: lilacEventTypes.CmdRequestMessage,
      cause: new Error("stopped"),
      message: "outcome ambiguous",
      pending: true,
    }),
  );
  await f.kick();
  expect(f.store.getInput(steer.inputId).unwrap().state).toBe("canceled");
  expect(f.warnings).toEqual([]);
  f.close();
});
