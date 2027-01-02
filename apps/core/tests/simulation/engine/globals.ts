import { AsyncLocalStorage } from "node:async_hooks";
import nodeCrypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import type { Generation } from "./simulation";
import { installTimerModules } from "./timer-modules";

/** The life whose code runs. */
class RunningLife extends AsyncLocalStorage<Generation> {
  override run<R, Args extends unknown[]>(
    life: Generation | undefined,
    act: (...args: Args) => R,
    ...args: Args
  ): R {
    life?.simulation.lifeActs();
    return super.run(life!, act, ...args);
  }
}

export const running = new RunningLife();

const host = {
  Date: globalThis.Date,
  dateNow: Date.now,
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  setInterval: globalThis.setInterval,
  clearInterval: globalThis.clearInterval,
  setImmediate: globalThis.setImmediate,
  clearImmediate: globalThis.clearImmediate,
  queueMicrotask: globalThis.queueMicrotask,
  sleep: Bun.sleep,
  sleepSync: Bun.sleepSync,
  atomicsWait: Atomics.wait,
  hrtime: process.hrtime,
  processUptime: process.uptime,
  spawn: Bun.spawn,
  serve: Bun.serve,
  now: performance.now.bind(performance),
  performanceNow: performance.now,
  pid: Object.getOwnPropertyDescriptor(process, "pid")!,
  randomUUID: crypto.randomUUID,
  getRandomValues: crypto.getRandomValues,
  nodeRandomUUID: nodeCrypto.randomUUID,
  randomBytes: nodeCrypto.randomBytes,
  math: globalThis.Math,
  random: Math.random,
  abortTimeout: AbortSignal.timeout,
};

export const hostNow = host.now;

/** Every promise that is ready runs its continuations before the host reaches its next macrotask. */
export function hostTurn(): Promise<void> {
  return new Promise((resolve) => host.setImmediate(resolve));
}

export function hostSleep(ms: number): Promise<void> {
  return host.sleep(ms);
}

let currentSleep: (ms: number | Date) => Promise<void> = host.sleep;
let currentDateNow: () => number = host.dateNow;

/** Production modules keep what they find of these when they load, so both stay the same functions. */
Bun.sleep = (ms) => currentSleep(ms);
Date.now = () => currentDateNow();

export type SimulatedProgram = (command: readonly string[]) => unknown;
const programs = new WeakMap<Generation, SimulatedProgram>();

/** Runs what this instance starts with `Bun.spawn` as part of the simulation. */
export function simulateSpawn(generation: Generation, program: SimulatedProgram): void {
  programs.set(generation, program);
}

/** Runs one program in a way of its own. What else the instance starts stays as it was. */
export function simulateProgram(
  generation: Generation,
  name: string,
  program: SimulatedProgram,
): void {
  const others = programs.get(generation);
  simulateSpawn(generation, (command) => {
    if (command[0] === name) return program(command);
    return others?.(command) ?? generation.unsupported(`Bun.spawn of ${command.join(" ")}`);
  });
}

export type SimulatedServer = (options: object) => unknown;
const servers = new WeakMap<Generation, SimulatedServer>();

/** Gives this instance the server that it starts with `Bun.serve`. */
export function simulateServe(generation: Generation, serve: SimulatedServer): void {
  servers.set(generation, serve);
}

const immediates = new WeakMap<Generation, (callback: () => void) => void>();

/** Takes over `setImmediate`, for an instance in which only one simulated service uses it. */
export function simulateImmediate(
  generation: Generation,
  schedule: (callback: () => void) => void,
): void {
  immediates.set(generation, schedule);
}

/** Production writes it into the names of its consumers. */
const SIMULATED_PID = 1_000;

let foreignCall: (source: string) => void = () => {};

/**
 * The instance whose code calls. Code outside every instance belongs to the host, such as another test in
 * this process, and gets the host's own function.
 */
function owner(source: string): Generation | undefined {
  const generation = running.getStore();
  if (!generation) {
    foreignCall(source);
    return undefined;
  }
  generation.requireLive(source);
  return generation;
}

let isLogging = false;

/** Lets a logger put the time before its line. Whether somebody reads the logs must change nothing in a case. */
export function whileLogging(write: () => void): void {
  const wasLogging = isLogging;
  isLogging = true;
  try {
    write();
  } finally {
    isLogging = wasLogging;
  }
}

function readClock(source: string, clock: "wallNow" | "uptime"): number | undefined {
  if (isLogging) return running.getStore()?.[clock]();
  const generation = owner(source);
  const shown = generation?.[clock]();
  generation?.lookedAtClock();
  return shown;
}

/** Nothing virtual can happen while the thread of the host sleeps. */
function refuseBlocking<Call extends (...args: never[]) => unknown>(source: string, call: Call) {
  return ((...args: Parameters<Call>) => {
    const generation = owner(source);
    return generation ? generation.unsupported(source) : call(...args);
  }) as Call;
}

