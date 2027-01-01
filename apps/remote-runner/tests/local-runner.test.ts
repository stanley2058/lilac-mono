import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "bun:test";

import { z } from "zod";

import { LocalRunner, localRunner, type CommandSpec, type RunnerProcess } from "../index";

const TEST_TIMEOUT_MS = 20_000;

function bash(command: string): CommandSpec {
  return {
    args: ["bash", "-c", command],
    env: { PATH: process.env.PATH },
    inheritEnv: false,
    killTree: false,
  };
}

async function finish(command: RunnerProcess) {
  const [stdout, stderr, exit] = await Promise.all([
    new Response(command.stdout).text(),
    new Response(command.stderr).text(),
    command.exited,
  ]);
  command.release();
  return { stdout, stderr, ...exit };
}

const run = async (command: string) => finish((await localRunner.spawn(bash(command))).unwrap());

function parentOf(pid: number): number {
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  return Number(/^PPid:\s+(\d+)/mu.exec(status)?.[1]);
}

/** The runners that this process started, without the zombies. */
function runners(): number[] {
  const children = readFileSync(`/proc/${process.pid}/task/${process.pid}/children`, "utf8");
  return children
    .split(" ")
    .filter(Boolean)
    .map(Number)
    .filter((pid) => stateOf(pid)?.name === "lilac-remote");
}

function stateOf(pid: number): { readonly name: string; readonly state: string } | undefined {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const field = (name: string) => new RegExp(`^${name}:\\s+(\\S+)`, "mu").exec(status)?.[1] ?? "";
    return field("State") === "Z" ? undefined : { name: field("Name"), state: field("State") };
  } catch {
    return undefined;
  }
}

async function until(done: () => boolean): Promise<void> {
  while (!done()) await new Promise((resolve) => setImmediate(resolve));
}

function parsePatch(runner: LocalRunner) {
  return runner.call({ op: "parse_patch", patchText: "" }, z.unknown(), { effect: "read" });
}

/** A command that ends when the test creates its file. */
async function startWaiting(runner: LocalRunner, release: string): Promise<RunnerProcess> {
  const command = bash(`until [ -e ${release} ]; do sleep 0.01; done; echo survived`);
  return (await runner.spawn(command)).unwrap();
}

afterAll(() => localRunner.close());

