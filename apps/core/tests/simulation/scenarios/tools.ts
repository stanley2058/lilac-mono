import type { Scenario } from "../engine/run-case";
import { KITS } from "../models/tools/kit-names";
import { core, safetyFor } from "./core";

/** Files and commands have the most to go wrong with, and only they meet restricted sessions and other hosts. */
const USED_KITS = [...KITS, "files", "files", "files", "files"];

/** `config` and `web` have a configuration file of their own, and in `media` users send files. */
const NEEDS: Readonly<Record<string, object>> = {
  config: { settings: "fixed" },
  web: { settings: "fixed" },
  media: { talk: "lively" },
};

/** Core with agents that use many tools, on a host that often fails them. The rest of Core has fewer faults. */
export const tools: Scenario = {
  ...core,
  name: "tools",
  share: 2,
  rates: {
    ...core.rates,
    crash: [0, 0.0005, 0.002],
    pause: [0],
    stall: [0],
    outage: [0],
    net: [0, 0.002],
    post: [0, 0.3, 0.8],
    send: [0, 0.01],
    reply: [0, 0.01],
    order: [0],
    act: [0.6, 0.9],
    wants: [0.9],
    tune: [0.5],
    tool: [0.95],
    runner: [0, 0.05, 0.2],
    work: [0, 0.05, 0.2],
    quit: [0.4],
    cut: [0, 0, 0.002],
    web: [0, 0.2, 0.5],
    sqlite: [0],
    blob: [0],
    cpu: [0],
    skew: [0],
  },
  parameters(random) {
    const pick = <T>(...values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
    const drawn = core.parameters(random);
    const parameters = {
      ...drawn,
      extra: "tools",
      editing: pick("patch", "edit", "anchors"),
      workflow: "none",
      redis: "blips",
      model: "steady",
      server: "steady",
      conduct: "plain",
    };
    const kit = pick(...USED_KITS);
    if (kit !== "files") return { ...parameters, safety: "trusted", kit, ...NEEDS[kit] };
    const host = random() < 0.25 ? "remote" : "local";
    return { ...parameters, ...safetyFor(Number(drawn.channels), pick), host, kit };
  },
  simpler: (parameters) => [
    ...core.simpler(parameters),
    ...(parameters.kit === "files" ? [] : [{ ...parameters, kit: "files" }]),
    ...(parameters.host === "remote" ? [{ ...parameters, host: "local" }] : []),
  ],
  exhaustive: [],
};
