import { expect, test } from "bun:test";
import type { ClientEvent } from "@stanley2058/lilac-client";
import { createSessionRenewal, watchSessionRenewal } from "../src/session-renewal";

const HOUR = 60 * 60_000;

test("a session renews at most hourly, and concurrent requests share one renewal", async () => {
  let clock = 0;
  let calls = 0;
  const renew = createSessionRenewal(
    async () => {
      calls++;
      return true;
    },
    () => clock,
  );
  await Promise.all([renew(), renew()]);
  await renew();
  expect(calls).toBe(1);
  clock += HOUR;
  await renew();
  expect(calls).toBe(2);
});

test("a failed or rejected renewal is retried on the next request", async () => {
  const outcomes = [
    () => Promise.reject(new Error("Offline")),
    async () => false,
    async () => true,
  ];
  let calls = 0;
  const renew = createSessionRenewal(
    () => outcomes[calls++]!(),
    () => 0,
  );
  for (let attempt = 0; attempt < 4; attempt++) await renew();
  expect(calls).toBe(3);
});

test("opening, focusing and reconnecting request a renewal until cleanup", () => {
  const listeners = new Set<(event: ClientEvent) => void>();
  const events = new EventTarget();
  let requests = 0;
  const stop = watchSessionRenewal(
    {
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    async () => {
      requests++;
    },
    events,
  );
  const emit = (state: "online" | "offline") => {
    for (const listener of listeners) listener({ kind: "connection", state });
  };
  expect(requests).toBe(1);
  events.dispatchEvent(new Event("focus"));
  emit("offline");
  emit("online");
  expect(requests).toBe(3);
  stop();
  events.dispatchEvent(new Event("focus"));
  emit("online");
  expect(requests).toBe(3);
});