describe("the local runner", () => {
  it(
    "keeps the output of many concurrent commands apart",
    async () => {
      const results = await Promise.all(
        Array.from({ length: 60 }, (_, index) =>
          run(`for i in 1 2 3 4 5; do echo ${index}; echo e${index} >&2; done; exit ${index}`),
        ),
      );
      results.forEach((result, index) =>
        expect(result).toEqual({
          stdout: `${index}\n`.repeat(5),
          stderr: `e${index}\n`.repeat(5),
          exitCode: index,
          signal: null,
          lost: false,
        }),
      );
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "holds a command back while its output has no reader, but not the others",
    async () => {
      const bytes = 5 * 1024 * 1024;
      const slow = (
        await localRunner.spawn(bash(`head -c ${bytes} /dev/zero; echo done >&2`))
      ).unwrap();
      let hasExited = false;
      void slow.exited.then(() => (hasExited = true));
      for (let index = 0; index < 20; index += 1) await run("true");
      expect(hasExited).toBeFalse();
      const [stdout, stderr, exit] = await Promise.all([
        new Response(slow.stdout).arrayBuffer(),
        new Response(slow.stderr).text(),
        slow.exited,
      ]);
      slow.release();
      expect(stdout.byteLength).toBe(bytes);
      expect(stderr).toBe("done\n");
      expect(exit.exitCode).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  it("maps a signal to a shell's exit code", async () => {
    expect(await run("kill -TERM $$")).toMatchObject({ exitCode: 143, signal: "SIGTERM" });
  });

  it.skipIf(process.platform !== "linux")(
    "reports commands lost when something kills it, and starts again",
    async () => {
      const command = (await localRunner.spawn(bash("echo $PPID; exec sleep 300"))).unwrap();
      const reader = command.stdout.getReader();
      const supervisor = Number(new TextDecoder().decode((await reader.read()).value));
      process.kill(parentOf(supervisor), "SIGKILL");
      expect(await command.exited).toMatchObject({ lost: true });
      expect(await run("echo again")).toMatchObject({ stdout: "again\n", exitCode: 0 });
    },
    TEST_TIMEOUT_MS,
  );

  it.skipIf(process.platform !== "linux")(
    "reports only the command lost when something kills its supervisor",
    async () => {
      const command = (await localRunner.spawn(bash("exec sleep 300"))).unwrap();
      process.kill(parentOf(command.pid), "SIGKILL");
      expect(await command.exited).toMatchObject({ lost: true });
      expect(command.exitLost).toBeFalse();
      command.release();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "does not keep an idle process alive",
    async () => {
      const script = `
        import { localRunner } from ${JSON.stringify(path.resolve(import.meta.dir, "../index.ts"))};
        const command = (await localRunner.spawn(${JSON.stringify(bash("echo hi"))})).unwrap();
        console.log(await new Response(command.stdout).text(), (await command.exited).exitCode);
        command.release();
      `;
      const child = Bun.spawn([process.execPath, "--eval", script], {
        stdout: "pipe",
        stderr: "inherit",
      });
      expect(await new Response(child.stdout).text()).toBe("hi\n 0\n");
      expect(await child.exited).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );
});

describe.skipIf(process.platform !== "linux")("a failing local runner", () => {
  async function withTempDir(use: (dir: string) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(path.join(tmpdir(), "lilac-local-runner-"));
    await use(dir).finally(() => rm(dir, { recursive: true, force: true }));
  }

  it(
    "ends only its own command when something kills it",
    () =>
      withTempDir(async (dir) => {
        const before = new Set(runners());
        const runner = new LocalRunner();
        expect((await parsePatch(runner)).isOk()).toBeTrue();
        const [files] = runners().filter((pid) => !before.has(pid));
        const release = path.join(dir, "release");
        const other = await startWaiting(runner, release);
        const lost = (await runner.spawn(bash("exec sleep 300"))).unwrap();
        process.kill(parentOf(parentOf(lost.pid)), "SIGKILL");
        expect(await lost.exited).toMatchObject({ lost: true });

        expect((await parsePatch(runner)).isOk()).toBeTrue();
        const filesAndOther = [files!, parentOf(parentOf(other.pid))];
        await until(() => runners().filter((pid) => !before.has(pid)).length === 2);
        expect(runners()).toEqual(expect.arrayContaining(filesAndOther));
        writeFileSync(release, "");
        expect(await finish(other)).toMatchObject({ stdout: "survived\n", exitCode: 0 });
        await runner.close();
      }),
    TEST_TIMEOUT_MS,
  );

  it(
    "leaves commands alone when the one for files is killed, and starts again",
    () =>
      withTempDir(async (dir) => {
        const before = new Set(runners());
        const runner = new LocalRunner();
        expect((await parsePatch(runner)).isOk()).toBeTrue();
        const [files] = runners().filter((pid) => !before.has(pid));
        const release = path.join(dir, "release");
        const command = await startWaiting(runner, release);
        process.kill(files!, "SIGKILL");
        await until(() => stateOf(files!) === undefined);

        expect((await parsePatch(runner)).isOk()).toBeTrue();
        writeFileSync(release, "");
        expect(await finish(command)).toMatchObject({ stdout: "survived\n", exitCode: 0 });
        await runner.close();
      }),
    TEST_TIMEOUT_MS,
  );

  it(
    "is replaced when it freezes, and ends once it can",
    async () => {
      const before = new Set(runners());
      const runner = new LocalRunner({ pingIntervalMs: 50 });
      expect((await parsePatch(runner)).isOk()).toBeTrue();
      const [files] = runners().filter((pid) => !before.has(pid));
      process.kill(files!, "SIGSTOP");
      await until(() => stateOf(files!)?.state === "T");
      expect((await parsePatch(runner)).isOk()).toBeTrue();
      expect(runners().filter((pid) => !before.has(pid))).toHaveLength(2);

      process.kill(files!, "SIGCONT");
      await until(() => stateOf(files!) === undefined);
      await runner.close();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "is killed when it stays frozen, which ends its command",
    async () => {
      const runner = new LocalRunner({ pingIntervalMs: 50, commandEndGraceMs: 200 });
      const command = (await runner.spawn(bash("exec sleep 300"))).unwrap();
      const frozen = parentOf(parentOf(command.pid));
      process.kill(frozen, "SIGSTOP");
      expect(await command.exited).toMatchObject({ lost: true });
      await until(() => stateOf(command.pid) === undefined);
      await until(() => stateOf(frozen) === undefined);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "is ended when its command is cancelled before it answers",
    async () => {
      const before = new Set(runners());
      const runner = new LocalRunner({ commandEndGraceMs: 200 });
      const controller = new AbortController();
      const started = runner.spawn(bash("exec sleep 300"), controller.signal);
      const mine = () => runners().filter((pid) => !before.has(pid));
      await Promise.resolve();
      // A process gets its name just after its parent goes on. To yield here would let the runner answer.
      let runnerPid = mine()[0];
      while (runnerPid === undefined) runnerPid = mine()[0];
      process.kill(runnerPid, "SIGSTOP");
      controller.abort();
      const failure = await started;
      expect(failure.isErr() && failure.error.code).toBe("ABORT_ERR");
      await until(() => mine().length === 0);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "leaves nothing behind after many losses",
    async () => {
      const openFiles = () => readdirSync("/proc/self/fd").length;
      const before = new Set(runners());
      const runner = new LocalRunner();
      const loseBoth = async () => {
        expect((await parsePatch(runner)).isOk()).toBeTrue();
        const command = (await runner.spawn(bash("exec sleep 300"))).unwrap();
        for (const pid of runners()) if (!before.has(pid)) process.kill(pid, "SIGKILL");
        await command.exited;
        command.release();
      };
      await loseBoth();
      const filesBefore = openFiles();
      for (let round = 0; round < 25; round += 1) await loseBoth();
      await until(() => runners().every((pid) => before.has(pid)));
      await until(() => openFiles() <= filesBefore + 3);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "keeps what a finished command left running",
    async () => {
      const before = new Set(runners());
      const result = await run("sleep 300 >/dev/null 2>&1 & echo $!");
      const left = Number(result.stdout);
      expect(result.exitCode).toBe(0);
      await until(() => runners().every((pid) => before.has(pid)));
      await until(() => stateOf(left)?.name !== "bash");
      expect(stateOf(left)?.name).toBe("sleep");
      process.kill(left, "SIGKILL");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "fails calls while Core has no file descriptors to spare, and works again after that",
    async () => {
      const script = `
        import { closeSync, openSync } from "node:fs";
        import { localRunner } from ${JSON.stringify(path.resolve(import.meta.dir, "../index.ts"))};
        const spec = ${JSON.stringify(bash("echo hi"))};
        const warm = (await localRunner.spawn(spec)).unwrap();
        await warm.exited;
        warm.release();
        const taken = [];
        try { while (true) taken.push(openSync("/dev/null", "r")); } catch {}
        const starved = await Promise.all([localRunner.spawn(spec), localRunner.home()]);
        for (const fd of taken) closeSync(fd);
        console.log(starved.map((it) => it.isErr() && it.error.phase + " " + it.error.message.includes("EMFILE")).join());
        const command = (await localRunner.spawn(spec)).unwrap();
        console.log(await new Response(command.stdout).text(), (await localRunner.home()).isOk());
        command.release();
      `;
      const child = Bun.spawn(
        ["bash", "-c", 'ulimit -n 128; exec "$0" --eval "$1"', process.execPath, script],
        { stdout: "pipe", stderr: "inherit" },
      );
      expect(await new Response(child.stdout).text()).toBe(
        "connect true,connect true\nhi\n true\n",
      );
      expect(await child.exited).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );
});
