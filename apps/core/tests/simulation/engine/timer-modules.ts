import { syncBuiltinESMExports } from "node:module";
import timers from "node:timers";
import timersPromises from "node:timers/promises";
import type { Generation } from "./simulation";

type Options = { readonly signal?: AbortSignal; readonly ref?: boolean };

/** As Node ends a wait whose signal is aborted. */
function abortError(signal: AbortSignal): Error {
  const error = new Error("The operation was aborted", { cause: signal.reason });
  return Object.assign(error, { name: "AbortError", code: "ABORT_ERR" });
}

function wait<T>(
  generation: Generation,
  label: string,
  ms: number,
  value: T,
  { signal }: Options = {},
): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const abort = (): void => {
      timer.cancel();
      reject(abortError(signal!));
    };
    const timer = generation[label === "immediate" ? "after" : "timer"](label, ms, () => {
      signal?.removeEventListener("abort", abort);
      resolve(value);
    });
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/**
 * Gives simulated code virtual timers from `node:timers` and `node:timers/promises`. Production modules that have
 * loaded before see them too, because these modules pass a change on to whoever imported a name.
 */
export function installTimerModules(owner: (source: string) => Generation | undefined): Disposable {
  const originals = { timers: { ...timers }, promises: { ...timersPromises } };
  const { scheduler } = timersPromises;
  const hostScheduler = { wait: scheduler.wait, yield: scheduler.yield };
  const { setTimeout, setImmediate, setInterval } = originals.promises;
  const delayOf = (ms: number | undefined): number => Math.max(1, Math.trunc(ms ?? 1));
  Object.assign(timers, {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    setImmediate: globalThis.setImmediate,
    clearImmediate: globalThis.clearImmediate,
  });
  Object.assign(timersPromises, {
    setTimeout(ms?: number, value?: unknown, options?: Options) {
      const generation = owner("timers/promises setTimeout");
      if (!generation) return setTimeout(ms, value, options);
      return wait(generation, "timeout", delayOf(ms), value, options);
    },
    setImmediate(value?: unknown, options?: Options) {
      const generation = owner("timers/promises setImmediate");
      if (!generation) return setImmediate(value, options);
      return wait(generation, "immediate", 0, value, options);
    },
    setInterval(ms?: number, value?: unknown, options?: Options) {
      const generation = owner("timers/promises setInterval");
      if (!generation) return setInterval(ms, value, options);
      return generation.unsupported("setInterval of timers/promises");
    },
  });
  Object.assign(scheduler, {
    wait(ms: number, options?: Options) {
      const generation = owner("scheduler.wait");
      if (!generation) return Reflect.apply(hostScheduler.wait, scheduler, [ms, options]);
      return wait(generation, "timeout", delayOf(ms), undefined, options);
    },
    yield() {
      const generation = owner("scheduler.yield");
      if (!generation) return Reflect.apply(hostScheduler.yield, scheduler, []);
      return wait(generation, "immediate", 0, undefined);
    },
  });
  syncBuiltinESMExports();
  return {
    [Symbol.dispose]() {
      Object.assign(timers, originals.timers);
      Object.assign(timersPromises, originals.promises);
      Object.assign(scheduler, hostScheduler);
      syncBuiltinESMExports();
    },
  };
}
