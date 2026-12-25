import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { Result, type Result as ResultType } from "better-result";
import { ComputerLifecycle } from "../src/lifecycle";
import { RunnerStore } from "../src/store";
import {
  decodeConfig,
  failure,
  storageFailure,
  type GatewayConfig,
  type GatewayFailure,
  type RunnerRecord,
  type RunnerReply,
  type RunnerRequest,
} from "../src/contracts";
import type { Container, RunnerDocker } from "../src/docker";

const sessionA = "a".repeat(64);
const sessionB = "b".repeat(64);
const config: GatewayConfig = {
  bearer: "test-only",
  bindAddress: "127.0.0.1",
  renderedHost: "https://vnc.example.com",
  portStart: 17000,
  portEnd: 17001,
  image: "test",
  database: ":memory:",
  seccomp: "test",
  owner: "test",
};

class Docker implements RunnerDocker {
  containers: Container[] = [];
  runtimes = new Map<string, string>();
  starts = 0;
  failList = false;
  failRemove = false;
  dead = new Set<string>();
  occupied = new Set<number>();
  execution: (() => Promise<ResultType<RunnerReply, GatewayFailure>>) | undefined;
  async inspect(id: string) {
    return this.failList
      ? Result.err(failure("unavailable", "Docker unavailable"))
      : Result.ok(this.containers.find((item) => item.id === id));
  }
  async list() {
    return this.failList
      ? Result.err(failure("unavailable", "Docker unavailable"))
      : Result.ok([...this.containers]);
  }
  async create(record: RunnerRecord) {
    const id = String(this.starts + this.containers.length + 1).padStart(64, "0");
    this.containers.push({
      id,
      generation: record.generation,
      session: record.session,
      running: false,
      port: record.port,
      bindAddress: config.bindAddress,
    });
    this.runtimes.set(id, randomUUID());
    return Result.ok(id);
  }
  async start(id: string) {
    this.starts++;
    const container = this.containers.find((item) => item.id === id)!;
    if (this.occupied.has(container.port!)) return Result.err(failure("binding", "Occupied"));
    container.running = true;
    return Result.ok(undefined);
  }
  async remove(id: string) {
    if (this.failRemove) return Result.err(failure("unavailable", "Removal failed"));
    this.containers = this.containers.filter((item) => item.id !== id);
    return Result.ok(undefined);
  }
  async call(id: string, request: RunnerRequest): Promise<ResultType<RunnerReply, GatewayFailure>> {
    if (this.dead.has(id)) return Result.err(failure("unavailable", "Runtime missing"));
    if (request.operation === "execute" && this.execution) return this.execution();
    return Result.ok({
      ok: true,
      generation: this.runtimes.get(id)!,
      ...(request.operation === "execute"
        ? { content: [{ type: "text", text: "done" }], isError: false }
        : {}),
    });
  }
}

const stores: RunnerStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

async function setup() {
  const store = RunnerStore.open(":memory:").unwrap();
  stores.push(store);
  const docker = new Docker();
  let time = 100000;
  const lifecycle = new ComputerLifecycle(store, docker, config, () => time);
  (await lifecycle.reconcile()).unwrap();
  return {
    store,
    docker,
    lifecycle,
    advance: (ms: number) => {
      time += ms;
    },
    now: () => time,
  };
}

