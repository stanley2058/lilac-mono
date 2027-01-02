import { installRunner } from "../../models/runner/install";
import { CommandHost } from "../../models/runner/process";
import { ToolAgent } from "../../models/tools/agent";
import { LONG_SERVICE, STEPS_WITH_JOBS, type Editing } from "../../models/tools/plan";
import { loadToolProduction } from "../../models/tools/production";
import { callsNamedIn, type AskedCall } from "../../models/tools/steps";
import { startCoreTools } from "../../models/tools/toolset";
import { createWorkspace } from "../../models/tools/workspace";
import type { Production } from "../../production";
import { installPrivateDirectories } from "../../models/runner/private-directories";
import { createOutside, safetyChecks } from "../core/safety-checks";
import { toolChecks } from "../core/tool-checks";
import { toolJobChecks } from "../core/tool-job-checks";
import { ClosedJobs } from "./closed-jobs";
import { NONE, type Extra, type Users } from "./extras";
import { NativeSafety } from "./safety";
import { SecondThoughts } from "./second-thoughts";
import type { NativeState } from "./state";
import { ToolOutputChecks } from "./tool-output-checks";

/** What goes on for longer than it takes to think again. */
const LASTING: ReadonlySet<string> = new Set([
  "starts-a-job",
  "leaves-a-service",
  LONG_SERVICE,
  "runs-slow",
  "runs-behind",
]);

/** An agent with the tools of Core, which works on files and runs commands on a simulated host. */
export async function toolExtra(
  state: NativeState,
  production: Production,
  users: Users,
): Promise<Extra> {
  const { simulation, directory, model } = state;
  const tools = await loadToolProduction(production);
  const editing = String(state.parameters.editing ?? "patch") as Editing;
  const workspace = createWorkspace(directory);
  const hasGuest = (state.parameters.safety ?? "trusted") !== "trusted";
  const safety = hasGuest ? new NativeSafety(state, users.scene) : undefined;
  const outside = safety ? createOutside(directory, workspace) : "";
  const privateDirectories = safety && installPrivateDirectories(directory);
  const thoughts = new SecondThoughts(state, users);
  const offer = ({ id, kind }: AskedCall): void => {
    if (LASTING.has(kind)) thoughts.offer(id, id.split("/")[0]!);
  };
  const agent = new ToolAgent(simulation, editing, new Set(), offer, {
    kit: { steps: STEPS_WITH_JOBS, scripts: {} },
    ...(safety ? { placeOf: (sessionId: string) => safety.placeOf(outside, sessionId) } : {}),
  });
  model.extension = agent;
  const host = new CommandHost(simulation, directory);
  const { runner: module, guestShell } = tools;
  const runner = installRunner({ host, directory, module, guestShell });
  const conversationOf = (script: string): string | undefined => {
    const [call] = callsNamedIn(script);
    const message = call?.split("/")[0];
    return [...state.requests.values()].find(({ inputs }) => message && inputs.includes(message))
      ?.channel;
  };
  const jobs = toolJobChecks(state, agent);
  const closed = new ClosedJobs(state, agent);
  const output = new ToolOutputChecks(state, agent);
  const checks = [
    thoughts,
    ...(safety ? [safety, safetyChecks(state, agent, outside, safety)] : []),
    toolChecks(state, agent, host, workspace, { conversationOf }),
    jobs,
    closed,
    output,
  ];
  return {
    ...NONE,
    extendCore: (core) =>
      startCoreTools(core, {
        production: tools,
        workspace,
        editing,
        runs: agent.steps.runs,
        listen: (generation, handle) => host.tools.listen(generation, handle),
      }),
    check() {
      for (const check of checks) check.check();
    },
    hasNews: (call) =>
      agent.prompts.findLast((prompt) => prompt.call === call)!.endedJobs.length > 0,
    unfinished: () => [...jobs.unfinished(), ...closed.unfinished(), ...output.missing()],
    close() {
      jobs.close();
      closed.close();
      safety?.close();
      privateDirectories?.[Symbol.dispose]();
      runner[Symbol.dispose]();
    },
  };
}
