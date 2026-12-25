import { randomBytes, randomUUID } from "node:crypto";
import { Result, type Result as ResultType } from "better-result";
import {
  failure,
  viewerInfo,
  type GatewayConfig,
  type GatewayFailure,
  type RunnerRecord,
  type RunnerContent,
} from "./contracts";
import type { Container, RunnerDocker } from "./docker";
import { RunnerStore } from "./store";

export class ComputerLifecycle {
  private readonly sessions = new Map<string, Promise<void>>();
  private pending = 0;
  private ready = false;

  constructor(
    readonly store: RunnerStore,
    private readonly docker: RunnerDocker,
    readonly config: GatewayConfig,
    private readonly now: () => number = Date.now,
  ) {}

  isReady() {
    return this.ready;
  }

  private serial<T>(
    session: string,
    operation: () => Promise<ResultType<T, GatewayFailure>>,
  ): Promise<ResultType<T, GatewayFailure>> {
    if (!this.ready)
      return Promise.resolve(Result.err(failure("unavailable", "Gateway is not ready")));
    if (this.pending >= 256)
      return Promise.resolve(
        Result.err(failure("capacity", "Gateway pending request limit reached")),
      );
    this.pending++;
    const previous = this.sessions.get(session) ?? Promise.resolve();
    const execution = previous.then(operation);
    const settled = Promise.allSettled([execution]).then(() => undefined);
    this.sessions.set(session, settled);
    void settled.then(() => {
      this.pending--;
      if (this.sessions.get(session) === settled) this.sessions.delete(session);
    });
    return execution;
  }

  private matches(record: RunnerRecord, container: Container) {
    return (
      record.containerId === container.id &&
      record.generation === container.generation &&
      record.session === container.session &&
      record.port === container.port &&
      record.port >= this.config.portStart &&
      record.port <= this.config.portEnd &&
      this.config.bindAddress === container.bindAddress &&
      container.running
    );
  }

  private async discard(record: RunnerRecord) {
    return Result.gen(async function* (this: ComputerLifecycle) {
      yield* this.store.update({ ...record, state: "terminating" });
      const containers = yield* Result.await(this.docker.list());
      for (const container of containers) {
        if (container.generation !== record.generation || container.session !== record.session)
          continue;
        yield* Result.await(this.docker.remove(container.id));
      }
      yield* this.store.remove(record);
      return Result.ok(undefined);
    }, this);
  }

  async reconcile() {
    this.ready = false;
    return Result.gen(async function* (this: ComputerLifecycle) {
      const records = yield* this.store.list();
      const containers = yield* Result.await(this.docker.list());
      const retained = new Set<string>();
      for (const record of records) {
        const container = containers.find((item) => this.matches(record, item));
        if (
          record.state === "ready" &&
          record.runtimeId &&
          record.expiresAt > this.now() &&
          container
        ) {
          const healthy = yield* Result.await(this.runtimeUsable(record, "health"));
          if (healthy) {
            retained.add(container.id);
            continue;
          }
        }
        yield* Result.await(this.discard(record));
      }
      for (const container of containers) {
        if (retained.has(container.id)) continue;
        yield* Result.await(this.docker.remove(container.id));
      }
      this.ready = true;
      return Result.ok(undefined);
    }, this);
  }

  viewer(session: string) {
    return this.store.list().map((records) => {
      const record = records.find((item) => item.session === session);
      if (!this.ready || !record || record.state !== "ready" || record.expiresAt <= this.now())
        return { status: "absent" as const };
      const info = viewerInfo(record, this.config);
      const url = new URL(info.viewer_url);
      url.pathname = "/lilac-viewer.html";
      return { ...info, viewer_url: url.href, viewer_password: record.password };
    });
  }

  viewerContainer(session: string, generation: string) {
    return this.store.list().andThen((records) => {
      const record = records.find(
        (item) => item.session === session && item.generation === generation,
      );
      if (
        !this.ready ||
        !record ||
        record.state !== "ready" ||
        !record.containerId ||
        record.expiresAt <= this.now()
      )
        return Result.err(failure("not_provisioned", "Desktop is unavailable"));
      return Result.ok(record.containerId);
    });
  }

  provision(session: string, idleSeconds?: number, signal?: AbortSignal) {
    return this.serial(session, () => this.provisionLocked(session, idleSeconds, signal));
  }

