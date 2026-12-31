import type { Scenario } from "../engine/run-case";
import { core } from "./core";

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
    send: [0, 0.01],
    reply: [0, 0.01],
    order: [0],
    act: [0.6, 0.9],
    wants: [0.9],
    tool: [0.95],
    runner: [0, 0.05, 0.2],
    work: [0, 0.05, 0.2],
    quit: [0.4],
    cut: [0],
    sqlite: [0],
    blob: [0],
    cpu: [0],
    skew: [0],
  },
  parameters: (random) => ({
    ...core.parameters(random),
    extra: "tools",
    editing: ["patch", "edit", "anchors"][Math.floor(random() * 3)]!,
    workflow: "none",
    redis: "blips",
    model: "steady",
    server: "steady",
    conduct: "plain",
  }),
  exhaustive: [],
};
