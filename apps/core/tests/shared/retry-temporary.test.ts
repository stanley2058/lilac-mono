import { expect, it, spyOn } from "bun:test";
import { Result } from "better-result";

import { RetryBudget, retryTemporary } from "../../src/shared/retry-temporary";
import { instantClock } from "./instant-clock";

const failure = new Error("busy");

it("waits longer after each failure and stops at the limit", async () => {
  const clock = instantClock();
  let attempts = 0;

  const result = await retryTemporary(
    new RetryBudget(clock, 30_000),
    async () => {
      attempts += 1;
      return Result.err(failure);
    },
    () => 0,
  );

  expect(result.isErr()).toBe(true);
  expect(clock.waits).toEqual([1_000, 2_000, 4_000, 8_000, 15_000]);
  expect(attempts).toBe(6);
});

it("waits as long as the service asks for", async () => {
  const clock = instantClock();
  const results = [Result.err(failure), Result.ok("done")];

  const result = await retryTemporary(
    new RetryBudget(clock),
    async () => results.shift()!,
    () => 60_000,
  );

  expect(result.isOk()).toBe(true);
  expect(clock.waits).toEqual([60_000]);
});

it("gives up at once when the service asks for more time than the limit", async () => {
  const clock = instantClock();

  await retryTemporary(
    new RetryBudget(clock),
    async () => Result.err(failure),
    () => 60 * 60 * 1_000,
  );

  expect(clock.waits).toEqual([]);
});

it("ends a wait when the budget is cancelled, and starts no further attempt", async () => {
  const waiting = Promise.withResolvers<void>();
  const budget = new RetryBudget({
    now: () => 0,
    sleep: () => {
      waiting.resolve();
      return new Promise(() => {});
    },
  });
  let attempts = 0;
  const retried = retryTemporary(
    budget,
    async () => {
      attempts += 1;
      return Result.err(failure);
    },
    () => 0,
  );

  await waiting.promise;
  budget.cancel();

  expect((await retried).isErr()).toBe(true);
  expect(attempts).toBe(1);
  expect(await budget.wait(0)).toBe(false);
});

it("gives a fork a limit of its own, and cancels it too", async () => {
  const clock = instantClock();
  const budget = new RetryBudget(clock);

  expect(await budget.wait(100_000)).toBe(true);
  expect(await budget.wait(100_000)).toBe(false);
  const fork = budget.fork();
  expect(await fork.wait(100_000)).toBe(true);
  budget.cancel();
  expect(await fork.wait(0)).toBe(false);
});

it("leaves no listener behind after a wait", async () => {
  const cancellation = new AbortController();
  const added = spyOn(cancellation.signal, "addEventListener");
  const removed = spyOn(cancellation.signal, "removeEventListener");
  const budget = new RetryBudget(instantClock(), 30_000, cancellation);

  expect(await budget.wait(0)).toBe(true);
  expect(await budget.fork().wait(0)).toBe(true);
  const broken = { now: Date.now, sleep: () => Promise.reject(new Error("The clock stopped")) };
  await expect(new RetryBudget(broken, 30_000, cancellation).wait(0)).rejects.toThrow("stopped");

  const listeners = added.mock.calls.map(([, listener]) => listener);
  expect(listeners).toHaveLength(3);
  expect(removed.mock.calls.map(([, listener]) => listener)).toEqual(listeners);
});

it("does not repeat a permanent failure", async () => {
  const clock = instantClock();

  await retryTemporary(
    new RetryBudget(clock),
    async () => Result.err(failure),
    () => null,
  );

  expect(clock.waits).toEqual([]);
});
