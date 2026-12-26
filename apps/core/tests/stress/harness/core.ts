import { mkdir, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { Database } from "bun:sqlite";
import Redis from "ioredis";
import {
  createIsolatedRedis,
  createRedisFaultProxy,
  outliving,
} from "../../../../../packages/event-bus/tests/helpers/isolated-redis";
import {
  NativeSession,
  ScriptedModel,
  login,
  prepareCore,
  type CoreConfigOptions,
  type CoreLayout,
} from "../../e2e/harness";
import { writeToolsShim } from "../../e2e/harness/core-process";
import { mountSmallDisk, type SmallDisk } from "./disk";
import type { Sample } from "./sampler";

export const REPO_ROOT = path.resolve(import.meta.dir, "../../../../..");
const RUNS = path.join(REPO_ROOT, "node_modules/.cache/lilac-stress");
const MEMORY_LIMIT = "4G";
const WEB_BUILD = "apps/web/dist";

/**
 * A process that left its process group outlives the one that started it, but not the scope of both. The
 * stop waits until each scope is empty.
 */
const REMOVAL = `cat
rm -f "$1/open"
systemctl --user kill --signal=KILL "$2-*.scope"
systemctl --user stop "$2-*.scope" && exec rm -rf "$1"`;

const scopePrefix = (directory: string) => `lilac-stress-${path.basename(directory)}`;
const scopeName = (directory: string, name: string) => `${scopePrefix(directory)}-${name}`;

export function inScope(directory: string, name: string, properties: string[] = []): string[] {
  const unit = `--unit=${scopeName(directory, name)}`;
  // A scope that appears after the removal looked for them does not run its command.
  const whileOpen = ["sh", "-c", 'test -e "$0" && exec "$@"', path.join(directory, "open")];
  const flags = properties.map((property) => `--property=${property}`);
  return ["systemd-run", "--user", "--scope", "--quiet", "--collect", unit, ...flags, ...whileOpen];
}

/** A directory for one case. Its name starts with the process ID, which shows who left it behind. */
export async function caseDirectory(cleanup: AsyncDisposableStack): Promise<string> {
  requireIsolation();
  const directory = path.join(RUNS, `${process.pid}-${crypto.randomUUID().slice(0, 8)}`);
  const removal = outliving(REMOVAL, directory, scopePrefix(directory));
  cleanup.defer(() => removal.end());
  await mkdir(directory, { recursive: true });
  await Bun.write(path.join(directory, "open"), "");
  return directory;
}

export async function poll(
  check: () => boolean | Promise<boolean>,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  while (!(await check())) {
    if (performance.now() > deadline) return false;
    // test-wait-justification: another process has no signal to await, so its state is polled
    await Bun.sleep(20);
  }
  return true;
}

function requireIsolation(): void {
  const missing = ["systemd-run", "bwrap"].filter((tool) => !Bun.which(tool));
  if (missing.length === 0 && process.env.XDG_RUNTIME_DIR) return;
  throw new Error(
    `The stress harness needs ${missing.join(" and ") || "a systemd user session"}. Core runs under a ` +
      "memory limit with a private /tmp, so a failing run cannot reach other processes.",
  );
}

export async function coreScopePids(
  core: Pick<StressCore, "directory" | "launches">,
  cgroup: string,
  read: (file: string) => Promise<string> = (file) => readFile(file, "utf8"),
): Promise<number[]> {
  // If Core exits before discovery, its empty cgroup would resolve to the host's root cgroup.
  const unit = scopeName(core.directory, String(core.launches));
  if (!cgroup.startsWith("/") || !cgroup.endsWith(`/${unit}.scope`)) return [];
  const listed = await read(`/sys/fs/cgroup${cgroup}/cgroup.procs`).catch(() => "");
  return listed
    .split("\n")
    .map(Number)
    .filter((pid) => Number.isSafeInteger(pid) && pid > 0);
}

type Launched = { child: Bun.Subprocess; pid: number; cgroup: string; startMs: number };

export type StressOptions = Omit<CoreConfigOptions, "modelUrl"> & {
  /** The checkout whose Core runs. */
  readonly root?: string;
  /** Puts the data directory on its own disk of this size. */
  readonly diskBytes?: number;
  /** A build of the web app that Core serves instead of the one in the checkout. */
  readonly webRoot?: string;
};

/** The production entry point, with its own Redis, data directory, home, and /tmp. */
export class StressCore {
  root: string;
  private cleanup: AsyncDisposableStack | undefined;
  private launched: Launched | undefined;
  private sampler: Bun.Subprocess | undefined;
  private counter: { child: Bun.Subprocess; path: string } | undefined;
  /** Core allows five logins a minute and forgets them when it stops, so each run of it has one. */
  private credentials: Awaited<ReturnType<typeof login>> | undefined;
  /** How often Core was started. */
  launches = 0;
  private readonly samplesPath: string;

  private constructor(
    readonly directory: string,
    readonly layout: CoreLayout,
    readonly redisServer: Awaited<ReturnType<typeof createIsolatedRedis>>,
    /** Between Core and Redis. The harness reads Redis directly. */
    readonly redisProxy: Awaited<ReturnType<typeof createRedisFaultProxy>>,
    readonly redis: Redis,
    readonly model: ScriptedModel,
    readonly disk: SmallDisk | undefined,
    root: string,
    private readonly webRoot: string | undefined,
  ) {
    this.root = root;
    this.samplesPath = path.join(directory, "samples.ndjson");
  }

  static async start(options: StressOptions = {}): Promise<StressCore> {
    const cleanup = new AsyncDisposableStack();
    try {
      const directory = await caseDirectory(cleanup);
      await mkdir(path.join(directory, "tmp"));
      const server = await createIsolatedRedis();
      cleanup.defer(() => server.close());
      const proxy = await createRedisFaultProxy(server.url);
      cleanup.defer(() => proxy.close());
      const redis = new Redis(server.url, { maxRetriesPerRequest: null });
      redis.on("error", () => {});
      cleanup.defer(() => redis.disconnect());
      const model = new ScriptedModel().start();
      cleanup.defer(() => model.stop());
      const {
        root = process.env.LILAC_STRESS_ROOT ?? REPO_ROOT,
        diskBytes,
        webRoot,
        ...config
      } = options;
      const layout = await prepareCore(directory, { ...config, modelUrl: model.url });
      await writeToolsShim(layout, root);
      const disk = diskBytes ? await mountSmallDisk(layout.dataDir, diskBytes) : undefined;
      if (disk) cleanup.defer(() => disk.close());
      if (webRoot) await mkdir(path.join(root, WEB_BUILD), { recursive: true });
      const core = new StressCore(
        directory,
        layout,
        server,
        proxy,
        redis,
        model,
        disk,
        root,
        webRoot,
      );
      cleanup.defer(() => core.kill());
      if (!(await core.launch(30_000)))
        throw new Error(`Core did not become ready:\n${await core.log()}`);
      core.cleanup = cleanup.move();
      return core;
    } catch (error) {
      await cleanup.disposeAsync();
      throw error;
    }
  }

  get pid(): number {
    return this.running.pid;
  }

  get startMs(): number {
    return this.running.startMs;
  }

  get exitCode(): number | null {
    return this.running.child.exitCode;
  }

  get exited(): Promise<number> {
    return this.running.child.exited;
  }

  private get running(): Launched {
    if (!this.launched) throw new Error("Core was not launched");
    return this.launched;
  }

  /** Returns whether Core became ready. */
  async launch(timeoutMs: number): Promise<boolean> {
    const began = performance.now();
    this.launches += 1;
    this.credentials = undefined;
    const log = Bun.file(path.join(this.directory, `core-${this.launches}.log`));
    const child = Bun.spawn(
      [
        ...inScope(this.directory, String(this.launches), [
          `MemoryMax=${MEMORY_LIMIT}`,
          "MemorySwapMax=0",
        ]),
        ...(this.disk?.enter ?? []),
        "bwrap",
        "--dev-bind",
        "/",
        "/",
        "--die-with-parent",
        "--bind",
        path.join(this.directory, "tmp"),
        "/tmp",
        ...(this.webRoot ? ["--ro-bind", this.webRoot, path.join(this.root, WEB_BUILD)] : []),
        "--unsetenv",
        "DBUS_SESSION_BUS_ADDRESS",
        "--unsetenv",
        "XDG_RUNTIME_DIR",
        process.execPath,
        "--no-env-file",
        path.join(this.root, "apps/core/src/runtime/main.ts"),
      ],
      {
        cwd: this.directory,
        env: {
          ...this.layout.env,
          REDIS_URL: this.redisProxy.url,
          // Without it, each start of Core runs git in this checkout, and a crash can leave the lock of
          // the index behind.
          LILAC_BUILD_COMMIT: "stress",
          DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
          XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
        },
        stdout: log,
        stderr: log,
      },
    );
    this.launched = { child, pid: child.pid, cgroup: "", startMs: 0 };
    const { pid, cgroup } = await this.coreProcess(child);
    this.launched = { child, pid, cgroup, startMs: 0 };
    this.countInstructions(pid);
    const ready = await poll(async () => {
      if (child.exitCode !== null) return true;
      return fetch(`${this.layout.toolUrl}/readyz`).then(
        (response) => response.ok,
        () => false,
      );
    }, timeoutMs);
    if (!ready || child.exitCode !== null) return false;
    this.launched = { child, pid, cgroup, startMs: performance.now() - began };
    this.sampler?.kill();
    this.sampler = Bun.spawn([
      ...inScope(this.directory, `sampler-${this.launches}`),
      process.execPath,
      path.join(import.meta.dir, "sampler.ts"),
      `${this.layout.toolUrl}/versionz`,
      this.samplesPath,
      String(pid),
    ]);
    return true;
  }

  private countInstructions(pid: number): void {
    this.counter?.child.kill();
    this.counter = undefined;
    if (!Bun.which("perf")) return;
    const file = path.join(this.directory, `instructions-${this.launches}.csv`);
    const events = ["-e", "instructions:u", "-I", "100", "-x", ",", "-o", file];
    const child = Bun.spawn(["perf", "stat", ...events, "-p", String(pid)], {
      stdout: "ignore",
      stderr: "ignore",
    });
    this.counter = { child, path: file };
  }

  /**
   * Work done so far. CPU time varies by more than 2 times on a busy machine, so growth uses
   * instructions, and written bytes where the machine has no counters.
   */
  async work(): Promise<{ instructions: number | null; writtenBytes: number }> {
    const io = await readFile(`/proc/${this.pid}/io`, "utf8").catch(() => "");
    const writtenBytes = Number(/^wchar: (\d+)$/mu.exec(io)?.[1] ?? 0);
    const { counter } = this;
    if (!counter) return { instructions: null, writtenBytes };
    const intervals = async () =>
      (await readFile(counter.path, "utf8").catch(() => ""))
        .split("\n")
        .slice(0, -1)
        .filter((line) => line && !line.startsWith("#"))
        .map((line) => Number(line.split(",")[1]));
    const { length } = await intervals();
    let counts: number[] = [];
    // The interval that is running now ends with the next line.
    await poll(async () => {
      counts = await intervals();
      return counts.length > length + 1 || counter.child.exitCode !== null;
    }, 5_000);
    if (counts.length === 0 || counts.some(Number.isNaN))
      return { instructions: null, writtenBytes };
    return { instructions: counts.reduce((total, count) => total + count, 0), writtenBytes };
  }

  /** The spawned process becomes bwrap, which does not pass signals on. */
  private async coreProcess(child: Bun.Subprocess): Promise<{ pid: number; cgroup: string }> {
    let found = { pid: child.pid, cgroup: "" };
    await poll(async () => {
      if (child.exitCode !== null) return true;
      const listed = await readFile(`/proc/${child.pid}/cgroup`, "utf8").catch(() => "");
      const cgroup = listed.trim().slice("0::".length);
      for (const pid of await coreScopePids(this, cgroup)) {
        const command = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
        if (!command.split("\0")[2]?.endsWith("runtime/main.ts")) continue;
        found = { pid, cgroup };
        return true;
      }
      return false;
    }, 10_000);
    return found;
  }

  /** Asks Core to stop, and returns how long it took and its exit code. */
  async terminate(timeoutMs = 60_000): Promise<{ ms: number; code: number | null }> {
    const began = performance.now();
    if (this.exitCode === null) process.kill(this.pid, "SIGTERM");
    await poll(() => this.exitCode !== null, timeoutMs);
    return { ms: performance.now() - began, code: this.exitCode };
  }

  async leftoverProcesses(): Promise<string[]> {
    const pids = await coreScopePids(this, this.running.cgroup);
    return Promise.all(
      pids.map(async (pid) =>
        (await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => `${pid}`)).replaceAll(
          "\0",
          " ",
        ),
      ),
    );
  }

  async leftoverTemporaryFiles(): Promise<string[]> {
    return readdir(path.join(this.directory, "tmp"));
  }

  async openSession(): Promise<NativeSession> {
    const olderServer = this.root !== REPO_ROOT;
    this.credentials ??= await login(this.layout.nativeUrl);
    return NativeSession.open(this.layout.nativeUrl, { olderServer }, this.credentials);
  }

  /** Samples from `since` on, once a probe that started after this call has returned. */
  async samples(since: number): Promise<Sample[]> {
    const now = Date.now();
    let samples: Sample[] = [];
    await poll(async () => {
      const text = await readFile(this.samplesPath, "utf8").catch(() => "");
      samples = text
        .slice(0, text.lastIndexOf("\n") + 1)
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Sample)
        .filter((sample) => (sample.kind === "probe" ? sample.to : sample.at) >= since);
      return (
        this.exitCode !== null ||
        samples.some((sample) => sample.kind === "probe" && sample.from >= now)
      );
    }, 180_000);
    return samples;
  }

  async redisBytes(): Promise<number> {
    const keys = await this.redis.keys("lilac:*");
    const pipeline = this.redis.pipeline();
    for (const key of keys) pipeline.memory("USAGE", key, "SAMPLES", 0);
    const sizes = (await pipeline.exec()) ?? [];
    return sizes.reduce((total, [, size]) => total + Number(size ?? 0), 0);
  }

  async deadLetters(): Promise<number> {
    return (await this.redis.keys("lilac:event-bus:dead-letter*")).length;
  }

  /**
   * The consumer groups of a stream, with how many entries each took and did not acknowledge, or has not
   * read. The latter is 0 while Redis cannot tell, as for a group that was moved within its stream.
   */
  async groups(stream: string): Promise<{ name: string; pending: number; unread: number }[]> {
    const groups = (await this.redis.xinfo("GROUPS", stream)) as unknown[][];
    return groups.map((group) => {
      const field = (name: string) => group[group.indexOf(name) + 1];
      return {
        name: String(field("name")),
        pending: Number(field("pending")),
        unread: Number(field("lag")),
      };
    });
  }

  /** What the consumer groups did not read or acknowledge. Core has a reader for each of them. */
  private async openEntries(): Promise<{ group: string; pending: number; unread: number }[]> {
    const found = [];
    for (const key of await this.redis.keys("lilac:event-bus:*")) {
      if ((await this.redis.type(key)) !== "stream") continue;
      for (const { name, pending, unread } of await this.groups(key))
        if (pending + unread > 0) found.push({ group: `${key} ${name}`, pending, unread });
    }
    return found;
  }

  /** Where this process sees Core's data directory. */
  get dataDir(): string {
    return this.disk?.path ?? this.layout.dataDir;
  }

  async databases(): Promise<string[]> {
    const files = await Array.fromAsync(new Bun.Glob("**/*.{db,sqlite3}").scan(this.dataDir));
    return files.toSorted();
  }

  read<T>(file: string, query: (db: Database) => T): T {
    const db = this.disk
      ? new Database(this.copyFromDisk(this.disk, file))
      : new Database(path.join(this.dataDir, file), { readonly: true });
    try {
      db.run("PRAGMA busy_timeout=20000");
      return query(db);
    } finally {
      db.close();
    }
  }

  /**
   * SQLite resolves the link to the other namespace and would open the directory under the disk, so a
   * process on the disk reads the database, with its WAL, in one transaction.
   */
  private copyFromDisk(disk: SmallDisk, file: string): string {
    const target = path.join(this.directory, "copies", file);
    const script = `import { Database } from "bun:sqlite";
      const [source, target] = process.argv.slice(-2);
      const db = new Database(source, { readonly: true });
      db.run("PRAGMA busy_timeout=20000");
      await Bun.write(target, db.serialize());`;
    const source = path.join(this.layout.dataDir, file);
    const copy = Bun.spawnSync([...disk.enter, process.execPath, "-e", script, source, target]);
    if (copy.exitCode !== 0) throw new Error(`Cannot read ${file}: ${copy.stderr}`);
    return target;
  }

  async sqliteBytes(): Promise<number> {
    let bytes = 0;
    for (const file of await this.databases())
      bytes += this.read(file, (db) => {
        const pragma = (name: string) =>
          Object.values(db.query<Record<string, number>, []>(`PRAGMA ${name}`).get() ?? {})[0] ?? 0;
        return (pragma("page_count") - pragma("freelist_count")) * pragma("page_size");
      });
    return bytes;
  }

  unfinishedRequests(): number {
    return this.read("request-delivery.db", (db) =>
      Number(
        db
          .query<{ count: number }, []>(
            "SELECT count(*) AS count FROM request_delivery_records WHERE state <> 'terminal'",
          )
          .get()?.count,
      ),
    );
  }

  /**
   * Waits until Core has handled every event. Returns what is left when that has not become less for
   * `timeoutMs`. Redis syncs each write here, so a long backlog takes minutes on a busy disk.
   */
  async unhandled(timeoutMs: number): Promise<string | undefined> {
    let left = "";
    let least = Infinity;
    // The last event of a request comes a moment after the client sees its end.
    let quiet = 0;
    const began = performance.now();
    let progressed = began;
    while (this.exitCode === null && quiet <= 5) {
      const entries = await this.openEntries();
      const requests = this.unfinishedRequests();
      const open = entries.reduce((sum, { pending, unread }) => sum + pending + unread, requests);
      if (open < least) {
        least = open;
        progressed = performance.now();
      }
      if (open > 0) {
        const groups = entries.map((e) => `${e.group}: ${e.pending} pending, ${e.unread} unread`);
        left = `${requests} unfinished requests, entries: ${groups.join(", ") || "none"}`;
        if (performance.now() - progressed > timeoutMs) return left;
      }
      quiet = open === 0 ? quiet + 1 : 0;
      // test-wait-justification: another process has no signal to await, so its state is polled
      await Bun.sleep(20);
    }
    const waitedMs = performance.now() - began;
    if (waitedMs > 5_000) console.log(`waited ${Math.round(waitedMs)} ms for ${left}`);
    return undefined;
  }

  /** What Core logged from its first fatal error on, or else its last lines, without stack traces. */
  async log(): Promise<string> {
    const file = Bun.file(path.join(this.directory, `core-${this.launches}.log`));
    const logged = (await file.text().catch(() => "")).trimEnd().split("\n");
    const lines = logged.filter((line) => !/^\S+\s+\[\w+\]\s+\[[^\]]+\]\s{2,}/u.test(line));
    const fatal = lines.findIndex((line) => line.includes("Fatal process error"));
    return lines.slice(fatal < 0 ? -5 : fatal).join("\n");
  }

  /** Replies that Core's own schema rejected. The caller can take such an error for a lost connection. */
  async rejectedReplies(): Promise<string[]> {
    const names = Array.from({ length: this.launches }, (_, index) => `core-${index + 1}.log`);
    const logs = await Promise.all(
      names.map((name) => Bun.file(path.join(this.directory, name)).text()),
    );
    return logs.join("\n").match(/native reply rejected by its own schema \{[^}]*\}/gu) ?? [];
  }

  async kill(): Promise<void> {
    this.sampler?.kill();
    this.counter?.child.kill();
    if (!this.launched) return;
    if (this.exitCode === null) process.kill(this.pid, "SIGKILL");
    for (const pid of await coreScopePids(this, this.running.cgroup)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    await this.exited;
  }

  async close(): Promise<void> {
    await this.cleanup?.disposeAsync();
  }
}
