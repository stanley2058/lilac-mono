import type { Domain } from "../../engine/decisions";
import { ARTIFACT, server, STEPS, type Maker, type PlannedCall } from "../tools/plan";
import { ALIAS } from "./network";

/** Where the agent works on the other host. */
export const REMOTE_CWD = `${ALIAS}:~/workspace`;
const PLACED = new Set(["bash", "read", "edit", "patch"]);

/** What the model does with the tools that only know the host. They run on Core's own. */
const HOST_PLANS: Readonly<Record<string, readonly Maker[]>> = {
  "probes-a-host": [() => server("ssh.probe", { host: ALIAS })],
  "lists-hosts": [() => server("ssh.hosts", {})],
};
export const HOST_STEPS = [
  ...STEPS,
  ...Object.keys(HOST_PLANS),
  "probes-a-host",
  // Core has to stop these, and a lost connection can leave it without an answer.
  "runs-too-long",
  "runs-stubborn",
] as unknown as Domain;
export const PLACES: Domain = ["local", "remote"];

export function hostPlan(kind: string): readonly Maker[] | undefined {
  return HOST_PLANS[kind];
}

/** The same call on the other host, for a tool that can work there. */
export function atHost(call: PlannedCall): PlannedCall {
  const { toolName, input } = call;
  if (toolName === "grep") {
    const file: unknown = Reflect.get(input, "path");
    return { toolName, input: { ...input, path: [REMOTE_CWD, file].filter(Boolean).join("/") } };
  }
  const isOutput = ARTIFACT.test(String(Reflect.get(input, "path")));
  const isServed = String(Reflect.get(input, "command")).startsWith("tools ");
  if (!PLACED.has(toolName) || isOutput || isServed) return call;
  return { toolName, input: { ...input, cwd: REMOTE_CWD } };
}

export function isAtHost(input: object): boolean {
  return [Reflect.get(input, "cwd"), Reflect.get(input, "path")].some((place) =>
    String(place).startsWith(REMOTE_CWD),
  );
}
