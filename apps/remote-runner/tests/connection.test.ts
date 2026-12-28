import { afterEach, describe, expect, it, jest } from "bun:test";

import { Result } from "better-result";
import { z } from "zod";

import { RunnerConnection } from "../client/connection";
import { RunnerFailure } from "../client/failure";
import { ClientFrame, ServerFrame } from "../client/frames";
import type { CommandSpec } from "../client/process";
import { RunnerSession, type SessionLoss } from "../client/session";
import { spawnTransport } from "../client/transport";
import { FakeRunner } from "./fake-runner";

const COMMAND: CommandSpec = { args: ["true"], env: {}, inheritEnv: true, killTree: false };

function connectionTo(
  runners: readonly FakeRunner[],
  options: { readonly idleCloseMs?: number; readonly pingIntervalMs?: number } = {},
) {
  let attempts = 0;
  const connection = new RunnerConnection({
    name: "test",
    ...options,
    connect: async () => {
      const runner = runners[attempts++];
      if (!runner) throw new Error("the test has no more runners");
      return Result.ok(runner);
    },
  });
  return { connection, attempts: () => attempts };
}

function failureOf<T>(result: Result<T, RunnerFailure>): Pick<RunnerFailure, "phase" | "code"> {
  if (result.isOk()) throw new Error("expected a failure");
  const { phase, code, message } = result.error;
  return { phase, code, message } as Pick<RunnerFailure, "phase" | "code">;
}

