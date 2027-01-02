import type { Parameters } from "../../engine/run-case";
import { RATES as NATIVE_RATES } from "../native/parameters";

export { SERVER_FAULTS } from "../native/parameters";

/** Who of the native surface has an account of Discord. In "changes", people link and unlink theirs meanwhile. */
export const LINKS = ["owner", "both", "nobody", "changes"] as const;

export const SIMPLEST: Parameters = {
  links: "owner",
  people: 1,
  channels: 1,
  mode: "mention",
  messages: 1,
  turns: 0,
  actions: 1,
  redis: "blips",
  server: "steady",
  chat: "steady",
  provider: "steady",
  stops: "never",
  clock: "steady",
  heartbeat: "off",
};

/** What both scenarios have means the same here. A joined Core has more events, so it has the rarer faults. */
export const RATES: Readonly<Record<string, readonly number[]>> = {
  ...NATIVE_RATES,
  post: [0, 0.3, 0.8],
  gateway: [0, 0, 0.01, 0.05],
  act: [0, 0.6, 0.9],
  regret: [0, 0.3],
  idle: [0.5],
  link: [0, 0.2, 0.5],
  account: [0.5],
  channel: [0.5],
  view: [0.3],
  under: [0.5],
  conversation: [0.5],
  tool: [0.9],
  // A message steers a run only when somebody asks for it while that run works.
  tools: [0.3, 0.6],
  what: [0.1, 0.3],
  time: [0.5, 0.8],
};

export function parametersOf(random: () => number): Parameters {
  const pick = <T>(...values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
  const rarely = <T>(usual: T, other: T): T => (random() < 1 / 6 ? other : usual);
  return {
    links: pick("owner", "owner", "both", "nobody", "changes"),
    people: pick(1, 2),
    channels: pick(1, 1, 2),
    mode: pick("mention", "active", "direct"),
    messages: pick(1, 2, 3),
    turns: pick(0, 1),
    actions: pick(3, 5, 8),
    redis: pick("blips", "blips", "blips", "outages"),
    server: rarely("steady", pick("restarts", "loses", "full")),
    chat: pick("steady", "steady", "outages"),
    provider: pick("steady", "steady", "outages"),
    stops: pick("never", "never", "anytime"),
    clock: rarely("steady", "jumps"),
    heartbeat: rarely("off", pick("often", "yearly")),
  };
}

export function simplerThan(parameters: Parameters): readonly Parameters[] {
  const actions = Number(parameters.actions);
  return [
    ...Object.entries(SIMPLEST)
      .filter(([name, value]) => parameters[name] !== value)
      .map(([name, value]) => ({ ...parameters, [name]: value })),
    ...(actions > 2 ? [{ ...parameters, actions: actions - 1 }] : []),
  ];
}
