import type { Domain } from "../../engine/decisions";
import type { Parameters } from "../../engine/run-case";
import { EXTRAS } from "./extras";
import { SAFETIES } from "../../models/tools/safety";
import { CONDUCT_RATES, CONDUCTS, type Conduct } from "../../models/model-conduct";
import type { RedisFaultOptions } from "../../models/redis-faults";

/** What can go wrong with Redis itself. */
export const SERVER_FAULTS: Readonly<Record<string, RedisFaultOptions>> = {
  steady: {},
  restarts: { restarts: "keeps all" },
  loses: { restarts: "recent" },
  full: { full: true },
};

export const SIMPLEST: Parameters = {
  turns: 0,
  redis: "blips",
  server: "steady",
  stops: "never",
  clock: "steady",
  conduct: "plain",
  extra: "none",
};

export const RATES: Readonly<Record<string, readonly number[]>> = {
  // A case has many events. With more faults than this, Core is hardly ever there when a user wants something.
  crash: [0, 0, 0.0002, 0.001],
  cut: [0, 0, 0, 0.002],
  pause: [0, 0, 0, 0.0005],
  stall: [0, 0, 0, 0.0005],
  outage: [0, 0, 0.0002, 0.001],
  net: [0, 0, 0.001, 0.01],
  send: [0, 0.002, 0.02],
  reply: [0, 0.002, 0.02],
  lost: [0.3],
  late: [0, 0, 0.01],
  order: [0, 0.1],
  unsent: [0, 0.5],
  sqlite: [0, 0, 0, 0.001],
  file: [0, 0, 0, 0.05],
  blob: [0, 0, 0, 0.1],
  cpu: [0, 0, 0, 0.05],
  skew: [0, 0, 0.5],
  jump: [0.0005, 0.002],
  stop: [0.0002, 0.001],
  "redis-restart": [0.0002, 0.001],
  "redis-down": [0.5],
  "redis-full": [0.0005, 0.002],
  // Users who act every 100 ms never see the end of a run.
  wait: [0.6, 0.9],
  who: [0.5, 0.7],
  what: [0.5, 0.9],
  target: [0.4],
  thread: [0.6],
  typing: [0.3, 0.7],
  again: [0, 0.5],
  tools: [0, 0.5],
  steps: [0, 0.5],
  wish: [0, 0.2],
  // Nobody can steer or stop a run that takes no time.
  time: [0.2, 0.4, 0.7],
  uses: [0.5, 0.9],
  place: [0.5],
  job: [0.5, 0.8],
  mishap: [0, 0.2],
  interrupt: [0.5, 0.9],
  regret: [0.4, 0.7],
  runner: [0, 0, 0.02, 0.1],
  question: [0.5],
  answers: [0.5, 0.9],
  ...CONDUCT_RATES,
  tool: [0.5, 0.9],
  work: [0, 0, 0.02, 0.1],
  quit: [0.5],
  works: [0, 0.3],
  least: [0, 0.5],
  word: [0.2, 0.6],
  starts: [0.8],
  plan: [0.8],
  limit: [0, 0.6],
  policy: [0.7],
  gap: [0.7],
  cancel: [0, 0, 0.4],
  hold: [0, 0, 0.5],
  resume: [0.5],
  schedule: [0.6],
  hears: [0.3, 0.8],
  repeats: [0, 0.3],
  check: [0.3, 0.8],
  lookup: [0.3, 0.6],
  silence: [0.9],
  page: [0.5, 0.8],
  safety: [0.5],
  secret: [0.5, 0.9],
  // Two users, or a user and the end of a run, meet while Core writes the value.
  "new-file": [0, 0.5],
  "secret-wait": [0.5],
  "secret-guest": [0, 0.5],
  age: [0.3, 0.9],
};

export function parametersOf(random: () => number): Parameters {
  const pick = <T>(...values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
  const [plain, ...habits] = CONDUCTS;
  const extra = pick(...EXTRAS);
  return {
    turns: pick(1, 0, 3),
    actions: pick(5, 3, 4, 8),
    redis: pick("blips", "blips", "outages"),
    server: pick("steady", "steady", "steady", "steady", "restarts", "loses", "full"),
    stops: pick("never", "never", "anytime"),
    clock: pick("steady", "steady", "steady", "steady", "jumps"),
    extra,
    // The tools of the others have a time and an end of their own.
    conduct: extra === "none" ? pick<Conduct>(plain, pick(...habits)) : plain,
    ...(extra === "tools"
      ? { editing: pick("patch", "edit", "anchors"), safety: pick("trusted", ...SAFETIES) }
      : {}),
    ...(extra === "schedules" ? { lookups: pick("answer", "answer", "answer", "fail") } : {}),
  };
}

export function simplerThan(parameters: Parameters): readonly Parameters[] {
  const actions = Number(parameters.actions);
  return [
    ...Object.entries(SIMPLEST)
      .filter(([name, value]) => parameters[name] !== value)
      .map(([name, value]) => ({ ...parameters, [name]: value })),
    ...(Number(parameters.turns) > 1 ? [{ ...parameters, turns: 1 }] : []),
    ...(actions > 1 ? [{ ...parameters, actions: actions - 1 }] : []),
  ];
}

/** How many tools a message needs. */
export const TOOLS: Domain = [0, 1, 2, 3];
/** The same where the case is about what a tool begins. */
export const STEPS: Domain = [1, 2, 3, 0];
export const WISHES: Domain = ["none", "at length", "with a file"];
