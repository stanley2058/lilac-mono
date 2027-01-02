import type { Domain } from "../../engine/decisions";
import type { Generation, Simulation } from "../../engine/simulation";
import { atHost, HOST_STEPS, hostPlan, PLACES } from "../ssh/steps";
import type { PromptedCall } from "./prompt";
import { finishedStages, type Kit } from "./kits";
import {
  EFFECT,
  goOn,
  plan,
  SKIP_REPLY,
  STEPS,
  type Editing,
  type Maker,
  type PlannedCall,
} from "./plan";
import { goOnRestricted, planRestricted, RESTRICTED_STEPS, type Place } from "./restricted-plan";

/** A step for a message of a chat or of a web client. */
const STEP = String.raw`(?:channel-\d+\/message-\d+|ask-\w+)\/tool-\d+`;
/** `channel-1/message-1/tool-1/4+2` is the third call of the fourth prompt, for the first step. */
const CALL = new RegExp(String.raw`(${STEP})\/\d+(?:\+\d+)?`, "gu");
/** A text that only names calls, one on each line. */
export const ONLY_CALLS = new RegExp(String.raw`^(?:${STEP}\/\d+(?:\+\d+)?\n)+$`, "u");

/** A call that a model has asked for. */
export type AskedCall = PlannedCall & {
  readonly id: string;
  /** What the model does with it and the calls beside it. */
  readonly kind: string;
  readonly generation: Generation;
  readonly deliveryId: string;
  /** Whether its run had only what a restricted session may use. */
  readonly isRestricted: boolean;
  readonly askedAt: number;
  /** The event in which the model asked, which tells the order of what happens at one moment. */
  readonly askedIn: number;
};

/** A request for which Core has put tools together. */
export type EquippedRun = {
  readonly requestId: string;
  readonly deliveryId: string | undefined;
  readonly sessionId: string;
  readonly generation: Generation;
  readonly at: number;
  readonly isRestricted: boolean;
  /** A command can exit before its tool finishes capturing output. */
  readonly pendingBash: ReadonlySet<string>;
  /** The names of its tools. */
  readonly tools: readonly string[];
};

/** What the model finds around it. */
export type Surroundings = {
  /** What it works with, besides files and commands. */
  readonly kit?: Kit;
  /** What restricted runs do, if not everything that they can. */
  readonly restrictedSteps?: Domain;
  /** Whether it can also work on another host. */
  readonly hasHost?: boolean;
  /** Where a restricted session is. */
  readonly placeOf?: (sessionId: string) => Place;
};