/** Lets pending promise callbacks run while fake timers are in place. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
}

afterEach(() => {
  jest.useRealTimers();
});

describe("a lost session", () => {
  it("repeats a read once on a new session", async () => {
    const [first, second] = [FakeRunner.ready(), FakeRunner.ready()];
    const { connection } = connectionTo([first, second]);
    const read = connection.call({ op: "stat" }, z.unknown(), { effect: "read" });
    await first.takeRequest();
    first.drop();
    second.reply((await second.takeRequest()).id, { value: 7 });
    expect((await read).unwrap().value).toBe(7);
  });

  it("is reported with its cause and the operations that ran", async () => {
    const losses: SessionLoss[] = [];
    const onLost = (loss: SessionLoss) => void losses.push(loss);
    const lost = FakeRunner.ready();
    const session = (await RunnerSession.open(lost, { onLost })).unwrap();
    const read = session.call({ op: "stat" }, { effect: "read" });
    const command = session.spawn(COMMAND);
    lost.drop(9);
    await Promise.all([read, command]);
    expect(losses).toMatchObject([
      {
        failure: { message: "the fake runner ended" },
        exit: { exitCode: 9 },
        operations: ["stat", "spawn"],
      },
    ]);

    const closed = (await RunnerSession.open(FakeRunner.ready(), { onLost })).unwrap();
    closed.close();
    await closed.closed;
    expect(losses).toHaveLength(1);
  });

  it("fails a read whose second session is lost too", async () => {
    const [first, second] = [FakeRunner.ready(), FakeRunner.ready()];
    const { connection, attempts } = connectionTo([first, second]);
    const read = connection.call({ op: "stat" }, z.unknown(), { effect: "read" });
    await first.takeRequest();
    first.drop();
    await second.takeRequest();
    second.drop();
    expect(failureOf(await read)).toMatchObject({ phase: "lost" });
    expect(attempts()).toBe(2);
  });

  it("never repeats a write, a call with input, or a command", async () => {
    async function* input() {
      yield new Uint8Array(1);
    }
    const uses = [
      (connection: RunnerConnection) =>
        connection.call({ op: "write" }, z.unknown(), { effect: "write" }),
      (connection: RunnerConnection) =>
        connection.call({ op: "hash" }, z.unknown(), { effect: "read", input: input() }),
      (connection: RunnerConnection) => connection.spawn(COMMAND),
    ];
    for (const use of uses) {
      const runner = FakeRunner.ready();
      const { connection, attempts } = connectionTo([runner]);
      const result = use(connection);
      await runner.takeRequest();
      runner.drop();
      expect(failureOf<unknown>(await result)).toMatchObject({ phase: "lost" });
      expect(attempts()).toBe(1);
    }
  });

  it("starts a command on a new session when the old one was already gone", async () => {
    const [first, second] = [FakeRunner.ready(), FakeRunner.ready()];
    const { connection } = connectionTo([first, second]);
    expect((await connection.home()).unwrap()).toBe("/home/fake");
    first.drop();
    await first.ended;
    const spawned = connection.spawn(COMMAND);
    const { id } = await second.takeRequest();
    second.sendJson(ServerFrame.started, id, { pid: 12 });
    expect((await spawned).unwrap().pid).toBe(12);
  });

  it("reports running commands as lost and ends their output", async () => {
    const runner = FakeRunner.ready();
    const { connection } = connectionTo([runner]);
    const spawned = connection.spawn(COMMAND);
    const { id } = await runner.takeRequest();
    runner.sendJson(ServerFrame.started, id, { pid: 12 });
    const command = (await spawned).unwrap();
    runner.send(ServerFrame.stdout, id, new TextEncoder().encode("partial"));
    runner.drop();
    expect(await new Response(command.stdout).text()).toBe("partial");
    expect(await new Response(command.stderr).text()).toBe("");
    expect(await command.exited).toEqual({ exitCode: -1, signal: null, lost: true });
    command.terminate();
    command.release();
  });

  it("says that output is missing after the exit of the command", async () => {
    const runner = FakeRunner.ready();
    const { connection } = connectionTo([runner]);
    const start = async () => {
      const spawned = connection.spawn(COMMAND);
      const { id } = await runner.takeRequest();
      runner.sendJson(ServerFrame.started, id, { pid: 12 });
      return { id, command: (await spawned).unwrap() };
    };
    const [cut, complete] = [await start(), await start()];
    for (const { id, command } of [cut, complete]) {
      runner.sendJson(ServerFrame.exit, id, { code: 0, signal: null });
      expect((await command.exited).lost).toBeFalse();
      runner.send(ServerFrame.stdoutEnd, id);
    }
    runner.send(ServerFrame.stderrEnd, complete.id);
    runner.drop();
    await new Response(cut.command.stderr).text();
    expect(cut.command.outputLost).toBeTrue();
    expect(complete.command.outputLost).toBeFalse();
    expect(cut.command.exitLost).toBeFalse();
  });

  it("stops waiting for a cancelled write that the host does not answer", async () => {
    const runner = FakeRunner.ready();
    const { connection } = connectionTo([runner]);
    const controller = new AbortController();
    const write = connection.call({ op: "write" }, z.unknown(), {
      effect: "write",
      signal: controller.signal,
    });
    await runner.takeRequest();
    jest.useFakeTimers();
    controller.abort();
    await runner.take(ClientFrame.cancel);
    jest.advanceTimersByTime(10_000);
    expect(failureOf(await write)).toMatchObject({ phase: "lost" });
  });
});

describe("connecting", () => {
  it("shares one attempt between concurrent calls", async () => {
    const runner = new FakeRunner();
    const { connection, attempts } = connectionTo([runner]);
    const homes = Array.from({ length: 5 }, () => connection.home());
    runner.print("Welcome to the host\n");
    runner.greet();
    for (const home of await Promise.all(homes)) expect(home.unwrap()).toBe("/home/fake");
    expect(attempts()).toBe(1);
  });

  it("tries again at once only after a failure that says so", async () => {
    for (const [retryable, expected] of [
      [true, 2],
      [false, 1],
    ] as const) {
      const failing = () => new FakeRunner({ message: "refused", code: "ESSH", retryable });
      const runners = [failing(), failing()];
      const { connection, attempts } = connectionTo(runners);
      for (const runner of runners) runner.drop();
      expect(failureOf(await connection.home())).toMatchObject({
        phase: "connect",
        code: "ESSH",
        message: "refused",
      });
      expect(attempts()).toBe(expected);
    }
  });

  it("does not remember a failed attempt", async () => {
    const [first, second] = [new FakeRunner(), FakeRunner.ready()];
    const { connection } = connectionTo([first, second]);
    first.drop();
    expect((await connection.home()).isErr()).toBeTrue();
    expect((await connection.home()).unwrap()).toBe("/home/fake");
  });

  it("lets one caller leave while the attempt goes on for the others", async () => {
    const runner = new FakeRunner();
    const { connection, attempts } = connectionTo([runner]);
    const controller = new AbortController();
    const leaving = connection.home(controller.signal);
    const staying = connection.home();
    controller.abort();
    expect(failureOf(await leaving)).toMatchObject({ code: "ABORT_ERR" });
    runner.greet();
    expect((await staying).unwrap()).toBe("/home/fake");
    expect(attempts()).toBe(1);
  });

  it("refuses a runner with another protocol", async () => {
    const runner = new FakeRunner();
    const { connection } = connectionTo([runner]);
    runner.greet({ protocol: 99, home: "/" });
    expect(failureOf(await connection.home())).toMatchObject({ phase: "connect" });
    await runner.ended;
  });

  it("keeps a retired session until its commands end, and uses a new one for later calls", async () => {
    const [first, second] = [FakeRunner.ready(), FakeRunner.ready()];
    const { connection } = connectionTo([first, second]);
    const spawned = connection.spawn(COMMAND);
    const { id } = await first.takeRequest();
    first.sendJson(ServerFrame.started, id, { pid: 12 });
    const command = (await spawned).unwrap();
    connection.retire();
    const read = connection.call({ op: "stat" }, z.unknown(), { effect: "read" });
    second.reply((await second.takeRequest()).id, { value: 7 });
    expect((await read).unwrap().value).toBe(7);
    first.sendJson(ServerFrame.exit, id, { code: 0, signal: null });
    expect(await command.exited).toMatchObject({ exitCode: 0, lost: false });
    command.release();
    await first.ended;
    expect((await connection.home()).isOk()).toBeTrue();
  });

  it("does not share a retired attempt with later calls", async () => {
    const [first, second] = [new FakeRunner(), FakeRunner.ready()];
    const { connection } = connectionTo([first, second]);
    const read = () => connection.call({ op: "stat" }, z.unknown(), { effect: "read" });
    const earlier = read();
    await settle();
    connection.retire();
    const later = read();
    second.reply((await second.takeRequest()).id, { value: "new" });
    expect((await later).unwrap().value).toBe("new");
    first.greet();
    first.reply((await first.takeRequest()).id, { value: "old" });
    expect((await earlier).unwrap().value).toBe("old");
    await first.ended;
    expect((await connection.home()).isOk()).toBeTrue();
  });

  it("asks for permission before every call", async () => {
    let allowed = true;
    const connection = new RunnerConnection({
      name: "test",
      connect: async () => Result.ok(FakeRunner.ready()),
      authorize: async () =>
        allowed
          ? Result.ok()
          : Result.err(new RunnerFailure({ phase: "connect", code: "EHOST", message: "gone" })),
    });
    expect((await connection.home()).isOk()).toBeTrue();
    allowed = false;
    expect(failureOf(await connection.home())).toMatchObject({ code: "EHOST" });
  });

  it("ends an attempt that never answers when the connection closes", async () => {
    const runner = new FakeRunner();
    const { connection } = connectionTo([runner]);
    const home = connection.home();
    await settle();
    const closed = connection.close();
    await runner.ended;
    runner.drop();
    expect(failureOf(await home)).toMatchObject({ phase: "connect" });
    await closed;
  });
});

describe("a transport process", () => {
  function connectionThrough(command: string, args: readonly string[]) {
    return new RunnerConnection({
      name: "test",
      connect: async () =>
        Result.ok(
          spawnTransport({
            command,
            args,
            endGraceMs: 100,
            explainEnd: ({ exitCode, opened, stderr, preamble }) => ({
              message: JSON.stringify({ exitCode, opened, stderr, preamble }),
            }),
          }),
        ),
    });
  }

  it("explains a program that is missing", async () => {
    const failure = failureOf(await connectionThrough("/definitely/no-program", []).home());
    expect(failure).toMatchObject({
      phase: "connect",
      message: expect.stringContaining("ENOENT"),
    });
  });

  it("explains a program that ends, although a helper keeps its output open", async () => {
    const script = "echo hello; echo reason >&2; sleep 30 & exit 9";
    const failure = failureOf(await connectionThrough("sh", ["-c", script]).home());
    expect(failure).toMatchObject({
      message: JSON.stringify({
        exitCode: 9,
        opened: false,
        stderr: "reason\n",
        preamble: "hello\n",
      }),
    });
  });

  it("kills a program that ignores the end of its input", async () => {
    const connection = connectionThrough("sh", ["-c", "exec sleep 30"]);
    const home = connection.home();
    await settle();
    await connection.close();
    expect(failureOf(await home)).toMatchObject({ phase: "connect" });
  });
});

describe("a quiet session", () => {
  it("closes only after it was idle for long enough", async () => {
    jest.useFakeTimers();
    const [first, second] = [FakeRunner.ready(), FakeRunner.ready()];
    const { connection, attempts } = connectionTo([first, second], { idleCloseMs: 1_000 });
    let isEnded = false;
    void first.ended.then(() => (isEnded = true));

    const read = connection.call({ op: "stat" }, z.unknown(), { effect: "read" });
    const { id } = await first.takeRequest();
    expect(first.isReferenced).toBeTrue();
    jest.advanceTimersByTime(5_000);
    await settle();
    expect(isEnded).toBeFalse();

    first.reply(id, { value: null });
    expect((await read).isOk()).toBeTrue();
    expect(first.isReferenced).toBeFalse();
    jest.advanceTimersByTime(999);
    await settle();
    expect(isEnded).toBeFalse();
    jest.advanceTimersByTime(1);
    await first.ended;

    expect((await connection.home()).isOk()).toBeTrue();
    expect(attempts()).toBe(2);
  });

  it("is given up after three unanswered pings", async () => {
    jest.useFakeTimers();
    const runner = FakeRunner.ready();
    const { connection } = connectionTo([runner], { pingIntervalMs: 1_000 });
    const write = connection.call({ op: "write" }, z.unknown(), { effect: "write" });
    const { id } = await runner.takeRequest();
    // Any data shows that the host is there.
    for (let round = 0; round < 6; round += 1) {
      jest.advanceTimersByTime(1_000);
      await runner.take(ClientFrame.ping);
      if (round % 2 === 0) runner.send(ServerFrame.pong, 0);
      else runner.send(ServerFrame.inputAck, id, new Uint8Array(4));
      await settle();
    }
    for (let round = 0; round < 4; round += 1) {
      jest.advanceTimersByTime(1_000);
      await settle();
    }
    expect(failureOf(await write)).toEqual({
      phase: "lost",
      code: "ECONNLOST",
      message: "The runner stopped answering",
    } as never);
    await runner.ended;
  });
});

describe("a call", () => {
  it("returns at once when a read is cancelled, and waits for the runner when a write is", async () => {
    const runner = FakeRunner.ready();
    const { connection } = connectionTo([runner]);
    const controller = new AbortController();
    const { signal } = controller;
    const read = connection.call({ op: "read" }, z.unknown(), { effect: "read", signal });
    const readId = (await runner.takeRequest()).id;
    const write = connection.call({ op: "write" }, z.unknown(), { effect: "write", signal });
    const writeId = (await runner.takeRequest()).id;
    controller.abort();
    expect(failureOf(await read)).toMatchObject({ code: "ABORT_ERR" });
    const cancelled = [
      await runner.take(ClientFrame.cancel),
      await runner.take(ClientFrame.cancel),
    ];
    expect(cancelled.map(({ id }) => id)).toEqual([readId, writeId]);
    // The late reply of the cancelled read has no reader.
    runner.reply(readId, { value: "late" });
    runner.reply(writeId, { value: "written" });
    expect((await write).unwrap().value).toBe("written");
  });

  it("passes the runner's error on", async () => {
    const runner = FakeRunner.ready();
    const { connection } = connectionTo([runner]);
    const read = connection.call({ op: "read" }, z.unknown(), { effect: "read" });
    runner.reply((await runner.takeRequest()).id, { error: { code: "ENOENT", message: "gone" } });
    expect(failureOf(await read)).toMatchObject({
      phase: "reply",
      code: "ENOENT",
      message: "gone",
    });
  });

  it("replaces half of a surrogate pair in a request, and nothing else", async () => {
    const runner = FakeRunner.ready();
    const { connection } = connectionTo([runner]);
    const path = "\ud83d\ude00 \ud83d \\ud83d \\\ude00";
    void connection.call({ op: "read", path }, z.unknown(), { effect: "read" });
    const request = JSON.parse((await runner.takeRequest()).payload.toString("utf8"));
    expect(request.path).toBe("\ud83d\ude00 \ufffd \\ud83d \\\ufffd");
  });

  it("sends only as much input as the runner has room for", async () => {
    const runner = FakeRunner.ready();
    const { connection } = connectionTo([runner]);
    const window = 1024 * 1024;
    async function* input() {
      yield new Uint8Array(window + 10);
    }
    const write = connection.call({ op: "write" }, z.unknown(), {
      effect: "write",
      input: input(),
    });
    const { id } = await runner.takeRequest();
    expect((await runner.take(ClientFrame.input)).payload.byteLength).toBe(window);
    expect(runner.sent).toHaveLength(0);
    const used = Buffer.alloc(4);
    used.writeUInt32BE(window);
    runner.send(ServerFrame.inputAck, id, used);
    expect((await runner.take(ClientFrame.input)).payload.byteLength).toBe(10);
    await runner.take(ClientFrame.inputEnd);
    runner.reply(id, { value: null });
    expect((await write).isOk()).toBeTrue();
  });

  it("cancels the call when its input cannot be read", async () => {
    const runner = FakeRunner.ready();
    const { connection } = connectionTo([runner]);
    const cause = new Error("disk gone");
    async function* input(): AsyncGenerator<Uint8Array> {
      yield new Uint8Array(1);
      throw cause;
    }
    const write = await connection.call({ op: "write" }, z.unknown(), {
      effect: "write",
      input: input(),
    });
    if (write.isOk()) throw new Error("expected a failure");
    expect(write.error).toMatchObject({ phase: "reply", code: "EINPUT", cause });
    await runner.take(ClientFrame.cancel);
  });
});

describe("a command", () => {
  it("waits for the runner to say whether a cancelled command started", async () => {
    const runner = FakeRunner.ready();
    const { connection } = connectionTo([runner]);
    const controller = new AbortController();
    const prevented = connection.spawn(COMMAND, controller.signal);
    const preventedId = (await runner.takeRequest()).id;
    const started = connection.spawn(COMMAND, controller.signal);
    const startedId = (await runner.takeRequest()).id;
    controller.abort();
    expect((await runner.take(ClientFrame.cancel)).id).toBe(preventedId);
    expect((await runner.take(ClientFrame.cancel)).id).toBe(startedId);
    runner.reply(preventedId, { error: { code: "ABORT_ERR", message: "aborted" } });
    expect(failureOf(await prevented)).toMatchObject({ code: "ABORT_ERR" });
    runner.sendJson(ServerFrame.started, startedId, { pid: 12 });
    expect((await started).unwrap().pid).toBe(12);
  });

  it("is given up when it starts after its caller left", async () => {
    const runner = FakeRunner.ready();
    const { connection } = connectionTo([runner]);
    const controller = new AbortController();
    const spawned = connection.spawn(COMMAND, controller.signal);
    const { id } = await runner.takeRequest();
    jest.useFakeTimers();
    controller.abort();
    jest.advanceTimersByTime(10_000);
    expect(failureOf(await spawned)).toMatchObject({ phase: "lost" });
    expect(runner.isReferenced).toBeTrue();
    runner.sendJson(ServerFrame.started, id, { pid: 12 });
    expect((await runner.take(ClientFrame.release)).id).toBe(id);
    expect(runner.isReferenced).toBeFalse();
  });

  it("reports a release before its exit as lost and drops later output", async () => {
    const runner = FakeRunner.ready();
    const { connection } = connectionTo([runner]);
    const spawned = connection.spawn(COMMAND);
    const { id } = await runner.takeRequest();
    runner.sendJson(ServerFrame.started, id, { pid: 12 });
    const command = (await spawned).unwrap();
    command.release();
    command.release();
    expect(await command.exited).toMatchObject({ lost: true });
    runner.send(ServerFrame.stdout, id, new Uint8Array(10));
    runner.sendJson(ServerFrame.exit, id, { code: 0, signal: null });
    expect((await connection.home()).isOk()).toBeTrue();
    expect(await new Response(command.stdout).text()).toBe("");
    expect(runner.sent.filter(({ kind }) => kind === ClientFrame.release)).toHaveLength(1);
  });

  it("confirms output when a reader takes it, and all of it when the reader leaves", async () => {
    const runner = FakeRunner.ready();
    const { connection } = connectionTo([runner]);
    const spawned = connection.spawn(COMMAND);
    const { id } = await runner.takeRequest();
    runner.sendJson(ServerFrame.started, id, { pid: 12 });
    const command = (await spawned).unwrap();
    for (const bytes of [3, 4, 5]) runner.send(ServerFrame.stdout, id, new Uint8Array(bytes));
    // The runner answers in order, so its output has arrived.
    const read = connection.call({ op: "stat" }, z.unknown(), { effect: "read" });
    runner.reply((await runner.takeRequest()).id, { value: null });
    await read;
    expect(runner.sent).toHaveLength(0);

    const confirmed = async () => (await runner.take(ClientFrame.ack)).payload.readUInt32BE(1);
    const reader = command.stdout.getReader();
    expect((await reader.read()).value?.byteLength).toBe(3);
    expect(await confirmed()).toBe(3);
    await reader.cancel();
    expect([await confirmed(), await confirmed()]).toEqual([4, 5]);
    runner.send(ServerFrame.stdout, id, new Uint8Array(6));
    expect(await confirmed()).toBe(6);
  });
});
