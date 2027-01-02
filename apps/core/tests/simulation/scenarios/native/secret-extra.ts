import path from "node:path";
import { installRunner } from "../../models/runner/install";
import { CommandHost } from "../../models/runner/process";
import { ASK_SECRET } from "../../models/tools/plan-secrets";
import { loadToolProduction } from "../../models/tools/production";
import { SecretAgent } from "../../models/tools/secret-agent";
import { callsNamedIn } from "../../models/tools/steps";
import { startCoreTools } from "../../models/tools/toolset";
import { createWorkspace } from "../../models/tools/workspace";
import type { Production } from "../../production";
import { toolChecks } from "../core/tool-checks";
import { toolJobChecks } from "../core/tool-job-checks";
import { NONE, type Extra, type Users } from "./extras";
import { SecondThoughts } from "./second-thoughts";
import { SecretAges } from "./secret-ages";
import { SecretCards } from "./secret-cards";
import { SecretFiles } from "./secret-files";
import { SecretPlaces } from "./secret-places";
import { SecretResults } from "./secret-results";
import { SecretUsers } from "./secret-users";
import { SecretValues } from "./secret-values";
import type { NativeState } from "./state";

type SecretProduction = typeof import("@stanley2058/lilac-execution/requested-secrets");

function loadSecrets({ root }: Production): Promise<SecretProduction> {
  const from = path.join(root, "apps/core");
  return import(Bun.resolveSync("@stanley2058/lilac-execution/requested-secrets", from));
}

/** An agent that asks its users for secrets with the real tool, and uses the files that it gets in commands. */
export async function secretExtra(
  state: NativeState,
  production: Production,
  users: Users,
): Promise<Extra> {
  const { simulation, directory, model } = state;
  const tools = await loadToolProduction(production);
  const secrets = await loadSecrets(production);
  const values = new SecretValues();
  const places = new SecretPlaces(state, values, users.scene);
  const thoughts = new SecondThoughts(state, users);
  const agent = new SecretAgent(
    simulation,
    ({ id, toolName }) => {
      if (toolName === ASK_SECRET) thoughts.offer(id, id.split("/")[0]!);
    },
    (prompt) => places.note("prompt", JSON.stringify(prompt)),
  );
  model.extension = agent;
  const workspace = createWorkspace(directory);
  const host = new CommandHost(simulation, directory);
  const { runner: module, guestShell } = tools;
  const runner = installRunner({ host, directory, module, guestShell });
  const conversationOf = (script: string): string | undefined => {
    const message = callsNamedIn(script)[0]?.split("/")[0];
    return [...state.requests.values()].find(({ inputs }) => message && inputs.includes(message))
      ?.channel;
  };
  const cards = new SecretCards(state, values);
  const files = new SecretFiles(state, values, agent, host);
  const ages = new SecretAges(state, files, secrets.useRequestedSecrets);
  const answerers = new SecretUsers(state, cards, values, users);
  const jobs = toolJobChecks(state, agent);
  const checks = [
    thoughts,
    toolChecks(state, agent, host, workspace, { conversationOf }),
    jobs,
    cards,
    answerers,
    files,
    ages,
    new SecretResults(state, agent, cards, values, files),
    places,
  ];
  return {
    ...NONE,
    async extendCore(core) {
      places.follow(core.logger);
      const extension = await startCoreTools(core, {
        production: tools,
        workspace,
        editing: "patch",
        runs: agent.steps.runs,
        listen: (generation, handle) => host.tools.listen(generation, handle),
      });
      const sweepRequestedSecrets = async (): Promise<void> => {
        await secrets.sweepRequestedSecrets(directory);
      };
      return { ...extension, maintenance: { sweepRequestedSecrets } };
    },
    check() {
      for (const check of checks) check.check();
    },
    hasNews: (call) =>
      agent.prompts.findLast((prompt) => prompt.call === call)!.endedJobs.length > 0,
    isWaiting: () => cards.pending.length > 0,
    unfinished: () => [
      ...jobs.unfinished(),
      ...cards.unfinished(),
      ...files.unfinished(),
      ...ages.unfinished(),
    ],
    checkRest() {
      places.look();
      ages.rest();
    },
    afterFaults: () => answerers.hurry(),
    close() {
      jobs.close();
      cards.close();
      runner[Symbol.dispose]();
    },
  };
}
