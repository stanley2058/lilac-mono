import { expect, spyOn, test } from "bun:test";
import { Result } from "better-result";
import {
  EventPublishTransportFailed,
  lilacEventTypes,
  type NativeOutputEvent,
} from "@stanley2058/lilac-event-bus";
import { createNativeOutputPublisher } from "@stanley2058/lilac-surface-native/output";
import {
  RequestDeliverySqliteFailure,
  SqliteRequestDeliveryStore,
} from "@stanley2058/lilac-request-delivery";
import { MockLanguageModelV4 } from "ai/test";
import {
  createNativeIntegrationFixture,
  nativeFixtureTextResponse,
  nativePrompt,
  turnSettled,
} from "./integration-fixture";

test("a single output publication failure reaches runtime supervision and preserves recovery ownership", async () => {
  const started = Promise.withResolvers<void>();
  const fixture = await createNativeIntegrationFixture({
    realBus: true,
    model: new MockLanguageModelV4({
      modelId: "output-failure",
      doStream: async () => {
        started.resolve();
        return nativeFixtureTextResponse("Synthetic response");
      },
    }),
  });
  const publish = fixture.bus.publish.bind(fixture.bus);
  let failures = 0;
  fixture.bus.publish = async (type, data, options) => {
    if (type === "evt.native.output" && failures++ === 0)
      return Result.err(
        new EventPublishTransportFailed({
          eventType: type,
          cause: new Error("Synthetic outage"),
          message: "Synthetic outage",
        }),
      );
    return publish(type, data, options);
  };
  try {
    const { client } = fixture.connect();
    const thread = await client.threads.create({
      commandId: crypto.randomUUID(),
      title: "Output failure",
    });
    const receipt = await client.inputs.submit(nativePrompt(thread.id, "Synthetic prompt"));
    await started.promise;
    await fixture.runner.waitForIdle();
    expect(fixture.fatalErrors).toHaveLength(1);
    expect(fixture.fatalErrors[0]?.message).toBe("Native output publication failed");
    expect(fixture.store.getInput(receipt.inputId).unwrap().state).toBe("admitted");
    expect(fixture.store.getThreadRecord(thread.id).unwrap().activeRunId).toBeDefined();
    expect(fixture.runner.getActiveLevel1Work()).toHaveLength(0);
  } finally {
    await fixture.close();
  }
});

test("a stop leaves a run whose output Redis refuses to the next start, and goes on", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const fixture = await createNativeIntegrationFixture({
    realBus: true,
    model: new MockLanguageModelV4({
      modelId: "refused-output",
      doStream: async () => {
        started.resolve();
        await release.promise;
        return nativeFixtureTextResponse("Synthetic response");
      },
    }),
  });
  const publish = fixture.bus.publish.bind(fixture.bus);
  let refused = 0;
  try {
    const { client } = fixture.connect();
    const thread = await client.threads.create({
      commandId: crypto.randomUUID(),
      title: "Refused output",
    });
    const receipt = await client.inputs.submit(nativePrompt(thread.id, "Synthetic prompt"));
    await started.promise;
    fixture.bus.publish = async (type, data, options) => {
      if (type !== "evt.native.output") return publish(type, data, options);
      refused += 1;
      return Result.err(
        new EventPublishTransportFailed({
          eventType: type,
          cause: new Error("Synthetic outage"),
          message: "Synthetic outage",
        }),
      );
    };
    await fixture.runtime.stopIngress();
    release.resolve();
    await fixture.runner.waitForIdle();
    expect(refused).toBeGreaterThan(0);
    expect(fixture.fatalErrors).toEqual([]);
    expect(fixture.store.getInput(receipt.inputId).unwrap().state).toBe("admitted");
  } finally {
    release.resolve();
    await fixture.close();
  }
});

