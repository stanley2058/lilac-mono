import type { Generation } from "../../engine/simulation";
import type { CommandHost } from "../../models/runner/process";
import { installSsh, loadSsh } from "../../models/ssh/install";
import { SshNetwork } from "../../models/ssh/network";
import { isAtHost } from "../../models/ssh/steps";
import type { ToolAgent } from "../../models/tools/agent";
import type { AskedCall } from "../../models/tools/steps";
import { sshChecks } from "./ssh-checks";
import type { Check, CoreState } from "./state";

/** A host that the agent reaches over SSH besides that of Core. */
type SshWork = {
  /** A life of Core starts. */
  begin(generation: Generation): void;
  readonly check: Check;
  /** The directories in which a call can have worked. */
  placesOf(asked: AskedCall): readonly string[];
  close(): void;
};

export async function sshWork(
  state: CoreState,
  root: string,
  agent: ToolAgent,
  local: CommandHost,
  workspace: string,
): Promise<SshWork> {
  const production = await loadSsh(root);
  const network = new SshNetwork(state.simulation, state.directory, local);
  const installed = installSsh(network, production);
  const check = sshChecks(state, agent, network, workspace);
  return {
    begin: (generation) => installed.begin(generation),
    check,
    placesOf: ({ input }) =>
      isAtHost(input) ? network.machines.map((machine) => machine.workspace) : [workspace],
    close() {
      check.close();
      installed[Symbol.dispose]();
    },
  };
}
