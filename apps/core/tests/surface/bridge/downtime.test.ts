import { expect, test } from "bun:test";
import {
  interactiveExpired,
  runDisruptions,
} from "../../../src/surface/bridge/bus-agent-runner/downtime";
import type { Enqueued } from "../../../src/surface/bridge/bus-agent-runner/session-queue";
import { Result } from "better-result";

const entry: Enqueued = {
  requestId: "original",
  sessionId: "channel",
  requestClient: "discord",
  queue: "prompt",
  messages: [],
  storedMessages: [],
  runPolicy: "normal",
  promptComposedTs: 1000,
};

test("a day without progress ends an interactive request at the cutoff", () => {
  const last = 1234567;
  const cutoff = last + 24 * 60 * 60_000;
  expect(interactiveExpired(last, cutoff - 1)).toBeFalse();
  expect(interactiveExpired(last, cutoff)).toBeTrue();
  expect(interactiveExpired(last, cutoff + 1)).toBeTrue();
});

test("an accepted prompt carries a suspension in the queue through a second dequeue", () => {
  const queued = { ...entry, clockOffset: Date.now() - performance.now() - 60_000 };
  const facts: { key: string; text: string }[] = [];
  const store = {
    recordDisruption: (_session: string, key: string, text: string) => {
      facts.push({ key, text });
      return Result.ok(undefined);
    },
    pendingDisruptions: () => Result.ok(facts),
  };
  runDisruptions(queued, store).observeClock(1000);
  const retried = runDisruptions(queued, store);
  retried.observeClock(1000);
  expect(facts).toHaveLength(1);
  expect(JSON.stringify(retried.decorate([]))).toContain("clock gap of about 60 seconds");
});

test("compaction and a failed attempt cannot consume an interruption", () => {
  const seen: string[] = [];
  const pending = [{ key: "first", text: "check the file" }];
  const notices = runDisruptions(
    { ...entry, resumed: true },
    {
      pendingDisruptions: () => Result.ok(pending.filter((fact) => !seen.includes(fact.key))),
      acknowledgeDisruptions: (_session, keys) => {
        seen.push(...keys);
        return Result.ok(undefined);
      },
    },
  );
  expect(JSON.stringify(notices.decorate([]))).toContain("check the file");
  expect(seen).toBeEmpty();
  const retried = notices.decorate([]);
  expect(JSON.stringify(retried)).toContain("check the file");
  expect(JSON.stringify(retried)).toContain("Core downtime interrupted request original");
  pending.push({ key: "second", text: "check the reply" });
  notices.consumed();
  expect(seen).toEqual(["first"]);
  const continued = JSON.stringify(notices.decorate([]));
  expect(continued).toContain("check the reply");
  expect(continued).not.toContain("check the file");
  expect(continued).not.toContain("Core downtime interrupted request original");
});

test("a continuation sees the original notices in place before later steering input", () => {
  const facts = [{ key: "result", text: "verify the result" }];
  const store = {
    pendingDisruptions: () => Result.ok([...facts]),
    acknowledgeDisruptions: () => {
      facts.length = 0;
      return Result.ok(undefined);
    },
  };
  const interrupted = { ...entry, resumed: true };
  const notices = runDisruptions(interrupted, store);
  const original = notices.initialNotices([]);
  expect(original).toHaveLength(2);
  expect(notices.decorate(original)).toEqual(original);
  expect(notices.decorate([])).toEqual(original);
  notices.consumed();
  const withSteer = [...original, { role: "user" as const, content: "new input" }];
  expect(notices.decorate(withSteer)).toEqual(withSteer);
  expect(notices.decorate([])).toEqual([]);
});

test("a steer preflight cannot acknowledge notices missing from the in-flight request", () => {
  const seen: string[] = [];
  const pending = [{ key: "file", text: "check the file" }];
  const notices = runDisruptions(entry, {
    pendingDisruptions: () => Result.ok(pending.filter((fact) => !seen.includes(fact.key))),
    acknowledgeDisruptions: (_session, keys) => {
      seen.push(...keys);
      return Result.ok(undefined);
    },
  });
  const original = notices.decorate([]);
  notices.requestSent();
  pending.push({ key: "reply", text: "check the reply" });
  expect(notices.decorate(original)).toHaveLength(2);
  notices.consumed();
  expect(seen).toEqual(["file"]);
  // A successor inherits the old input without sending a new request.
  notices.decorate(original);
  notices.consumed();
  expect(seen).toEqual(["file"]);
  expect(JSON.stringify(notices.decorate([]))).toContain("check the reply");
});

test("a second disruption at the same checkpoint has a fresh notice, but a retry does not", () => {
  const resumed = { ...entry, resumed: true };
  const first = runDisruptions(resumed, undefined);
  const firstRequest = first.decorate([]);
  expect(first.decorate(firstRequest)).toEqual(firstRequest);
  first.consumed();
  const second = runDisruptions(resumed, undefined);
  const nextRequest = second.decorate(firstRequest);
  expect(nextRequest).toHaveLength(2);
  expect(nextRequest[1]).not.toEqual(firstRequest[0]);
  expect(second.decorate(nextRequest)).toEqual(nextRequest);
});