function virtualHrtime(): typeof process.hrtime {
  const nanoseconds = () => {
    const uptime = readClock("process.hrtime", "uptime");
    return uptime === undefined ? host.hrtime.bigint() : BigInt(uptime) * 1_000_000n;
  };
  const hrtime = (since: readonly [number, number] = [0, 0]): [number, number] => {
    const past = nanoseconds() - (BigInt(since[0]) * 1_000_000_000n + BigInt(since[1]));
    return [Number(past / 1_000_000_000n), Number(past % 1_000_000_000n)];
  };
  return Object.assign(hrtime, { bigint: nanoseconds });
}

class VirtualTimer {
  handle: { cancel(): void } | undefined;

  constructor(
    private readonly generation: Generation,
    private readonly callback: () => void,
    private readonly delay: number,
    private readonly repeats: boolean,
  ) {
    this.arm();
  }

  private arm(): void {
    this.handle = this.generation.timer(this.repeats ? "interval" : "timeout", this.delay, () => {
      this.handle = undefined;
      if (this.repeats) this.arm();
      this.callback();
    });
  }

  cancel(): void {
    this.handle?.cancel();
    this.handle = undefined;
  }

  refresh(): this {
    this.cancel();
    this.arm();
    return this;
  }

  ref(): this {
    return this;
  }

  unref(): this {
    return this;
  }

  hasRef(): boolean {
    return true;
  }

  close(): void {
    this.cancel();
  }

  [Symbol.dispose](): void {
    this.cancel();
  }
}

function timerDelay(ms: unknown): number {
  const delay = Number(ms);
  return delay >= 1 && delay <= 2_147_483_647 ? Math.trunc(delay) : 1;
}

function startTimer(source: string, repeats: boolean, start: typeof setTimeout) {
  return (callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const generation = owner(source);
    if (!generation) return start(callback, ms, ...args);
    return new VirtualTimer(generation, () => callback(...args), timerDelay(ms), repeats);
  };
}

function cancelTimer(cancel: typeof clearTimeout) {
  return (timer: unknown) => {
    if (timer instanceof VirtualTimer) timer.cancel();
    else cancel(timer as Parameters<typeof clearTimeout>[0]);
  };
}

function wallNow(source: string): number {
  return readClock(source, "wallNow") ?? host.dateNow();
}

function virtualDate(): DateConstructor {
  return new Proxy(host.Date, {
    construct(target, args: unknown[], newTarget) {
      const values = args.length === 0 ? [wallNow("new Date()")] : args;
      return Reflect.construct(target, values, newTarget) as Date;
    },
    apply() {
      return new host.Date(wallNow("Date()")).toString();
    },
  });
}

/** The host would end with an error that a microtask throws. In production that ends the process of its instance. */
function followedMicrotask(callback: () => void): void {
  const generation = running.getStore();
  if (!generation) return host.queueMicrotask(callback);
  host.queueMicrotask(() => {
    try {
      callback();
    } catch (error) {
      generation.uncaught("a microtask", error);
    }
  });
}

function virtualAbortTimeout(ms: number): AbortSignal {
  const generation = owner("AbortSignal.timeout");
  if (!generation) return host.abortTimeout.call(AbortSignal, ms);
  const controller = new AbortController();
  generation.timer("abort", Math.max(0, Math.trunc(ms)), () =>
    controller.abort(new DOMException("The operation timed out.", "TimeoutError")),
  );
  return controller.signal;
}

function virtualSleep(ms: number | Date): Promise<void> {
  const generation = owner("Bun.sleep");
  if (!generation) return host.sleep(ms);
  const delay = typeof ms === "number" ? ms : ms.getTime() - generation.wallNow();
  return new Promise((resolve) => {
    generation.timer("sleep", Math.max(0, Math.trunc(delay)), resolve);
  });
}

/** As `node:child_process` hands it over. */
type HostCommand = Parameters<typeof Bun.spawn>[0] & { readonly cmd: string[] };

/** Programs that only read their files. Whoever lets production start one makes the driver wait for its end. */
const HOST_PROGRAMS = ["ffmpeg", "ffprobe"];

function spawnForReal(generation: Generation, command: HostCommand): unknown {
  const program = command.cmd[0]!.split("/").at(-1)!;
  if (!HOST_PROGRAMS.includes(program)) return generation.unsupported(`the program ${program}`);
  return host.spawn(command);
}

function virtualSpawn(command: readonly string[], options: object): unknown {
  const generation = owner("Bun.spawn");
  if (!generation) return host.spawn([...command], options);
  generation.requireRunning("Bun.spawn");
  if (!Array.isArray(command)) return spawnForReal(generation, command as unknown as HostCommand);
  const program = programs.get(generation);
  if (!program) return generation.unsupported(`Bun.spawn of ${command.join(" ")}`);
  return program(command);
}

