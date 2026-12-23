import type { RetryClock } from "../../src/shared/retry-temporary";

/** A clock on which a wait takes no real time. */
export function instantClock(): RetryClock & { readonly waits: number[] } {
  let now = 0;
  const waits: number[] = [];
  return {
    waits,
    now: () => now,
    sleep: async (durationMs) => {
      waits.push(durationMs);
      now += durationMs;
    },
  };
}
