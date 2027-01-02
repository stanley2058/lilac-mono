import type { Simulation } from "../../engine/simulation";
import type { Act, ModelCall, Prompt, UsualAct } from "../language-model";
import { ToolAgent } from "./agent";
import { EFFECT } from "./plan";
import { ASK_SECRET, outcomeOf, secretKit, type SecretOutcome } from "./plan-secrets";
import { callsIn } from "./prompt";
import type { AskedCall } from "./steps";

/** A run has the tool that asks for a secret only when it has looked for it. */
const FIND = "find_tools";
type Files = SecretOutcome["files"];

/** An agent that asks its users for secrets. */
export class SecretAgent extends ToolAgent {
  readonly #known: { files: Files };
  /** By the ID of the search, the run that has made it. */
  readonly #searches = new Map<string, Pick<ModelCall, "generation" | "deliveryId">>();

  constructor(
    simulation: Simulation,
    onCall: (call: AskedCall) => void,
    /** Hears of each prompt as Core has sent it. */
    private readonly onPrompt: (prompt: Prompt) => void,
  ) {
    const known: { files: Files } = { files: undefined };
    super(simulation, "patch", new Set(), onCall, { kit: secretKit(() => known.files) });
    this.#known = known;
  }

  /** The model knows only the files that its conversation tells of. */
  #remember(prompt: Prompt): void {
    const { calls } = callsIn(prompt);
    this.#known.files = calls.map(outcomeOf).findLast((outcome) => outcome?.files)?.files;
  }

  override doneIn(prompt: Prompt): readonly string[] {
    this.#remember(prompt);
    return super.doneIn(prompt);
  }

  override act(call: ModelCall, prompt: Prompt, usual: UsualAct): Act {
    this.onPrompt(prompt);
    this.#remember(prompt);
    const isIdle = !("toolCallId" in usual) || usual.toolName !== EFFECT;
    if (isIdle || this.#hasFound(call, prompt)) return super.act(call, prompt, usual);
    this.prompts.push({ call, ...callsIn(prompt), endedJobs: [] });
    const toolCallId = `find/${this.prompts.length}`;
    this.#searches.set(toolCallId, call);
    return { toolCallId, toolName: FIND, input: { query: `select:${ASK_SECRET}` } };
  }

  #hasFound({ generation, deliveryId }: ModelCall, prompt: Prompt): boolean {
    return callsIn(prompt).calls.some(({ id, output }) => {
      const search = this.#searches.get(id);
      const isOwn = search?.generation === generation && search.deliveryId === deliveryId;
      return isOwn && output?.includes(ASK_SECRET);
    });
  }
}