function virtualServe(options: object): unknown {
  const generation = owner("Bun.serve");
  if (!generation) return Reflect.apply(host.serve, Bun, [options]);
  generation.requireRunning("Bun.serve");
  return servers.get(generation)?.(options) ?? generation.unsupported("Bun.serve");
}

/**
 * Replaces what the host gives a process to tell time, wait and draw identities. A call goes to the
 * simulated instance whose code makes it.
 */
export function installVirtualGlobals(onForeignCall: (source: string) => void): Disposable {
  foreignCall = onForeignCall;
  const bun = Bun as { spawn: unknown; serve: unknown };
  Object.assign(globalThis, {
    Date: virtualDate(),
    setTimeout: startTimer("setTimeout", false, host.setTimeout),
    clearTimeout: cancelTimer(host.clearTimeout),
    setInterval: startTimer("setInterval", true, host.setInterval as typeof setTimeout),
    clearInterval: cancelTimer(host.clearInterval as typeof clearTimeout),
    setImmediate: (callback: (...args: unknown[]) => void, ...args: unknown[]) => {
      const generation = owner("setImmediate");
      if (!generation) return host.setImmediate(callback, ...args);
      const schedule = immediates.get(generation);
      if (schedule) return schedule(() => callback(...args));
      return new VirtualTimer(generation, () => callback(...args), 0, false);
    },
    clearImmediate: cancelTimer(host.clearImmediate as unknown as typeof clearTimeout),
    queueMicrotask: followedMicrotask,
  });
  const timerModules = installTimerModules(owner);
  currentSleep = virtualSleep;
  currentDateNow = () => wallNow("Date.now");
  Bun.sleepSync = refuseBlocking("Bun.sleepSync", host.sleepSync);
  Atomics.wait = refuseBlocking("Atomics.wait", host.atomicsWait);
  process.hrtime = virtualHrtime();
  process.uptime = () => {
    const uptime = readClock("process.uptime", "uptime");
    return uptime === undefined ? host.processUptime.call(process) : uptime / 1_000;
  };
  bun.spawn = virtualSpawn;
  bun.serve = virtualServe;
  performance.now = () => readClock("performance.now", "uptime") ?? host.now();
  crypto.randomUUID = () => owner("crypto.randomUUID")?.uuid() ?? host.randomUUID.call(crypto);
  crypto.getRandomValues = ((array: Uint8Array) => {
    const generation = owner("crypto.getRandomValues");
    if (!generation) return host.getRandomValues.call(crypto, array);
    generation.fill(array);
    return array;
  }) as typeof crypto.getRandomValues;
  nodeCrypto.randomUUID = () => owner("node:crypto randomUUID")?.uuid() ?? host.nodeRandomUUID();
  nodeCrypto.randomBytes = ((size: number, callback?: unknown) => {
    const generation = owner("node:crypto randomBytes");
    if (!generation) return Reflect.apply(host.randomBytes, nodeCrypto, [size, callback]);
    if (callback) return generation.unsupported("randomBytes with a callback");
    const bytes = Buffer.alloc(size);
    generation.fill(bytes);
    return bytes;
  }) as typeof nodeCrypto.randomBytes;
  syncBuiltinESMExports();
  // `just-bash` freezes the object that the host gives, for every later test of the process.
  globalThis.Math = Object.defineProperties(
    {},
    {
      ...Object.getOwnPropertyDescriptors(host.math),
      random: { value: () => owner("Math.random")?.random() ?? host.random() },
    },
  ) as Math;
  AbortSignal.timeout = virtualAbortTimeout;
  Object.defineProperty(process, "pid", {
    configurable: true,
    get: () => (running.getStore() ? SIMULATED_PID : host.pid.value),
  });

  return {
    [Symbol.dispose]() {
      foreignCall = () => {};
      Object.assign(globalThis, {
        Date: host.Date,
        setTimeout: host.setTimeout,
        clearTimeout: host.clearTimeout,
        setInterval: host.setInterval,
        clearInterval: host.clearInterval,
        setImmediate: host.setImmediate,
        clearImmediate: host.clearImmediate,
        queueMicrotask: host.queueMicrotask,
      });
      timerModules[Symbol.dispose]();
      currentSleep = host.sleep;
      currentDateNow = host.dateNow;
      Bun.sleepSync = host.sleepSync;
      Atomics.wait = host.atomicsWait;
      process.hrtime = host.hrtime;
      process.uptime = host.processUptime;
      bun.spawn = host.spawn;
      bun.serve = host.serve;
      performance.now = host.performanceNow;
      crypto.randomUUID = host.randomUUID;
      crypto.getRandomValues = host.getRandomValues;
      nodeCrypto.randomUUID = host.nodeRandomUUID;
      nodeCrypto.randomBytes = host.randomBytes;
      syncBuiltinESMExports();
      globalThis.Math = host.math;
      AbortSignal.timeout = host.abortTimeout;
      Object.defineProperty(process, "pid", host.pid);
    },
  };
}
