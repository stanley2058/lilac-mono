import childProcess from "node:child_process";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { running } from "../../engine/globals";
import type { Generation } from "../../engine/simulation";
import { installGuestShell, type GuestShell } from "./guest-shell";
import type { CommandHost } from "./process";

/** As far as this needs `@stanley2058/lilac-remote-runner`, on which Core itself does not depend. */
export type RunnerModule = { readonly localRunner: object; readonly LocalRunner: new () => object };

const RUNNER = "lilac-remote";
const CHUNK_BYTES = 64 * 1024;
const RUNNER_METHODS = ["call", "spawn", "home", "retire", "close"] as const;

/** `localRunner` lives as long as its module. Here each life of Core gets a new one, as a new process does. */
function followLocalRunner({ localRunner, LocalRunner }: RunnerModule): () => void {
  const runners = new WeakMap<Generation, object>();
  const runnerOf = (generation: Generation): object => {
    const known = runners.get(generation);
    if (known) return known;
    const created = new LocalRunner();
    runners.set(generation, created);
    return created;
  };
  for (const name of RUNNER_METHODS) {
    const method = Reflect.get(LocalRunner.prototype, name) as (...args: unknown[]) => unknown;
    Object.defineProperty(localRunner, name, {
      configurable: true,
      value(...args: unknown[]) {
        const generation = running.getStore();
        return method.apply(generation ? runnerOf(generation) : localRunner, args);
      },
    });
  }
  return () => {
    for (const name of RUNNER_METHODS) Reflect.deleteProperty(localRunner, name);
  };
}

/** Reads the file at once, in a way that the driver waits for. */
async function* contentOf(
  file: string,
  { start = 0, end = Number.POSITIVE_INFINITY }: { start?: number; end?: number },
) {
  const content = (await fsPromises.readFile(file)).subarray(start, end + 1);
  for (let offset = 0; offset < content.byteLength; offset += CHUNK_BYTES)
    yield content.subarray(offset, offset + CHUNK_BYTES);
}

/**
 * Connects the client of the runner to the model of it, and gives an instance its own directory for temporary
 * files. Code outside every instance keeps the functions of the host.
 */
export function installRunner(input: {
  readonly host: CommandHost;
  readonly directory: string;
  readonly module: RunnerModule;
  readonly guestShell: GuestShell;
}): Disposable {
  const { host, directory, module } = input;
  const { spawn } = childProcess;
  const { existsSync, createReadStream } = fs;
  const { tmpdir } = os;
  const { fetch } = globalThis;
  // It has only a getter.
  const tmpdirProperty = Object.getOwnPropertyDescriptor(os, "tmpdir")!;
  const simulated = {
    spawn(...args: Parameters<typeof spawn>) {
      const generation = running.getStore();
      if (!generation) return spawn(...args);
      generation.requireLive("spawn");
      const [program, options] = args as unknown as [string, readonly string[]];
      if (path.basename(program) !== RUNNER || options[0] !== "serve")
        return generation.unsupported(`the program ${path.basename(program)}`);
      return host.open(generation);
    },
    existsSync: (file: fs.PathLike) =>
      existsSync(file) ||
      (running.getStore() !== undefined && path.basename(String(file)) === RUNNER),
    createReadStream(...args: Parameters<typeof createReadStream>) {
      if (!running.getStore()) return createReadStream(...args);
      const [file, options] = args;
      return Readable.from(contentOf(String(file), typeof options === "object" ? options : {}));
    },
    tmpdir: () => (running.getStore() ? directory : tmpdir()),
  };
  const restoreRunner = followLocalRunner(module);
  const restoreShell = installGuestShell(input.guestShell);
  globalThis.fetch = Object.assign((...args: Parameters<typeof fetch>) => {
    const generation = running.getStore();
    return generation ? host.tools.fetch(generation, new Request(...args)) : fetch(...args);
  }, fetch);
  childProcess.spawn = simulated.spawn as unknown as typeof spawn;
  fs.existsSync = simulated.existsSync;
  fs.createReadStream = simulated.createReadStream as unknown as typeof createReadStream;
  Object.defineProperty(os, "tmpdir", { configurable: true, value: simulated.tmpdir });
  syncBuiltinESMExports();
  return {
    [Symbol.dispose]() {
      restoreRunner();
      restoreShell();
      globalThis.fetch = fetch;
      childProcess.spawn = spawn;
      Object.assign(fs, { existsSync, createReadStream });
      Object.defineProperty(os, "tmpdir", tmpdirProperty);
      syncBuiltinESMExports();
    },
  };
}
