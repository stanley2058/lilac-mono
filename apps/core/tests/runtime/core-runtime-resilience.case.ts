import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createIsolatedRedis,
  withinRedisDeadline,
} from "../../../../packages/event-bus/tests/helpers/isolated-redis";
import { NativeSession, ScriptedModel, prepareCore, startCore } from "../e2e/harness";

const CHILD_ENTRY = path.resolve(import.meta.dir, "../helpers/fixtures/core-runtime-child.ts");
const REPLY = "Full runtime reply.";

test("full runtime readiness, ingress, graceful drain recovery and Redis outage use real services", async () => {
  await using cleanup = new AsyncDisposableStack();
  const redis = await createIsolatedRedis();
  cleanup.defer(() => redis.close());
  const directory = await mkdtemp(path.join(tmpdir(), "lilac-runtime-boot-"));
  cleanup.defer(() => rm(directory, { recursive: true, force: true }));
  const model = new ScriptedModel().start();
  cleanup.defer(() => model.stop());
  const tag = model.script("resilience", () => ({ text: REPLY }));
  const streamRequests = () => model.requests.filter((entry) => entry.request.stream).length;
  const layout = await prepareCore(directory, { modelUrl: model.url });
  const readiness = async () => (await fetch(`${layout.toolUrl}/readyz`)).status;
  const boot = async () => {
    const core = await startCore(layout, redis.url, undefined, CHILD_ENTRY);
    cleanup.defer(() => core.kill());
    await core.ready();
    return core;
  };
  const connect = async () => {
    const session = await NativeSession.open(layout.nativeUrl, { style: "bearer" });
    cleanup.defer(() => session.close());
    return session;
  };
  const expectReply = async (session: NativeSession, threadId: string, label: string) => {
    const [turn] = await session.settled(session.watch(threadId), 1, label);
    expect(turn?.state).toBe("complete");
    expect(turn?.assistant).toContain(REPLY);
  };

  const first = await boot();
  expect(await readiness()).toBe(200);
  const firstSession = await connect();
  const threadId = await firstSession.createThread("Runtime readiness");
  await firstSession.send(threadId, `${tag} Answer now`);
  await expectReply(firstSession, threadId, "first request output");
  expect(streamRequests()).toBe(1);

  const recoveryThreadId = await firstSession.createThread("Recover accepted work");
  const held = model.hold("resilience");
  await firstSession.send(recoveryThreadId, `${tag} Hold this request until the next boot`);
  await withinRedisDeadline(held.reached, "active model request");
  first.child.send("stop-held");
  await first.phase("ingress-stop-held");
  expect(await readiness()).toBe(503);
  first.child.send("continue-stop");
  await first.phase("stopped");
  expect(await first.child.exited).toBe(0);
  expect(first.fatal).toEqual([]);
  await firstSession.close();
  held.release();
  const delivery = new Database(path.join(layout.dataDir, "request-delivery.db"), {
    readonly: true,
  });
  cleanup.defer(() => delivery.close());
  expect(
    delivery
      .query("SELECT count(*) AS count FROM request_delivery_records WHERE state = 'accepted'")
      .get(),
  ).toEqual({ count: 1 });
  const native = new Database(path.join(layout.dataDir, "native-surface.db"));
  cleanup.defer(() => native.close());
  // A crash can leave this: the request ended, and the native store has not recorded that.
  native.run(
    `UPDATE native_records SET data_json = json_remove(data_json, '$.value.completedAt')
       WHERE kind = 'input' AND thread_id = ?`,
    [threadId],
  );
  const completed = native.query<{ completed: number }, [string]>(
    `SELECT count(json_extract(data_json, '$.value.completedAt')) AS completed
       FROM native_records WHERE kind = 'input' AND thread_id = ?`,
  );
  expect(completed.get(threadId)).toEqual({ completed: 0 });

  await boot();
  expect(completed.get(threadId)).toEqual({ completed: 1 });
  await expectReply(await connect(), recoveryThreadId, "recovered request output");
  expect(streamRequests()).toBe(3);
  expect(await readiness()).toBe(200);
  expect(model.unhandled).toEqual([]);

  await redis.stop();
  expect(await readiness()).toBe(503);
}, 60_000);