  private async waitForReady(containerId: string, signal?: AbortSignal) {
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      if (signal?.aborted) return Result.err(failure("cancelled", "Provisioning cancelled"));
      const probe = await this.docker.call(containerId, { operation: "health" }, signal);
      const reply = probe.unwrapOr(null);
      if (reply?.ok) return Result.ok(reply.generation);
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
    }
    return Result.err(failure("timeout", "Desktop readiness deadline exceeded"));
  }

  private async provisionLocked(session: string, idleSeconds?: number, signal?: AbortSignal) {
    return Result.gen(async function* (this: ComputerLifecycle) {
      if (signal?.aborted) return Result.err(failure("cancelled", "Provisioning cancelled"));
      const records = yield* this.store.list();
      const existing = records.find((record) => record.session === session);
      if (existing) {
        const live = yield* Result.await(this.existingInfo(existing));
        if (live) {
          const refreshed = {
            ...existing,
            idleSeconds: idleSeconds ?? existing.idleSeconds,
            expiresAt: this.now() + (idleSeconds ?? existing.idleSeconds) * 1000,
          };
          yield* this.store.update(refreshed);
          return Result.ok({
            ...viewerInfo(refreshed, this.config),
            created: false,
            message: "Runner already exists",
            viewer_password: refreshed.password,
          });
        }
        yield* Result.await(this.discard(existing));
      }
      for (let port = this.config.portStart; port <= this.config.portEnd; port++) {
        const current = yield* this.store.list();
        if (current.some((record) => record.port === port)) continue;
        const record: RunnerRecord = {
          session,
          generation: randomUUID(),
          containerId: null,
          runtimeId: null,
          port,
          state: "provisioning",
          password: randomBytes(6).toString("base64url"),
          idleSeconds: idleSeconds ?? 3600,
          expiresAt: this.now() + (idleSeconds ?? 3600) * 1000,
        };
        yield* this.store.reserve(record);
        const created = await this.createRunner(record, signal);
        if (created.isErr()) {
          yield* Result.await(this.discard(record));
          if (created.error.code === "binding") continue;
          return Result.err(created.error);
        }
        return Result.ok({
          ...viewerInfo(created.value, this.config),
          created: true,
          message: "Runner created",
          viewer_password: created.value.password,
        });
      }
      return Result.err(failure("capacity", "No available runner port in the configured range"));
    }, this);
  }

  private async createRunner(record: RunnerRecord, signal?: AbortSignal) {
    return Result.gen(async function* (this: ComputerLifecycle) {
      const containerId = yield* Result.await(this.docker.create(record));
      yield* this.store.update({ ...record, containerId });
      yield* Result.await(this.docker.start(containerId));
      const runtimeId = yield* Result.await(this.waitForReady(containerId, signal));
      const ready: RunnerRecord = {
        ...record,
        containerId,
        runtimeId,
        state: "ready",
        expiresAt: this.now() + record.idleSeconds * 1000,
      };
      yield* this.store.update(ready);
      return Result.ok(ready);
    }, this);
  }

  private async existingInfo(record: RunnerRecord) {
    return Result.gen(async function* (this: ComputerLifecycle) {
      if (record.state !== "ready" || record.expiresAt <= this.now() || !record.containerId)
        return Result.ok(false);
      const container = yield* Result.await(this.docker.inspect(record.containerId));
      if (!container || !this.matches(record, container)) return Result.ok(false);
      return await this.runtimeUsable(record, "info");
    }, this);
  }

  private async runtimeUsable(record: RunnerRecord, operation: "info" | "health") {
    if (!record.containerId) return Result.ok(false);
    const probe = await this.docker.call(record.containerId, { operation });
    const reply = probe.unwrapOr(null);
    if (reply) return Result.ok(reply.ok && reply.generation === record.runtimeId);
    // A failed exec can mean a lost Python socket or a lost Docker daemon. Inspect before cleanup.
    return (await this.docker.inspect(record.containerId)).map(() => false);
  }

  execute(session: string, code: string, signal?: AbortSignal) {
    return this.serial(session, () => this.executeLocked(session, code, signal));
  }

  private async executeLocked(session: string, code: string, signal?: AbortSignal) {
    return Result.gen(async function* (this: ComputerLifecycle) {
      if (signal?.aborted) return Result.err(failure("cancelled", "Execution cancelled"));
      const records = yield* this.store.list();
      const record = records.find((item) => item.session === session);
      if (!record)
        return Result.err(failure("not_provisioned", "Call provision before executing code"));
      const live = yield* Result.await(this.existingInfo(record));
      if (!live || !record.containerId) {
        yield* Result.await(this.discard(record));
        return Result.err(
          failure("not_provisioned", "Computer state was lost; call provision again"),
        );
      }
      const execution = await this.docker.call(
        record.containerId,
        { operation: "execute", code },
        signal,
      );
      if (execution.isErr()) {
        yield* Result.await(this.discard(record));
        return Result.err(execution.error);
      }
      const reply = execution.value;
      if (!reply.ok || reply.generation !== record.runtimeId || !reply.content) {
        yield* Result.await(this.discard(record));
        return Result.err(
          failure("unavailable", "Execution runtime was lost; call provision again"),
        );
      }
      const refreshed = { ...record, expiresAt: this.now() + record.idleSeconds * 1000 };
      yield* this.store.update(refreshed);
      const content: RunnerContent[] = [
        ...reply.content,
        { type: "text", text: JSON.stringify(viewerInfo(refreshed, this.config)) },
      ];
      return Result.ok({ content, isError: reply.isError ?? false });
    }, this);
  }

  terminate(session: string) {
    return this.serial(session, async () => {
      const records = this.store.list();
      if (records.isErr()) return Result.err(records.error);
      const record = records.value.find((item) => item.session === session);
      if (!record) return Result.ok(undefined);
      return this.discard(record);
    });
  }

  async expire() {
    return Result.gen(async function* (this: ComputerLifecycle) {
      const records = yield* this.store.list();
      for (const record of records) {
        if (this.sessions.has(record.session)) continue;
        if (record.state === "ready" && record.expiresAt > this.now()) continue;
        yield* Result.await(this.serial(record.session, () => this.expireSession(record.session)));
      }
      return Result.ok(undefined);
    }, this);
  }

  private async expireSession(session: string) {
    return Result.gen(async function* (this: ComputerLifecycle) {
      const records = yield* this.store.list();
      const current = records.find((record) => record.session === session);
      if (!current || (current.state === "ready" && current.expiresAt > this.now()))
        return Result.ok(undefined);
      return await this.discard(current);
    }, this);
  }

  async drain() {
    this.ready = false;
    await Promise.all(this.sessions.values());
  }
}
