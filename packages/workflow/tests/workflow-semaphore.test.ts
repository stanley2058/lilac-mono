import { expect, it } from "bun:test";

import { Semaphore } from "../src/workflow-semaphore";

it("starts nothing new before the reserved work fits the limit", async () => {
  const semaphore = new Semaphore(1, ["first", "second"]);
  const started: string[] = [];
  const work = (name: string) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const done = semaphore.use(() => {
      started.push(name);
      return promise;
    }, name);
    return { finish: () => (resolve(), done) };
  };
  const other = work("other");
  const first = work("first");
  const second = work("second");
  await first.finish();
  expect(started).toEqual(["first", "second"]);
  await second.finish();
  await other.finish();
  expect(started).toEqual(["first", "second", "other"]);
});
