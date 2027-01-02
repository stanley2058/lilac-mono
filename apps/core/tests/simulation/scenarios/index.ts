import type { Scenario } from "../engine/run-case";
import { chatScenario } from "./chat";
import { client } from "./client";
import { core } from "./core";
import { delivery } from "./delivery";
import { native } from "./native";
import { publication } from "./publication";
import { selfCheck } from "./self-check";
import { surfaces } from "./surfaces";
import { tools } from "./tools";
import { workers } from "./workers";
import { workflow } from "./workflow";

const SCENARIOS: readonly Scenario[] = [
  publication,
  delivery,
  workflow,
  core,
  tools,
  workers,
  client,
  native,
  surfaces,
  chatScenario,
];
const FOR_RUNNER_TESTS: readonly Scenario[] = [
  selfCheck("self-check", "working"),
  selfCheck("self-check-broken", "broken"),
];

export function scenarioNames(): string[] {
  return SCENARIOS.map((scenario) => scenario.name);
}

export function scenarioNamed(name: string): Scenario {
  const scenario = [...SCENARIOS, ...FOR_RUNNER_TESTS].find((candidate) => candidate.name === name);
  if (scenario) return scenario;
  throw new Error(`No scenario is named ${name}. Use one of: ${scenarioNames().join(", ")}`);
}
