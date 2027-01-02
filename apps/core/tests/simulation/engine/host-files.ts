import fs, { type FileHandle } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import type { Domain } from "./decisions";
import { running } from "./globals";
import type { Generation } from "./simulation";

type Method = (this: unknown, ...args: unknown[]) => unknown;

/** Their results arrive over time in a way that this module does not follow. */
const UNFOLLOWED = new Set(["fs.watch", "fs.opendir", "fs.glob"]);
/** What stays when the process ends. */
const CHANGES =
  /\.(?:appendFile|chmod|copyFile|cp|datasync|delete|link|mkdir|mkdtemp|rename|rm|rmdir|symlink|sync|truncate|unlink|utimes|write|writeFile|writev)$/u;
/** From a slow disk to one that hangs for a while. */
const FILE_DELAYS: Domain = [0, 1, 40, 700, 4_800];
const UNFOLLOWED_STREAMS = new Set(["createReadStream", "createWriteStream", "readLines"]);
const CHUNK_BYTES = 64 * 1_024;
const BLOB_READS = ["text", "json", "bytes", "arrayBuffer", "exists", "stat", "write", "delete"];

/** The one of the host, which no case follows. */
const { utimes } = fs;
/** One queue for the host, so that the outcome never depends on which of two reads the disk serves first. */
let previous: Promise<unknown> = Promise.resolve();
let outstanding = 0;

/** The driver lets no event happen while production waits for a file. */
export function filesBusy(): boolean {
  return outstanding > 0;
}

/** For other work in turns of the host that belongs to one event, such as that of a database in memory. */
export async function followHostWork(work: () => Promise<void>): Promise<void> {
  outstanding += 1;
  await work().finally(() => {
    outstanding -= 1;
  });
}

/** An operation of production. It can take time, and the life can end right before or after it. */
function perform(
  generation: Generation,
  name: string,
  work: () => unknown,
  kind: "file" | "new-file" = "file",
): Promise<unknown> {
  if (generation.fading) return new Promise(() => {});
  const { simulation } = generation;
  const changes = CHANGES.test(name) && generation.canBeCut;
  if (!changes && !simulation.includes(kind)) return execute(generation, work);
  const start = (): Promise<unknown> => {
    const cut = changes ? generation.cutAt(name) : undefined;
    if (!cut?.before) return execute(generation, work, cut?.end);
    cut.end();
    return new Promise(() => {});
  };
  if (!simulation.includes(kind)) return start();
  const id = simulation.uniqueId(`${kind}:${generation.id}!${name}`);
  const delay = Number(simulation.choose(id, FILE_DELAYS));
  if (delay === 0) return start();
  simulation.disturb(delay);
  return new Promise((resolve, reject) => {
    generation.wait(`${id} ends`, delay, () => void start().then(resolve, reject));
  });
}

function execute(
  generation: Generation,
  work: () => unknown,
  whenDone: () => void = () => {},
): Promise<unknown> {
  const outcome = Promise.withResolvers<unknown>();
  outstanding += 1;
  generation.simulation.changed();
  const finish = (settle: () => void) => {
    outstanding -= 1;
    whenDone();
    // Nothing in an ended process hears of what its last system call returned.
    if (generation.alive) settle();
  };
  previous = previous
    .then(() => (generation.alive ? work() : undefined))
    .then(
      (value) => finish(() => outcome.resolve(value)),
      (error: unknown) => finish(() => outcome.reject(error)),
    );
  return outcome.promise;
}

/** The bytes of a file through its followed handle, because the stream of the host reads on its own. */
function streamOf(
  handle: FileHandle,
  { autoClose = false }: { readonly autoClose?: boolean } = {},
): ReadableStream<Uint8Array> {
  return new ReadableStream({
    async pull(controller) {
      const { bytesRead, buffer } = await handle.read(new Uint8Array(CHUNK_BYTES), 0, CHUNK_BYTES);
      if (bytesRead > 0) return controller.enqueue(buffer.subarray(0, bytesRead));
      if (autoClose) await handle.close();
      controller.close();
    },
    async cancel() {
      if (autoClose) await handle.close();
    },
  });
}

