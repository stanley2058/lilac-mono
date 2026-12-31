import type { Scenario } from "../engine/run-case";
import type { Conduct } from "../models/model-conduct";
import { core } from "./core";

/**
 * What else a model does in some cases. A subagent may say nothing for only two thirds as long as its parent, which is
 * less than a slow model takes. When a conversation gets too long, the summary has no orders, so the agent gives them
 * again.
 */
const HABITS = {
  runs: ["together", "failing", "spare", "slow"],
  subagents: ["together", "failing", "spare"],
} as const satisfies Readonly<Record<string, readonly Conduct[]>>;

/**
 * Core with agents that have subagents, or with workflows that users and triggers start and stop. In a scenario of
 * their own, they take no cases from the others.
 */
export const workers: Scenario = {
  ...core,
  name: "workers",
  share: 2,
  parameters: (random) => {
    const parameters = core.parameters(random);
    const extra = random() < 0.5 ? "subagents" : "runs";
    const habits = HABITS[extra];
    const habit = habits[Math.floor(random() * habits.length)]!;
    return { ...parameters, extra, editing: "patch", conduct: random() < 0.3 ? habit : "plain" };
  },
  exhaustive: [],
  // The runs that a trigger makes up for after a long downtime can all go on at one instant.
  limits: { ...core.limits, eventsPerInstant: 30_000 },
  // Whoever stops something has to find agents that would work on for a while.
  rates: {
    ...core.rates,
    time: [0, 0.4, 0.7],
    works: [0.7],
    quit: [0, 0.5],
    cancel: [0, 0.5],
    hold: [0, 0.5],
    resume: [0.7],
    least: [0.7],
    word: [0, 0.8],
  },
};