describe("computer lifecycle", () => {
  test("provision is serialized and preserves credentials, while sessions remain separate", async () => {
    const { lifecycle, docker, advance } = await setup();
    const [a, again] = await Promise.all([
      lifecycle.provision(sessionA),
      lifecycle.provision(sessionA),
    ]);
    expect(a.unwrap().created).toBe(true);
    expect(again.unwrap().created).toBe(false);
    expect(a.unwrap().viewer_password).toBe(again.unwrap().viewer_password);
    expect(a.unwrap().generation).toBe(again.unwrap().generation);
    advance(1000);
    const refreshed = (await lifecycle.provision(sessionA, 20)).unwrap();
    expect(refreshed.idle_timeout_seconds).toBe(20);
    expect((await lifecycle.provision(sessionA)).unwrap().idle_timeout_seconds).toBe(20);
    const b = (await lifecycle.provision(sessionB)).unwrap();
    expect(b.viewer_url).not.toBe(a.unwrap().viewer_url);
    expect(b.viewer_password).not.toBe(a.unwrap().viewer_password);
    expect(docker.starts).toBe(2);
    expect((await lifecycle.provision("c".repeat(64))).isErr()).toBe(true);
  });

  test("binding conflicts try other allowed ports and release failed reservations", async () => {
    const { lifecycle, docker, store } = await setup();
    docker.occupied.add(17000);
    const result = (await lifecycle.provision(sessionA)).unwrap();
    expect(result.viewer_url).toContain(":17001/");
    expect(store.list().unwrap()).toHaveLength(1);
    expect(docker.containers).toHaveLength(1);
  });

  test("termination is durable before Docker removal, idempotent, and rotates reused-port credentials", async () => {
    const { lifecycle, docker, store } = await setup();
    const first = (await lifecycle.provision(sessionA)).unwrap();
    docker.failRemove = true;
    expect((await lifecycle.terminate(sessionA)).isErr()).toBe(true);
    expect(store.list().unwrap()[0]!.state).toBe("terminating");
    docker.failRemove = false;
    (await lifecycle.reconcile()).unwrap();
    expect(store.list().unwrap()).toEqual([]);
    expect(docker.containers).toEqual([]);
    (await lifecycle.terminate(sessionA)).unwrap();
    const second = (await lifecycle.provision(sessionA)).unwrap();
    expect(second.viewer_password).not.toBe(first.viewer_password);
  });

  test("startup retains only the intersection, does not respawn, and keeps recorded expiry", async () => {
    const { lifecycle, docker, store, advance } = await setup();
    (await lifecycle.provision(sessionA)).unwrap();
    (await lifecycle.provision(sessionB)).unwrap();
    const records = store.list().unwrap();
    const expiry = records[0]!.expiresAt;
    docker.containers = docker.containers.filter((item) => item.session !== sessionB);
    docker.containers.push({
      id: "f".repeat(64),
      generation: randomUUID(),
      session: sessionB,
      port: 18000,
      bindAddress: "127.0.0.1",
      running: true,
    });
    advance(2000);
    (await lifecycle.reconcile()).unwrap();
    expect(store.list().unwrap()).toHaveLength(1);
    expect(docker.containers).toHaveLength(1);
    expect(store.list().unwrap()[0]!.expiresAt).toBe(expiry);
    expect(docker.starts).toBe(2);
  });

  test("dead runtime errors permit startup cleanup and explicit replacement", async () => {
    const { lifecycle, docker, store } = await setup();
    const first = (await lifecycle.provision(sessionA)).unwrap();
    docker.dead.add(store.list().unwrap()[0]!.containerId!);
    const replacement = (await lifecycle.provision(sessionA)).unwrap();
    expect(replacement.created).toBe(true);
    expect(replacement.generation).not.toBe(first.generation);
    docker.dead.add(store.list().unwrap()[0]!.containerId!);
    (await lifecycle.reconcile()).unwrap();
    expect(lifecycle.isReady()).toBe(true);
    expect(store.list().unwrap()).toEqual([]);
    expect(docker.containers).toEqual([]);
  });

  test("startup removes published ports outside a narrowed allowed range", async () => {
    const { lifecycle, store, docker, now } = await setup();
    (await lifecycle.provision(sessionA)).unwrap();
    (await lifecycle.provision(sessionB)).unwrap();
    const narrowed = new ComputerLifecycle(store, docker, { ...config, portStart: 17001 }, now);
    (await narrowed.reconcile()).unwrap();
    expect(
      store
        .list()
        .unwrap()
        .map((row) => row.port),
    ).toEqual([17001]);
    expect(docker.containers).toHaveLength(1);
  });

  test("startup preserves persisted failure classification without touching Docker", async () => {
    const { lifecycle, store, docker } = await setup();
    const error = storageFailure("corrupt_fields", "Invalid computer lifecycle records");
    store.list = () => Result.err(error);
    let inspections = 0;
    docker.list = async () => {
      inspections++;
      return Result.ok([]);
    };
    const result = await lifecycle.reconcile();
    expect(result.match({ ok: () => null, err: (value) => value })).toBe(error);
    expect(inspections).toBe(0);
    expect(lifecycle.isReady()).toBe(false);
  });

  test("Docker unavailability preserves reservations and fails readiness", async () => {
    const { lifecycle, docker, store } = await setup();
    (await lifecycle.provision(sessionA)).unwrap();
    docker.failList = true;
    expect((await lifecycle.reconcile()).isErr()).toBe(true);
    expect(lifecycle.isReady()).toBe(false);
    expect(store.list().unwrap()).toHaveLength(1);
  });

  test("expiry and lost runtime require explicit provisioning", async () => {
    const { lifecycle, store, docker, advance } = await setup();
    expect((await lifecycle.execute(sessionA, "code")).isErr()).toBe(true);
    (await lifecycle.provision(sessionA, 1)).unwrap();
    advance(1001);
    (await lifecycle.expire()).unwrap();
    expect(store.list().unwrap()).toEqual([]);
    (await lifecycle.provision(sessionA)).unwrap();
    const row = store.list().unwrap()[0]!;
    docker.runtimes.set(row.containerId!, randomUUID());
    expect((await lifecycle.execute(sessionA, "code")).isErr()).toBe(true);
    expect(store.list().unwrap()).toEqual([]);
    expect(docker.starts).toBe(2);
  });

  test("active execution suppresses expiry and refreshes it after completion", async () => {
    const { lifecycle, docker, store, advance } = await setup();
    (await lifecycle.provision(sessionA, 1)).unwrap();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<ResultType<RunnerReply, GatewayFailure>>();
    docker.execution = () => {
      entered.resolve();
      return release.promise;
    };
    const execution = lifecycle.execute(sessionA, "code");
    await entered.promise;
    advance(2000);
    (await lifecycle.expire()).unwrap();
    expect(store.list().unwrap()).toHaveLength(1);
    release.resolve(
      Result.ok({
        ok: true,
        generation: store.list().unwrap()[0]!.runtimeId!,
        content: [{ type: "text", text: "done" }],
      }),
    );
    expect((await execution).unwrap().content.at(-1)).toMatchObject({ type: "text" });
    (await lifecycle.expire()).unwrap();
    expect(store.list().unwrap()).toHaveLength(1);
  });

  test("expiry rechecks a refreshed session after waiting for another session's cleanup", async () => {
    const { lifecycle, docker, store, advance } = await setup();
    (await lifecycle.provision(sessionA, 1)).unwrap();
    (await lifecycle.provision(sessionB, 1)).unwrap();
    const records = store.list().unwrap();
    const a = records.find((record) => record.session === sessionA)!;
    const b = records.find((record) => record.session === sessionB)!;
    const executing = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<ResultType<RunnerReply, GatewayFailure>>();
    docker.execution = () => {
      executing.resolve();
      return finish.promise;
    };
    const execution = lifecycle.execute(sessionB, "code");
    await executing.promise;
    advance(2000);
    const removing = Promise.withResolvers<void>();
    const remove = Promise.withResolvers<void>();
    const originalRemove = docker.remove.bind(docker);
    docker.remove = async (id) => {
      if (id === a.containerId) {
        removing.resolve();
        await remove.promise;
      }
      return originalRemove(id);
    };
    const cleanup = lifecycle.expire();
    await removing.promise;
    finish.resolve(Result.ok({ ok: true, generation: b.runtimeId!, content: [] }));
    (await execution).unwrap();
    remove.resolve();
    (await cleanup).unwrap();
    expect(
      store
        .list()
        .unwrap()
        .map((record) => record.generation),
    ).toEqual([b.generation]);
    expect(docker.containers.map((container) => container.session)).toEqual([sessionB]);
  });

  test("uncertain execution removes the runner without replay", async () => {
    const { lifecycle, docker, store } = await setup();
    (await lifecycle.provision(sessionA)).unwrap();
    let calls = 0;
    docker.execution = async () => {
      calls++;
      return Result.err(failure("timeout", "Deadline"));
    };
    expect((await lifecycle.execute(sessionA, "code")).isErr()).toBe(true);
    expect(calls).toBe(1);
    expect(store.list().unwrap()).toEqual([]);
    expect((await lifecycle.execute(sessionA, "code")).isErr()).toBe(true);
    expect(calls).toBe(1);
  });

  test("incomplete reservations and expired rows are removed at startup", async () => {
    const { lifecycle, store, docker, advance } = await setup();
    (await lifecycle.provision(sessionA, 1)).unwrap();
    (await lifecycle.provision(sessionB)).unwrap();
    const b = store
      .list()
      .unwrap()
      .find((row) => row.session === sessionB)!;
    store.update({ ...b, state: "provisioning" }).unwrap();
    advance(1001);
    (await lifecycle.reconcile()).unwrap();
    expect(store.list().unwrap()).toEqual([]);
    expect(docker.containers).toEqual([]);
    expect(docker.starts).toBe(2);
  });
});

