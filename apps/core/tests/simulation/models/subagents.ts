import type { ToolSet } from "ai";
import type { Domain } from "../engine/decisions";
import { AGENT_MODEL } from "./core-settings";
import type { Generation, Simulation } from "../engine/simulation";
import type { Act, Call, ModelCall, ModelExtension, Prompt, UsualAct } from "./language-model";
import { reportsIn, textsOf, type Report } from "./subagent-prompt";
import { callsIn, type PromptedCall } from "./tools/prompt";
import { EFFECT, SKIP_REPLY } from "./tools/plan";

const DELEGATE = "subagent_delegate";
const ORCHESTRATE = "orchestrate";
const CONTEXT = "context";
/** An agent gets the tool that controls its subagents only when it has looked for it. */
const FIND = "find_tools";
/** As production's configuration has it: a primary agent has children, and those can have children too. */
const DEEPEST = 2;
/** What an agent does in a step in place of the tool that has an effect. */
const USES: Domain = [
  EFFECT,
  "deferred",
  "sync",
  "deferred",
  "steer",
  "queue",
  "auto",
  "interrupt",
  "resettle",
  "reads",
  "reads-all",
  "lists",
];
/** Uses that look at the runs of its subagents and change nothing. */
const LOOKS: Readonly<Record<string, (runId: string) => object>> = {
  reads: (ref) => ({ action: "read", ref, limit: 20 }),
  "reads-all": (ref) => ({ action: "read", ref, limit: 20, view: "activity" }),
  lists: () => ({ action: "list" }),
};
/** What an agent does before it waits for its subagents. */
const WORDS: Domain = ["none", "steer", "auto"];
const ORDER = /\b((?:child|note)-\d+) has work\b/gu;
const DONE = /\b(?:child|note)-\d+\b/gu;
const RUN_ID = /"(?:workflowRunId|runId)":"([^"]+)"/u;

const RANDOM = /\/\S*lilac-simulation-\w+/gu;
const NOTED_CHARACTERS = 240;

/** What an agent wants from a subagent: a child of its own, or something more from one that it has. */
export type Order = {
  /** `child-1` or `note-2`, and what its text says. */
  readonly name: string;
  readonly kind: "deferred" | "sync" | "steer" | "queue" | "auto";
  readonly toolCallId: string;
  /** The delivery of the agent that gives it. */
  readonly deliveryId: string;
  readonly generation: Generation;
  /** How many prompts there were by then. */
  readonly prompts: number;
  /** The run that a note is for. */
  readonly runId: string | undefined;
  /** Whether the run gets another model from here on. */
  readonly hasNewModel?: boolean;
};

/** A run that its agent has stopped. */
export type Interruption = { readonly runId: string; readonly at: number };

/** A question of an agent about a run that it has started. */
export type Look = {
  readonly toolCallId: string;
  readonly runId: string;
  readonly input: object;
  /** How many prompts there were by then. */
  readonly prompts: number;
};

/** What one prompt says of the subagents of its agent. */
export type SubagentPrompt = {
  readonly call: ModelCall;
  readonly calls: readonly PromptedCall[];
  readonly reports: readonly Report[];
  /** The orders that a subagent has got, in the order of its prompt. Empty for a primary agent. */
  readonly orders: readonly string[];
  readonly defect: string | undefined;
};

function isDone({ output, isInterrupted }: PromptedCall): boolean {
  return output !== undefined && !isInterrupted;
}

function stepOf(id: string): string {
  return id.slice(0, id.lastIndexOf("/"));
}

/** The run of the subagent that the agent has heard of last. */
function lastRunIn(calls: readonly PromptedCall[]): string | undefined {
  return calls
    .filter(isDone)
    .flatMap(({ output }) => RUN_ID.exec(output!)?.[1] ?? [])
    .at(-1);
}

function hasControl(calls: readonly PromptedCall[]): boolean {
  return calls.some(
    (call) => call.toolName === FIND && isDone(call) && call.output!.includes(ORCHESTRATE),
  );
}

/** An agent that has others work for it, and those others. */
export class SubagentModel implements ModelExtension {
  /** By name. */
  readonly orders = new Map<string, Order>();
  readonly prompts: SubagentPrompt[] = [];
  readonly interruptions: Interruption[] = [];
  readonly looks: Look[] = [];
  /** How many steps each order takes. */
  readonly #steps = new Map<string, number>();
  /** What each step is for. */
  readonly #uses = new Map<string, string>();
  readonly #noted = new Set<string>();
  #notes = 0;
  #children = 0;

