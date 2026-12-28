import { readFileSync } from "node:fs";
import path from "node:path";

import { afterAll, describe, expect, it } from "bun:test";

import { localRunner, type CommandSpec, type RunnerProcess } from "../index";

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