/** Differs between two runs of one case. */
const DIRECTORY = /[^\s"']*\/lilac-simulation-\w+/gu;
const NOTED_CHARACTERS = 320;

/** The calls that a text names. */
export function callsNamedIn(text: string): readonly string[] {
  return text.match(CALL) ?? [];
}

function stepOf(id: string): string | undefined {
  const [match] = id.matchAll(CALL);
  return match?.index === 0 ? match[1] : undefined;
}

/** Decides what the model does in each step, and tells from a prompt which steps are done. */
export class ToolSteps {
  /** Everything that the model has asked for, by the ID of the call. */
  readonly asked = new Map<string, AskedCall>();
  readonly runs: EquippedRun[] = [];
  /** Whether the model has asked for a command in the background. */
  hasJobs = false;
  /** What the model last wanted to do in a step. */
  readonly #kinds = new Map<string, string>();
  /** By the key of the decision. */
  readonly #decided = new Map<string, string>();
  /** The steps that the model does on the other host. */
  readonly #remote = new Set<string>();
  readonly #noted = new Set<string>();

  constructor(
    private readonly simulation: Simulation,
    private readonly editing: Editing,
    /** The messages that the model has decided not to answer. */
    private readonly unanswered: Set<string>,
    private readonly surroundings: Surroundings = {},
  ) {}

  #goOn(call: PromptedCall): ReturnType<typeof goOn> {
    return this.asked.get(call.id)?.isRestricted ? goOnRestricted(call) : goOn(call);
  }

  /** What a step with a script asks for next, or nothing when it is done. */
  #scripted(step: string, calls: readonly PromptedCall[]): readonly Maker[] | undefined {
    const script = this.surroundings.kit?.scripts[this.#kinds.get(step) ?? ""];
    if (!script) return undefined;
    const stages = finishedStages(calls.filter(({ id }) => stepOf(id) === step));
    return script[stages.length]?.(stages.flat()) ?? [];
  }

  /** The steps whose results are all in the prompt. The effect is not among them, as its text says that. */
  doneIn(calls: readonly PromptedCall[]): readonly string[] {
    const attempts = Map.groupBy(calls, ({ id }) => id.split("+")[0]!);
    const done = [...attempts].flatMap(([attempt, called]) => {
      const step = stepOf(attempt);
      if (!step || this.#kinds.get(step) === EFFECT) return [];
      const scripted = this.#scripted(step, calls);
      if (scripted) return scripted.length === 0 ? [step] : [];
      const isDone = called.every(
        ({ output, isInterrupted }) => output !== undefined && !isInterrupted,
      );
      return isDone && !this.#goOn(called.at(-1)!) ? [step] : [];
    });
    return [...new Set(done)];
  }

  /** Writes down what a model reads for the first time. */
  note(generation: Generation, calls: readonly PromptedCall[]): void {
    for (const { id, toolName, output = "nothing", isError } of calls) {
      if (toolName === EFFECT || this.#noted.has(`${id}: ${output}`)) continue;
      this.#noted.add(`${id}: ${output}`);
      const text = output.replace(DIRECTORY, "").slice(0, NOTED_CHARACTERS).replaceAll("\n", " ");
      generation.note(`${toolName} ${id} ${isError ? "fails" : "gives"} ${text}`);
    }
  }

  /** What the model asks for next. An interrupted step begins again with calls of their own. */
  next(
    { generation, deliveryId }: Pick<AskedCall, "generation" | "deliveryId">,
    messages: readonly string[],
    step: string,
    turn: number,
    calls: readonly PromptedCall[],
  ): readonly AskedCall[] {
    const run = this.runs.findLast(
      (equipped) => equipped.deliveryId === deliveryId && equipped.generation === generation,
    );
    const isRestricted = run?.isRestricted ?? false;
    const wanted = this.#kindOf(step, isRestricted);
    // The last message of a case wants an answer, also when its run goes on with the work for an earlier one.
    const isLast = this.simulation.faultsStopped;
    const kind = isLast && wanted === "stays-silent" ? EFFECT : wanted;
    this.#kinds.set(step, kind);
    const id = `${step}/${turn}`;
    const last = calls.findLast((call) => stepOf(call.id) === step && !call.isInterrupted);
    const further = last && this.#goOn(last);
    const isRemote = !isRestricted && this.#remote.has(step);
    const usual = (): readonly Maker[] =>
      run && isRestricted
        ? planRestricted(kind, this.#placeOf(run.sessionId))
        : (hostPlan(kind) ?? plan(kind, this.editing));
    const makers = this.#scripted(step, calls) ?? (further ? [further] : usual());
    return makers.map((make, index) => {
      const ownId = index === 0 ? id : `${id}+${index}`;
      const call = isRemote ? atHost(make(ownId)) : make(ownId);
      const { now: askedAt, executed: askedIn } = this.simulation;
      const place = { generation, deliveryId, askedAt, askedIn };
      const asked = { ...call, id: ownId, kind, isRestricted, ...place };
      this.asked.set(ownId, asked);
      // Core also makes a job of a command that takes longer than the model waits for it.
      this.hasJobs ||= asked.toolName === "bash";
      if (asked.toolName === SKIP_REPLY) for (const name of messages) this.unanswered.add(name);
      return asked;
    });
  }

  /** An interrupted step can go on in a run with other tools, and then the model does something else. */
  #kindOf(step: string, isRestricted: boolean): string {
    const key = isRestricted ? `tool:${step} restricted` : `tool:${step}`;
    const known = this.#decided.get(key);
    if (known !== undefined) return known;
    const kind = String(this.simulation.choose(key, this.#stepsFor(isRestricted)));
    this.#decided.set(key, kind);
    if (this.surroundings.hasHost && !isRestricted) this.#choosePlace(step);
    return kind;
  }

  #stepsFor(isRestricted: boolean): Domain {
    if (isRestricted) return this.surroundings.restrictedSteps ?? RESTRICTED_STEPS;
    return this.surroundings.hasHost ? HOST_STEPS : (this.surroundings.kit?.steps ?? STEPS);
  }

  #choosePlace(step: string): void {
    if (this.simulation.choose(`host:${step}`, PLACES) === "remote") this.#remote.add(step);
  }

  #placeOf(sessionId: string): Place {
    return this.surroundings.placeOf?.(sessionId) ?? { outside: "", others: [] };
  }
}
