import type { Parameters } from "../../engine/run-case";
import { PLAN_NAMES } from "./plans";

/** What a case has that names nothing else. A parameter that an older case lacks has this value too. */
export const SIMPLEST = {
  plan: "agent",
  start: "user",
  shutdown: "kill",
  shutdownAfter: 200,
  redis: "blips",
  adapter: "up",
  /** How many runs users start on their own. */
  runs: 1,
  /** How many runs can be active at once. */
  maxActive: 20,
  /** 0 is a timeout that no case reaches. */
  idleSeconds: 0,
  /** Whether a user edits the definition while its runs are active. */
  edit: "no",
  zone: "utc",
  missed: "skip",
  overlap: "coalesce",
  /** What happens to a run with a long agent once nothing disturbs the system any more. */
  finale: "none",
} as const;

export const FIRST_PLANS = ["agent", "pair", "nap", "reply"];

export function drawParameters(random: () => number): Parameters {
  const pick = <T>(...values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
  const plan = pick(pick(...FIRST_PLANS), pick(...PLAN_NAMES));
  // ioredis gives up on a command after an outage of about 20 s. Shorter ones only delay it.
  const redis = pick("blips", "blips", "blips", "outages");
  const idleSeconds = pick(0, 0, 30);
  // One reply can answer the questions of several runs, so only one run asks at a time.
  const alone = plan === "reply";
  return {
    plan,
    start: random() < 0.08 && !alone ? "mixed" : pick("user", "user", "user", "timestamp", "cron"),
    shutdown: pick("kill", "stop"),
    shutdownAfter: pick(0, 100, 200, 400),
    redis,
    // Only a wait for a reply depends on what the chat platforms say. After an outage, Core stops the
    // reader of that topic, which a silent connection holds up for good.
    adapter: alone || redis === "outages" ? "up" : pick("up", "up", "silent"),
    runs: alone ? 1 : pick(1, 1, 1, 1, 1, 2, 3),
    maxActive: pick(20, 20, 2),
    idleSeconds,
    edit: pick("no", "no", "yes"),
    zone: pick("utc", "kolkata"),
    missed: pick("skip", "each"),
    overlap: alone ? "coalesce" : pick("coalesce", "parallel"),
    finale: alone
      ? "none"
      : pick(
          "none",
          "none",
          "none",
          "none",
          "none",
          "none",
          "cancel",
          idleSeconds ? "talks" : "pause",
        ),
  };
}
