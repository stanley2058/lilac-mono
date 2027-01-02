import type { Domain } from "../../engine/decisions";
import type { Act, ModelCall, Prompt, UsualAct } from "../../models/language-model";
import { ToolAgent } from "../../models/tools/agent";
import { callsIn } from "../../models/tools/prompt";
import { isHeartbeat } from "../core/heartbeat-checks";
import { FIND_SCHEDULE, LIST_SCHEDULES, surfacesKit } from "./plans";
import type { Relays } from "./relays";
import type { ChatState, WebState } from "./traffic";

/** This Core has no host that runs commands, which most other steps of a restricted run need. */
const RESTRICTED: Domain = ["effect", "calls-absent-tools", "lists-jobs"];

/** What the model of a heartbeat asked for, and when. */
export type Look = { readonly id: string; readonly at: number };

/** The model behind both surfaces. In a heartbeat it looks at the schedules, as the skill of it says. */
export class SurfacesAgent extends ToolAgent {
  /** The times at which a heartbeat has asked for the schedules. */
  readonly looks: Look[] = [];

  constructor(
    private readonly chat: ChatState,
    web: WebState,
    relays: Relays,
  ) {
    super(chat.simulation, "patch", chat.unanswered, () => {}, {
      kit: surfacesKit(chat, web, relays),
      restrictedSteps: RESTRICTED,
    });
  }

  override act(call: ModelCall, prompt: Prompt, usual: UsualAct): Act {
    const act = super.act(call, prompt, usual);
    const { requestId = "" } = this.chat.requests.get(call.deliveryId) ?? {};
    return isHeartbeat(requestId) ? (this.#lookAround(prompt) ?? act) : act;
  }

  #lookAround(prompt: Prompt): Act | undefined {
    const { calls } = callsIn(prompt);
    const done = new Set(calls.filter(({ output }) => output).map(({ toolName }) => toolName));
    if (done.has(LIST_SCHEDULES.toolName)) return undefined;
    const isFound = done.has("find_tools");
    const { simulation } = this.chat;
    const id = simulation.uniqueId(`look/${isFound ? "schedules" : "tools"}`);
    const planned = isFound ? LIST_SCHEDULES : FIND_SCHEDULE(id);
    if (isFound) this.looks.push({ id, at: simulation.now });
    return { calls: [{ toolCallId: id, ...planned }] };
  }
}
