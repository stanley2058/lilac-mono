import { afterAll, beforeAll, describe, expect, jest, test } from "bun:test";

import { MemoryBlobBackend } from "../src/memory-backend";
import { withDeadline } from "../src/s3-backend";
import { SupervisedBlobStore } from "../src/store";
import { WorkingDeadline } from "../src/working-deadline";
import { controlledStream } from "./helpers/results";

const LIMIT_MS = 200;

/** Blocks the process for longer than the limit. Bun then runs the timers before it takes the answer of a server. */
function standStill(onAnswer: () => void): void {
  void fetch(server.url).then(onAnswer);
  // test-wait-justification: the standstill of the process is what the test is about
  Bun.sleepSync(2 * LIMIT_MS);
}

let server: Bun.Server<undefined>;
beforeAll(() => {
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
});
afterAll(() => server.stop(true));

describe("a limit on the time in which the process can work", () => {
  test("ends after that time, and not before", async () => {
    jest.useFakeTimers({ now: 0 });
    try {
      using deadline = new WorkingDeadline(60_000);
      let endedAt: number | undefined;
      void deadline.ended.then(() => {
        endedAt = Date.now();
      });
      for (let second = 1; second <= 61; second += 1) {
        jest.advanceTimersByTime(1_000);
        await Promise.resolve();
        expect(deadline.hasEnded).toBe(second >= 60);
      }
      expect(endedAt).toBe(60_000);
    } finally {
      jest.useRealTimers();
    }
  });

  test("gives what came during a standstill the first turn", async () => {
    using deadline = new WorkingDeadline(LIMIT_MS);
    const arrived = Promise.withResolvers<string>();
    standStill(() => arrived.resolve("arrived"));
    expect(await Promise.race([arrived.promise, deadline.ended])).toBe("arrived");
    await deadline.ended;
    expect(deadline.hasEnded).toBe(true);
  });

  test("has ended from the start when there is no time", () => {
    using deadline = new WorkingDeadline(0);
    expect(deadline.hasEnded).toBe(true);
  });
});

describe("a store that stands still while an upload ends", () => {
  test.each(["durable", "staged"])("resolves the %s upload", async (kind) => {
    const store = new SupervisedBlobStore(new MemoryBlobBackend());
    const source = controlledStream();
    const starting =
      kind === "durable"
        ? store.startUpload({ source: source.stream, retention: { kind: "durable" } })
        : store.startStagedUpload({
            source: source.stream,
            stagingExpiresAt: Date.now() + 60_000,
          });
    const upload = (await starting).unwrap();
    const resolving = store.resolve(upload.handle, { timeoutMs: LIMIT_MS });
    standStill(() => {
      source.enqueue(new Uint8Array([1, 2, 3]));
      source.close();
    });
    const ref = (await upload.completion).unwrap();
    if (kind === "staged") (await store.adopt(upload.handle)).unwrap();
    expect((await resolving).unwrap()).toEqual(ref);
  });
});

describe("a request to S3", () => {
  test("has its answer that came during a standstill", async () => {
    const answered = Promise.withResolvers<string>();
    const request = withDeadline(answered.promise, LIMIT_MS);
    standStill(() => answered.resolve("answered"));
    expect(await request).toBe("answered");
  });
});