function followHandle(generation: Generation, handle: FileHandle): FileHandle {
  const close = (): void => void handle.close().catch(() => {});
  // The life can end while the host opens the file. Bun takes a handle that nobody closes for an error.
  if (generation.alive) generation.onEnd(close);
  else close();
  const followedHandle: FileHandle = new Proxy(handle, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (key === "readableWebStream") {
        return (options?: { readonly autoClose?: boolean }) => streamOf(followedHandle, options);
      }
      if (UNFOLLOWED_STREAMS.has(String(key))) {
        return () => generation.unsupported(`handle.${String(key)}`);
      }
      return (...args: unknown[]) =>
        perform(generation, `handle.${String(key)}`, () =>
          Reflect.apply(value as Method, target, args),
        );
    },
  });
  return followedHandle;
}

function isNewFile(name: string, options: unknown): boolean {
  if (name !== "fs.writeFile" || typeof options !== "object" || options === null) return false;
  return Reflect.get(options, "flag") === "wx";
}

function followed(name: string, method: Method): Method {
  return function (this: unknown, ...args) {
    const generation = running.getStore();
    if (!generation) return Reflect.apply(method, this, args);
    generation.requireLive(name);
    if (UNFOLLOWED.has(name)) return generation.unsupported(name);
    const isNew = isNewFile(name, args[2]);
    const work = async () => {
      const value = await Reflect.apply(method, this, args);
      // Production compares the age of a lock, and of a secret from a user, with its own clock.
      const time = generation.wallNow() / 1_000;
      if (isNew) await utimes(String(args[0]), time, time);
      if (name !== "fs.open") return value;
      const handle = value as FileHandle;
      if (args[1] === "wx") await handle.utimes(time, time);
      return followHandle(generation, handle);
    };
    const isSlow = isNew && generation.simulation.includes("new-file");
    return perform(generation, name, work, isSlow ? "new-file" : "file");
  };
}

/** Production prefers these to the home directory. With them, a seed would run differently for each user. */
const SETTINGS_OF_THE_USER = ["XDG_CONFIG_HOME", "CLAUDE_CONFIG_DIR"];

async function* scanInOrder(generation: Generation, scan: () => AsyncIterable<string>) {
  const found = perform(generation, "Bun.Glob.scan", async () =>
    (await Array.fromAsync(scan())).sort(),
  );
  yield* (await found) as string[];
}

/**
 * Lets the driver account for the files that production reads and writes. They are real, and take
 * virtual time only where a case says so. Production finds the directory of the case where it looks for its own and for the user's.
 */
export function installFollowedFiles(directory: string): Disposable {
  const originals = Object.entries(fs).filter(([, value]) => typeof value === "function");
  Object.assign(
    fs,
    Object.fromEntries(
      originals.map(([name, value]) => [name, followed(`fs.${name}`, value as Method)]),
    ),
  );
  const { homedir } = os;
  const { cwd } = process;
  os.homedir = () => (running.getStore() ? directory : homedir());
  process.cwd = () => (running.getStore() ? directory : cwd());
  const settings = SETTINGS_OF_THE_USER.map((name) => [name, process.env[name]] as const);
  for (const name of SETTINGS_OF_THE_USER) delete process.env[name];
  syncBuiltinESMExports();
  const bun = Bun as { file: unknown; write: unknown };
  const { file, write } = Bun;
  bun.write = followed("Bun.write", write as Method);
  bun.file = (...args: Parameters<typeof file>) => {
    const blob = file(...args);
    if (!running.getStore()) return blob;
    for (const name of BLOB_READS) {
      const read: unknown = Reflect.get(blob, name);
      if (typeof read !== "function") continue;
      Object.defineProperty(blob, name, { value: followed(`Bun.file.${name}`, read as Method) });
    }
    return blob;
  };
  const { scan } = Bun.Glob.prototype;
  Bun.Glob.prototype.scan = function (...args) {
    const generation = running.getStore();
    if (!generation) return scan.apply(this, args);
    return scanInOrder(generation, () => scan.apply(this, args));
  };
  return {
    [Symbol.dispose]() {
      Bun.Glob.prototype.scan = scan;
      Object.assign(fs, Object.fromEntries(originals));
      os.homedir = homedir;
      process.cwd = cwd;
      for (const [name, value] of settings) if (value !== undefined) process.env[name] = value;
      syncBuiltinESMExports();
      Object.assign(bun, { file, write });
    },
  };
}