  constructor(
    private readonly simulation: Simulation,
    /** Hears of each child that a primary agent wants. */
    private readonly onChild: (order: Order) => void,
    /** Hears of each agent that says nothing yet, because its children work. */
    private readonly onWait: (deliveryId: string) => void,
  ) {}

  /** The runner has the tools of Core already. */
  tools(): ToolSet {
    return {};
  }

  doneIn(prompt: Prompt): readonly string[] {
    return callsIn(prompt)
      .calls.filter(isDone)
      .map(({ id }) => stepOf(id));
  }

  act(call: ModelCall, prompt: Prompt, usual: UsualAct): Act {
    const { calls, defect } = callsIn(prompt);
    const reports = reportsIn(prompt, calls);
    const orders = textsOf(prompt).flatMap((text) =>
      [...text.matchAll(ORDER)].map((match) => match[1]!),
    );
    this.prompts.push({ call, calls, reports, orders, defect });
    this.#note(call.generation, calls);
    const fresh = reports.filter(({ isFresh }) => isFresh).map(({ name }) => name);
    if (fresh.length > 0) call.generation.note(`tells the model of ${fresh.join(" ")}`);
    if (call.inputs.length === 0 && orders.length > 0)
      return this.#obey(call, calls, reports, orders);
    if (!("answer" in usual))
      return usual.toolName === EFFECT ? this.#use(call, usual, calls, 0) : usual;
    if (this.#isWaiting(call, calls, reports))
      return this.#addWord(call, calls) ?? this.#skip(call);
    return { answer: withNews(usual.answer, reports) };
  }

  /** Writes down what a model reads for the first time. */
  #note(generation: Generation, calls: readonly PromptedCall[]): void {
    for (const { id, toolName, output = "nothing", isError } of calls) {
      if (
        ![DELEGATE, ORCHESTRATE, FIND, CONTEXT].includes(toolName) ||
        this.#noted.has(`${id}: ${output}`)
      )
        continue;
      this.#noted.add(`${id}: ${output}`);
      const text = output.replace(RANDOM, "").slice(0, NOTED_CHARACTERS);
      generation.note(`${toolName} ${id} ${isError ? "fails" : "gives"} ${text}`);
    }
  }