test("late output of an older attempt changes nothing, and a new attempt resets a turn that was not stopped", async () => {
  const fixture = await createNativeIntegrationFixture({
    model: new MockLanguageModelV4({
      doStream: async () => nativeFixtureTextResponse("First answer"),
    }),
  });
  try {
    const { client } = fixture.connect();
    const thread = await client.threads.create({
      commandId: crypto.randomUUID(),
      title: "Late output",
    });
    const input = await client.inputs.submit(nativePrompt(thread.id, "Synthetic prompt"));
    await turnSettled(fixture.store, thread.id, input.turnId);
    const { requestId } = fixture.store.getInput(input.inputId).unwrap();

    const attempt = () => {
      const { attemptId, previousAttemptId, turnId, generation } = fixture.store
        .beginOutputAttempt(requestId)
        .unwrap();
      const events: NativeOutputEvent[] = [];
      const publisher = createNativeOutputPublisher({
        threadId: thread.id,
        turnId,
        generation,
        requestId,
        attemptId,
        previousAttemptId,
        mode: "complete",
        publish: async (event) => {
          events.push(event);
          return Result.ok(undefined);
        },
      });
      const say = (text: string) => {
        publisher.textStart({ partId: text, stepId: text });
        publisher.textDelta(text, text);
        publisher.stepEnd("stop");
      };
      const deliver = async () => {
        await publisher.captureBarrier();
        for (const event of events.splice(0))
          (await fixture.bus.publish(lilacEventTypes.EvtNativeOutput, event)).unwrap();
      };
      return { publisher, say, deliver };
    };
    const shown = () => {
      const reply = fixture.store.sync("owner", thread.id).unwrap();
      const slot = reply.kind === "window" ? reply.slots.at(-1) : undefined;
      if (slot?.kind !== "ready") throw new Error("Expected the turn");
      return {
        state: slot.state,
        text: slot.messages
          .filter((message) => message.role === "assistant")
          .flatMap((message) => message.parts)
          .flatMap((part) => (part.type === "text" ? [part.text] : [])),
        revision: reply.checkpoint.projectionRevision,
      };
    };

    const crashed = attempt();
    crashed.publisher.reset(crypto.randomUUID());
    crashed.say("Lost answer");
    const second = attempt();
    second.say("Discarded try");
    second.publisher.reset(crypto.randomUUID());
    second.say("Second answer");
    await second.publisher.terminal("complete");
    await second.deliver();
    const settled = shown();
    expect(settled).toMatchObject({ state: "complete", text: ["Second answer"] });

    await crashed.deliver();
    expect(shown()).toEqual(settled);

    const third = attempt();
    await third.deliver();
    expect(shown()).toMatchObject({ state: "running", text: [] });
    third.say("Third answer");
    await third.publisher.terminal("complete");
    await third.deliver();
    expect(shown()).toMatchObject({ state: "complete", text: ["Third answer"] });

    const stopped = attempt();
    fixture.store.settleInput(input.inputId, "canceled").unwrap();
    await stopped.deliver();
    expect(shown()).toMatchObject({ state: "canceled", text: [] });
    expect(fixture.fatalErrors).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("an answer that arrives after its request was cancelled does not complete the message", async () => {
  const started = Promise.withResolvers<void>();
  const fixture = await createNativeIntegrationFixture({
    model: new MockLanguageModelV4({
      doStream: async ({ abortSignal }) => {
        started.resolve();
        const aborted = Promise.withResolvers<never>();
        abortSignal?.addEventListener("abort", () => aborted.reject(abortSignal.reason));
        return aborted.promise;
      },
    }),
  });
  try {
    const { client } = fixture.connect();
    const thread = await client.threads.create({
      commandId: crypto.randomUUID(),
      title: "Late answer",
    });
    const input = await client.inputs.submit(nativePrompt(thread.id, "Synthetic prompt"));
    await started.promise;
    await client.runs.cancel({
      threadId: thread.id,
      commandId: crypto.randomUUID(),
      historyGeneration: 0,
    });
    await fixture.runner.waitForIdle();
    const { requestId, attemptId } = fixture.store.getInput(input.inputId).unwrap();

    (
      await fixture.bus.publish(lilacEventTypes.EvtNativeOutput, {
        threadId: thread.id,
        turnId: input.turnId!,
        generation: 0,
        requestId,
        attemptId: attemptId!,
        eventId: crypto.randomUUID(),
        sequence: 1,
        ordinal: 1,
        occurredAt: Date.now(),
        payload: { type: "terminal", state: "complete" },
      })
    ).unwrap();

    const reply = fixture.store.sync("owner", thread.id).unwrap();
    if (reply.kind !== "window") throw new Error("Expected the window");
    expect(reply.slots.at(-1)).toMatchObject({ kind: "ready", state: "canceled" });
    expect(fixture.fatalErrors).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("the end of an answer waits while the end of its request cannot be read", async () => {
  const fixture = await createNativeIntegrationFixture({
    model: new MockLanguageModelV4({
      doStream: async () => nativeFixtureTextResponse("Synthetic response"),
    }),
  });
  try {
    const { client } = fixture.connect();
    const thread = await client.threads.create({
      commandId: crypto.randomUUID(),
      title: "Full disk",
    });
    const input = await client.inputs.submit(nativePrompt(thread.id, "Synthetic prompt"));
    await turnSettled(fixture.store, thread.id, input.turnId);
    await fixture.runner.waitForIdle();
    const { requestId, attemptId } = fixture.store.getInput(input.inputId).unwrap();

    let reads = 0;
    const readState = SqliteRequestDeliveryStore.prototype.state;
    using _sleep = spyOn(Bun, "sleep").mockImplementation(async () => undefined);
    using _state = spyOn(SqliteRequestDeliveryStore.prototype, "state").mockImplementation(
      function (this: SqliteRequestDeliveryStore<unknown, unknown, unknown>, id) {
        reads += 1;
        if (reads > 20) return readState.call(this, id);
        return Result.err(
          new RequestDeliverySqliteFailure({ code: "SQLITE_FULL", message: "database is full" }),
        );
      },
    );
    const published = await fixture.bus.publish(lilacEventTypes.EvtNativeOutput, {
      threadId: thread.id,
      turnId: input.turnId!,
      generation: 0,
      requestId,
      attemptId: attemptId!,
      eventId: crypto.randomUUID(),
      sequence: 100,
      ordinal: 100,
      occurredAt: Date.now(),
      payload: { type: "terminal", state: "complete" },
    });

    expect(published.isOk()).toBe(true);
    expect(reads).toBe(21);
    expect(fixture.fatalErrors).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("output that can never be applied is not tried again and does not stop the output after it", async () => {
  const fixture = await createNativeIntegrationFixture({
    model: new MockLanguageModelV4({
      doStream: async () => nativeFixtureTextResponse("Synthetic response"),
    }),
  });
  try {
    const { client } = fixture.connect();
    const create = () =>
      client.threads.create({ commandId: crypto.randomUUID(), title: "Output failure" });
    const thread = await create();
    const other = await create();
    const input = await client.inputs.submit(nativePrompt(thread.id, "Synthetic prompt"));
    await turnSettled(fixture.store, thread.id, input.turnId);

    let attempts = 0;
    const projectTurn = fixture.store.projectTurn.bind(fixture.store);
    fixture.store.projectTurn = (...args) => {
      attempts += 1;
      return projectTurn(...args);
    };
    for (const target of [
      { threadId: thread.id, turnId: "missing" },
      { threadId: other.id, turnId: input.turnId! },
    ])
      (
        await fixture.bus.publish(lilacEventTypes.EvtNativeOutput, {
          ...target,
          generation: 0,
          requestId: "synthetic",
          attemptId: "attempt",
          eventId: crypto.randomUUID(),
          sequence: 1,
          ordinal: 1,
          occurredAt: Date.now(),
          payload: { type: "terminal", state: "complete" },
        })
      ).unwrap();
    expect(attempts).toBe(2);

    const next = await client.inputs.submit(nativePrompt(thread.id, "Synthetic prompt"));
    await turnSettled(fixture.store, thread.id, next.turnId);
    expect(fixture.fatalErrors).toEqual([]);
  } finally {
    await fixture.close();
  }
});
