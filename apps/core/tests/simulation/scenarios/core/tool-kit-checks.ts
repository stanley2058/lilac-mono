import type { ToolAgent } from "../../models/tools/agent";
import type { KitName } from "../../models/tools/kit-names";
import type { WebService } from "../../models/tools/web-service";
import { MessageHistory } from "./message-history";
import type { Check, CoreState } from "./state";
import { toolCatalogChecks } from "./tool-catalog-checks";
import { toolConfigChecks } from "./tool-config-checks";
import { toolMediaChecks } from "./tool-media-checks";
import { toolMessageChecks } from "./tool-message-checks";
import { toolPageChecks } from "./tool-page-checks";
import { toolWebChecks } from "./tool-web-checks";

/** What the tools of a kit promise besides what all tools do. */
export function toolKitChecks(
  kit: KitName,
  input: {
    readonly state: CoreState;
    readonly agent: ToolAgent;
    readonly web: WebService;
    readonly workspace: string;
  },
): readonly Check[] {
  const { state, agent, web, workspace } = input;
  const history = new MessageHistory(state.chat, () => state.simulation.executed);
  const messages = toolMessageChecks(state, agent, history);
  switch (kit) {
    case "files":
    case "questions":
      return [messages];
    case "surface":
      return [messages, toolPageChecks(state, agent, history)];
    case "lookup":
      return [messages, toolPageChecks(state, agent, history), toolCatalogChecks(state, agent)];
    case "config":
      return [toolConfigChecks(state, agent)];
    case "media":
      return [messages, toolMediaChecks(state, agent, workspace)];
    case "web":
      return [toolWebChecks(state, agent, web, workspace)];
  }
}
