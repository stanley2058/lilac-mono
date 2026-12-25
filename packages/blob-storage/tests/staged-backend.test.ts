import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, expect, test } from "bun:test";

import {
  reservationDecisionKey,
  reservationFenceKey,
  reservationKey,
  reservationTransitionKey,
  type BlobBackend,
} from "../src/backend";
import { LocalBlobBackend } from "../src/local-backend";
import { MemoryBlobBackend } from "../src/memory-backend";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function backendPair(kind: "memory" | "local"): Promise<readonly [BlobBackend, BlobBackend]> {
  if (kind === "memory") {
    const backend = new MemoryBlobBackend();
    return [backend, backend];
  }
  const root = await mkdtemp(path.join(tmpdir(), "lilac-staged-backend-"));
  roots.push(root);
  const first = new LocalBlobBackend(root);
  const second = new LocalBlobBackend(root);
  (await first.initialize({ createIfMissing: true })).unwrap();
  (await second.initialize({ createIfMissing: false })).unwrap();
  return [first, second];
}

for (const kind of ["memory", "local"] as const) {
  test(`${kind} staged adoption and expiry have one shared decision winner`, async () => {
    const [first, second] = await backendPair(kind);
    const objectId = `b1_${"a".repeat(32)}`;
    const pending = '{"state":"pending"}\n';
    const staged = '{"state":"staged"}\n';
    const ready = '{"state":"ready"}\n';
    const deleted = '{"state":"deleted"}\n';
    (await first.createReservation(objectId, pending)).unwrap();
    expect((await first.compareAndSwapReservation(objectId, pending, staged)).unwrap()).toBe(true);

    const decisions = await Promise.all([
      first.compareAndSwapReservation(objectId, staged, ready),
      second.compareAndSwapReservation(objectId, staged, deleted),
    ]);
    expect(decisions.map((result) => result.unwrap()).filter(Boolean)).toHaveLength(1);
    const expected = decisions[0]!.unwrap() ? ready : deleted;
    expect((await first.readReservation(objectId)).unwrap()).toBe(expected);
    expect((await second.readReservation(objectId)).unwrap()).toBe(expected);
    expect((await second.compareAndSwapReservation(objectId, staged, ready)).unwrap()).toBe(false);
    expect((await first.compareAndSwapReservation(objectId, staged, deleted)).unwrap()).toBe(false);
  });

  test(`${kind} adopted reservations can still be fenced by explicit deletion`, async () => {
    const [first, second] = await backendPair(kind);
    const objectId = `b1_${"b".repeat(32)}`;
    const pending = '{"state":"pending"}\n';
    const staged = '{"state":"staged"}\n';
    const ready = '{"state":"ready"}\n';
    const deleted = '{"state":"deleted"}\n';
    (await first.createReservation(objectId, pending)).unwrap();
    expect((await first.compareAndSwapReservation(objectId, pending, staged)).unwrap()).toBe(true);
    expect((await first.compareAndSwapReservation(objectId, staged, ready)).unwrap()).toBe(true);
    expect((await second.compareAndSwapReservation(objectId, ready, deleted)).unwrap()).toBe(true);
    expect((await first.readReservation(objectId)).unwrap()).toBe(deleted);
    expect((await second.compareAndSwapReservation(objectId, staged, ready)).unwrap()).toBe(false);
  });
}

for (const kind of ["memory", "local"] as const) {
  test(`${kind} a delayed staged adopter cannot recreate a deleted reservation`, async () => {
    const [first, second] = await backendPair(kind);
    const objectId = `b1_${"c".repeat(32)}`;
    const pending = '{"state":"pending"}\n';
    const staged = '{"state":"staged"}\n';
    const ready = '{"state":"ready"}\n';
    const deleted = '{"state":"deleted"}\n';
    (await first.createReservation(objectId, pending)).unwrap();
    expect((await first.compareAndSwapReservation(objectId, pending, staged)).unwrap()).toBe(true);
    const observed = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const readReservation = first.readReservation.bind(first);
    let pause = true;
    first.readReservation = async (id) => {
      const result = await readReservation(id);
      if (pause) {
        pause = false;
        observed.resolve();
        await resume.promise;
      }
      return result;
    };

    const adopting = first.compareAndSwapReservation(objectId, staged, ready);
    await observed.promise;
    expect((await second.compareAndSwapReservation(objectId, staged, deleted)).unwrap()).toBe(true);
    (
      await second.deleteKeys([
        reservationKey(objectId),
        reservationFenceKey(objectId),
        reservationDecisionKey(objectId),
        reservationTransitionKey(objectId),
      ])
    ).unwrap();
    resume.resolve();

    expect((await adopting).unwrap()).toBe(false);
    expect((await second.readReservation(objectId)).unwrap()).toBeNull();
    expect((await second.deleteKeys([reservationDecisionKey(objectId)])).unwrap()).toBe(0);
  });
}

for (const kind of ["memory", "local"] as const) {
  test(`${kind} expiry pages advance past retained entries and wrap for retries`, async () => {
    const [adapter] = await backendPair(kind);
    const first = `b1_${"a".repeat(32)}`;
    const second = `b1_${"b".repeat(32)}`;
    const third = `b1_${"c".repeat(32)}`;
    const future = `b1_${"d".repeat(32)}`;
    (await adapter.createReservation(second, '{"state":"deleted"}\n', 1)).unwrap();
    (await adapter.createReservation(third, '{"state":"deleted"}\n', 2)).unwrap();
    (await adapter.createReservation(first, '{"state":"deleted"}\n', 1)).unwrap();
    (await adapter.createReservation(future, '{"state":"pending"}\n', 10)).unwrap();

    expect((await adapter.listExpiredReservationIds(2, 1)).unwrap()).toEqual({
      ids: [first],
      remaining: true,
    });
    expect((await adapter.listExpiredReservationIds(2, 1)).unwrap()).toEqual({
      ids: [second],
      remaining: true,
    });
    expect((await adapter.listExpiredReservationIds(2, 1)).unwrap()).toEqual({
      ids: [third],
      remaining: false,
    });
    expect((await adapter.listExpiredReservationIds(2, 1)).unwrap()).toEqual({
      ids: [first],
      remaining: true,
    });
  });
}