test("configuration separates bind address and rendered origin", () => {
  expect(
    decodeConfig({
      MCP_BEARER_SECRET: "test",
      BIND_ADDR: "0.0.0.0",
      RENDERED_HOST: "https://vnc.example.com",
    }).unwrap(),
  ).toMatchObject({ bindAddress: "0.0.0.0", renderedHost: "https://vnc.example.com" });
  for (const env of [
    {},
    { MCP_BEARER_SECRET: "test", PORT_RANGE_START: "2", PORT_RANGE_END: "1" },
    { MCP_BEARER_SECRET: "test", RENDERED_HOST: "https://user:password@host" },
  ])
    expect(decodeConfig(env).isErr()).toBe(true);
});

test("viewer lookup is session scoped and never provisions or refreshes expiry", async () => {
  const { lifecycle, docker, advance } = await setup();
  expect(lifecycle.viewer(sessionA).unwrap()).toEqual({ status: "absent" });
  expect(docker.starts).toBe(0);
  const provisioned = (await lifecycle.provision(sessionA, 60)).unwrap();
  expect(lifecycle.viewerContainer(sessionA, provisioned.generation).unwrap()).toBe(
    docker.containers[0]!.id,
  );
  expect(lifecycle.viewerContainer(sessionB, provisioned.generation).isErr()).toBe(true);
  expect(lifecycle.viewerContainer(sessionA, randomUUID()).isErr()).toBe(true);
  advance(1000);
  expect(lifecycle.viewer(sessionA).unwrap()).toMatchObject({
    status: "ready",
    generation: provisioned.generation,
    viewer_password: provisioned.viewer_password,
    viewer_url: "https://vnc.example.com:17000/lilac-viewer.html",
    expires_at: provisioned.expires_at,
  });
  expect(lifecycle.viewer(sessionB).unwrap()).toEqual({ status: "absent" });
  advance(60000);
  expect(lifecycle.viewerContainer(sessionA, provisioned.generation).isErr()).toBe(true);
  expect(lifecycle.viewer(sessionA).unwrap()).toEqual({ status: "absent" });
  expect(docker.starts).toBe(1);
  (await lifecycle.terminate(sessionA)).unwrap();
  expect(lifecycle.viewer(sessionA).unwrap()).toEqual({ status: "absent" });
});

test("execution inspects only its selected container", async () => {
  const { lifecycle, docker } = await setup();
  await lifecycle.provision(sessionA);
  await lifecycle.provision(sessionB);
  docker.list = async () => {
    throw new Error("execution must not enumerate containers");
  };
  expect((await lifecycle.execute(sessionA, "print(1)")).isOk()).toBe(true);
});