  /** What a subagent does: some steps for each order, and then it answers. */
  #obey(
    call: ModelCall,
    calls: readonly PromptedCall[],
    reports: readonly Report[],
    orders: readonly string[],
  ): Act {
    const answered = new Set(call.answers.flatMap((text) => text.match(DONE) ?? []));
    const done = new Set(calls.filter(isDone).map(({ id }) => stepOf(id)));
    const steps = orders
      .filter((name) => !answered.has(name))
      .flatMap((name) => {
        const count =
          this.#steps.get(name) ?? Number(this.simulation.choose(`works:${name}`, [0, 1, 2]));
        this.#steps.set(name, count);
        return Array.from({ length: count }, (_, index) => `${name}/step-${index + 1}`);
      });
    const next = steps.find((step) => !done.has(step));
    if (next !== undefined) {
      const toolCallId = `${next}/${this.prompts.length}`;
      const depth = this.#depthOf(orders[0]!);
      return this.#use(call, { toolCallId, toolName: EFFECT, input: {} }, calls, depth);
    }
    return { answer: withNews(`did ${orders.join(" ")}`, reports) };
  }

  /** Orders of a child name the tool call that they come from, which begins with the name of its parent. */
  #depthOf(name: string): number {
    const { toolCallId } = this.orders.get(name) ?? this.simulation.defect(`Nobody gave ${name}`);
    return /^(?:child|note)-/u.test(toolCallId) ? 2 : 1;
  }

  /** Whether the agent has children at work. It then says nothing until it hears of them, or answers meanwhile. */
  #isWaiting(call: ModelCall, calls: readonly PromptedCall[], reports: readonly Report[]): boolean {
    if (call.inputs.every((name) => call.answered.has(name))) return false;
    const heard = new Set(reports.map(({ runId }) => runId));
    const skipped = calls.findLast(({ toolName }) => toolName === SKIP_REPLY);
    if (skipped && !reports.some(({ isFresh }) => isFresh)) return false;
    // The history of a chat can have children of earlier requests, of which this one does not hear.
    const own = new Set(
      [...this.orders.values()]
        .filter(({ deliveryId }) => deliveryId === call.deliveryId)
        .map(({ toolCallId }) => toolCallId),
    );
    return calls.some((asked) => {
      if (!own.has(asked.id)) return false;
      const isAccepted =
        asked.output?.includes('"accepted"') || asked.output?.includes('"started"');
      return isAccepted && !heard.has(RUN_ID.exec(asked.output!)?.[1] ?? "");
    });
  }

  /** An agent that waits can tell its child something more, which then comes while that one works. */
  #addWord(call: ModelCall, calls: readonly PromptedCall[]): Act | undefined {
    const step = `${call.inputs.at(-1)}/word`;
    if (calls.some((earlier) => isDone(earlier) && stepOf(earlier.id) === step)) return undefined;
    const kind = this.#uses.get(step) ?? String(this.simulation.choose(`word:${step}`, WORDS));
    this.#uses.set(step, kind);
    const runId = lastRunIn(calls);
    if (kind === "none" || !runId) return undefined;
    return this.#send(call, `${step}/${this.prompts.length}`, kind as Order["kind"], runId, calls);
  }

  /** Tells a subagent something, once the agent has the tool for that. */
  #send(
    call: ModelCall,
    toolCallId: string,
    mode: Order["kind"],
    runId: string,
    calls: readonly PromptedCall[],
    settings: { readonly model?: string } = {},
  ): Call {
    if (!hasControl(calls)) return this.#find();
    const name = `note-${(this.#notes += 1)}`;
    this.orders.set(name, {
      name,
      kind: mode,
      toolCallId,
      deliveryId: call.deliveryId,
      generation: call.generation,
      prompts: this.prompts.length,
      runId,
      hasNewModel: settings.model !== undefined,
    });
    const input = { action: "send", ref: runId, message: `${name} has work`, mode, ...settings };
    return { toolCallId, toolName: ORCHESTRATE, input };
  }

  #find(): Call {
    return {
      toolCallId: `find/${this.prompts.length}`,
      toolName: FIND,
      input: { query: `select:${ORCHESTRATE}` },
    };
  }

  #skip(call: ModelCall): Act {
    const number = this.prompts.length;
    const answers = this.simulation.choose(`uses:wait/${number}`, [SKIP_REPLY, "answer"]);
    if (answers === "answer") return { answer: `read ${call.inputs.join(" ")}` };
    const input = { reason: "waits for its subagents" };
    this.onWait(call.deliveryId);
    return { toolCallId: `wait/${number}`, toolName: SKIP_REPLY, input };
  }

  #use(call: ModelCall, usual: Call, calls: readonly PromptedCall[], depth: number): Act {
    const { toolCallId } = usual;
    const step = stepOf(toolCallId);
    const wanted =
      this.#uses.get(step) ?? String(this.simulation.choose(`uses:${toolCallId}`, USES));
    this.#uses.set(step, wanted);
    if (wanted === EFFECT) return usual;
    const runId = lastRunIn(calls);
    const look = LOOKS[wanted];
    if (look) {
      if (!runId) return usual;
      const input = look(runId);
      this.looks.push({ toolCallId, runId, input, prompts: this.prompts.length });
      return { toolCallId, toolName: CONTEXT, input };
    }
    const isControl = !["deferred", "sync"].includes(wanted);
    if (runId && isControl && !hasControl(calls)) return this.#find();
    if (wanted === "interrupt" && runId) {
      this.interruptions.push({ runId, at: this.simulation.now });
      return { toolCallId, toolName: ORCHESTRATE, input: { action: "interrupt", ref: runId } };
    }
    if (wanted === "resettle" && runId)
      return this.#send(call, toolCallId, "auto", runId, calls, { model: AGENT_MODEL });
    const isNew = wanted === "interrupt" || wanted === "resettle";
    const kind = isNew ? "deferred" : (wanted as Order["kind"]);
    if (runId && isControl) return this.#send(call, toolCallId, kind, runId, calls);
    // The tool of the deepest agent is missing.
    if (depth >= DEEPEST) return usual;
    const name = `child-${(this.#children += 1)}`;
    const mode = kind === "sync" ? "sync" : "deferred";
    const child: Order = {
      name,
      kind: mode,
      toolCallId,
      deliveryId: call.deliveryId,
      generation: call.generation,
      prompts: this.prompts.length,
      runId: undefined,
    };
    this.orders.set(name, child);
    if (depth === 0) this.onChild(child);
    const permissions = depth === 0 ? { permissions: "full" } : {};
    return {
      toolCallId,
      toolName: DELEGATE,
      input: { task: `${name} has work`, mode, ...permissions },
    };
  }
}

function withNews(answer: string, reports: readonly Report[]): string {
  const fresh = reports.filter(({ isFresh }) => isFresh).map(({ name }) => name);
  return fresh.length > 0 ? `${answer} after ${fresh.join(" ")}` : answer;
}
