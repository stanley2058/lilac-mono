import { expect, spyOn, test } from "bun:test";
import { MockLanguageModelV4 } from "ai/test";
import { Result } from "better-result";
import { EventPublishTransportFailed, lilacEventTypes } from "@stanley2058/lilac-event-bus";
import { nativeFailure } from "@stanley2058/lilac-native-store/errors";
import {
  completed,
  createNativeIntegrationFixture,
  nativeFixtureTextResponse,
  nativePrompt,
} from "./integration-fixture";

async function threadWithActiveRun() {
  const started = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const fixture = await createNativeIntegrationFixture({
    model: new MockLanguageModelV4({
      modelId: "admission-failure",
      doStream: async () => {
        started.resolve();
        await answer.promise;
        return nativeFixtureTextResponse("Synthetic response");
      },
    }),
  });
  const { client } = fixture.connect();
  const thread = await client.threads.create({ commandId: crypto.randomUUID(), title: "Queue" });
  const active = await client.inputs.submit(nativePrompt(thread.id, "first"));
  await started.promise;
  return { fixture, client, thread, active, answer: answer.resolve };
}

function failNextRequest(bus: Awaited<ReturnType<typeof threadWithActiveRun>>["fixture"]["bus"]) {
  const publish = bus.publish.bind(bus);
  const failed = Promise.withResolvers<void>();
  bus.publish = async (type, data, options) => {
    if (type !== lilacEventTypes.CmdRequestMessage) return publish(type, data, options);
    bus.publish = publish;
    failed.resolve();
    return Result.err(
      new EventPublishTransportFailed({
        eventType: type,
        cause: new Error("Synthetic outage"),
        message: "Synthetic outage",
      }),
    );
  };
  return failed.promise;
}

test("maintenance publishes a queued message again, and the thread goes on", async () => {
  const { fixture, client, thread, active, answer } = await threadWithActiveRun();
  try {
    const queued = await client.inputs.submit(nativePrompt(thread.id, "second", "followup"));
    const failed = failNextRequest(fixture.bus);
    answer();
    await failed;
    await completed(fixture.store, active.inputId);
    await fixture.runner.waitForIdle();
    expect(fixture.store.getInput(queued.inputId).unwrap().completedAt).toBeUndefined();

    (await fixture.runtime.maintain()).unwrap();
    await completed(fixture.store, queued.inputId);
    const later = await client.inputs.submit(nativePrompt(thread.id, "third"));
    await completed(fixture.store, later.inputId);
    expect(fixture.fatalErrors).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("Stop ends a queued message that could not be published", async () => {
  const { fixture, client, thread, active, answer } = await threadWithActiveRun();
  try {
    const queued = await client.inputs.submit(nativePrompt(thread.id, "second", "followup"));
    const failed = failNextRequest(fixture.bus);
    answer();
    await failed;
    await completed(fixture.store, active.inputId);

    await client.runs.cancel({
      threadId: thread.id,
      commandId: crypto.randomUUID(),
      historyGeneration: 0,
    });
    expect(fixture.store.getInput(queued.inputId).unwrap().state).toBe("canceled");
    expect(fixture.store.getThreadRecord(thread.id).unwrap().activeRunId).toBeUndefined();
    const later = await client.inputs.submit(nativePrompt(thread.id, "third"));
    await completed(fixture.store, later.inputId);
  } finally {
    await fixture.close();
  }
});

test("a run whose end could not be stored does not keep its session", async () => {
  const { fixture, client, thread, active, answer } = await threadWithActiveRun();
  try {
    const refused = Promise.withResolvers<void>();
    const complete = spyOn(fixture.store, "markInputCompleted").mockImplementationOnce(() => {
      refused.resolve();
      return Result.err(nativeFailure("sqlite", "SQLITE_BUSY"));
    });
    answer();
    await refused.promise;
    complete.mockRestore();
    await fixture.runner.waitForIdle();
    expect(fixture.runner.isSessionBusy(`native:${thread.id}`)).toBe(false);

    (await fixture.runtime.maintain()).unwrap();
    await completed(fixture.store, active.inputId);
    const later = await client.inputs.submit(nativePrompt(thread.id, "second"));
    await completed(fixture.store, later.inputId);
  } finally {
    await fixture.close();
  }
});
