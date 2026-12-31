import { syncBuiltinESMExports } from "node:module";
import timers from "node:timers";
import timersPromises from "node:timers/promises";
import type { Generation } from "../../engine/simulation";
import { running } from "../../engine/globals";

/**
 * What discord.js takes from its host when it loads, and therefore outside a case: its timers, `fetch` and
 * `WebSocket`. Each stays one function that asks at every call whose code calls. Code outside every simulated
 * instance gets what the host has.
 */

/** What `fetch` returns, as far as discord.js reads it. */
export type NetworkResponse = {
  readonly status: number;
  readonly statusText: string;
  readonly ok: boolean;
  readonly headers: Headers;
  readonly bodyUsed: boolean;
  readonly body: null;
  json(): Promise<unknown>;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
};

export type NetworkRequest = {
  readonly method?: string;
  readonly body?: unknown;
  readonly headers?: unknown;
  readonly signal?: AbortSignal;
};

/** The network of one simulated instance. */
export type SimulatedNetwork = {
  request(url: string, options: NetworkRequest): Promise<NetworkResponse>;
  connect(url: string): object;
};

const networks = new WeakMap<Generation, SimulatedNetwork>();

export function simulateNetwork(generation: Generation, network: SimulatedNetwork): void {
  networks.set(generation, network);
}

function networkOf(what: string): SimulatedNetwork | undefined {
  const generation = running.getStore();
  if (!generation) return undefined;
  generation.requireLive(what);
  return networks.get(generation) ?? generation.unsupported(what);
}

type Callable = (...args: never[]) => unknown;

/**
 * discord.js keeps the functions that it finds when it loads, so what engine/timer-modules.ts installs for a case
 * does not reach it. `globalThis` has the timers of the case while an instance runs.
 */
function installTimers(): void {
  const names = [
    "setTimeout",
    "clearTimeout",
    "setInterval",
    "clearInterval",
    "setImmediate",
    "clearImmediate",
  ] as const;
  for (const name of names) {
    const host = timers[name] as Callable;
    const dispatch = (...args: never[]): unknown =>
      running.getStore() ? (globalThis[name] as Callable)(...args) : host(...args);
    Object.assign(timers, { [name]: dispatch });
  }
  const host = timersPromises.setTimeout;
  const wait = <T>(ms?: number, value?: T, options: { signal?: AbortSignal } = {}): Promise<T> => {
    if (!running.getStore()) return host(ms, value, options);
    const { signal } = options;
    return new Promise((resolve, reject) => {
      const abort = (): void => {
        clearTimeout(timer);
        reject(new DOMException("The operation was aborted", "AbortError"));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", abort);
        resolve(value as T);
      }, ms);
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
  };
  Object.assign(timersPromises, { setTimeout: wait });
  syncBuiltinESMExports();
}

/** @discordjs/ws keeps the class that it finds when it loads. */
const loadedEarlier = Object.keys(require.cache).some((file) => /@discordjs\/ws\//u.test(file));

function installWebSocket(): void {
  globalThis.WebSocket = new Proxy(globalThis.WebSocket, {
    construct(target, args: [string], newTarget) {
      const network = networkOf("WebSocket");
      return network?.connect(args[0]) ?? Reflect.construct(target, args, newTarget);
    },
  });
}

type RestModule = {
  readonly DefaultRestOptions: { makeRequest: unknown };
};
const patched = new WeakSet<object>();

/** Every client of discord.js copies these options, so one can also change them after it has loaded. */
export function interceptRequests({ DefaultRestOptions }: RestModule): void {
  if (loadedEarlier) {
    throw new Error(
      "discord.js was loaded before the simulator, so it has the WebSocket of the host. Preload " +
        "apps/core/tests/simulation/models/discord/host-modules.ts, as apps/core/bunfig.toml does.",
    );
  }
  if (patched.has(DefaultRestOptions)) return;
  patched.add(DefaultRestOptions);
  const host = DefaultRestOptions.makeRequest as Callable;
  DefaultRestOptions.makeRequest = (url: never, options: never) =>
    networkOf("fetch")?.request(url, options) ?? host(url, options);
}

installTimers();
installWebSocket();
