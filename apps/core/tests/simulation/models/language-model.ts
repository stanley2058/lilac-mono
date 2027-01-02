import type { AiSdkPiAgent, AiSdkPiAgentOptions } from "@stanley2058/lilac-agent";
import type { ToolSet } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import type { BuiltLevel1Toolset, CoreToolPluginManager } from "../../../src/plugins";
import type { Generation, Simulation } from "../engine/simulation";
import type { Production } from "../production";
import { limitOf, ModelConduct, tooLong } from "./model-conduct";
import {
  answersIn,
  atLength,
  EARLIER_ANSWER,
  fileFor,
  files,
  INPUT,
  interruptedCalls,
  isJobOutput,
  namesIn,
  texts,
  toolResults,
  wishesIn,
  type CallOptions,
  type Prompt,
} from "./model-prompt";
import { isToldToContinue, plainText, speak, type Act, type Call } from "./model-speech";
import { ModelStreams, type AgentSetup, type Exchange } from "./model-stream";
import { deliveryOf, modelTools, SEND_FILE, TOOL, type ToolRun } from "./model-tools";
import {
  isSummary,
  isSummaryRequest,
  summarize,
  tokensOf,
  withoutRepetition,
  type SummaryCall,
} from "./model-summaries";
import { callsIn, type PromptedCall } from "./tools/prompt";

export { fileFor, instruction, isJobOutput, namesIn, type Prompt, type Wish } from "./model-prompt";
export type { Act, Call } from "./model-speech";
export { deliveryOf, type ToolRun } from "./model-tools";

export type ModelCall = Exchange & {
  /** The messages of users in the prompt, in its order. */
  readonly inputs: readonly string[];
  /** The calls of the tool whose results are in the prompt. */
  readonly results: readonly string[];
  /** The messages of users that an answer in the prompt names. */
  readonly answered: ReadonlySet<string>;
  /** The answers in the prompt. */
  readonly answers: readonly string[];
  /** The model that Core has chosen, as `provider/model`. */
  readonly model: string;
  /** What the prompt has of users: its texts, and the files whose whole content is there. */
  readonly texts: readonly string[];
  /** How many of those texts precede the last assistant message. */
  readonly historyTexts: number;
  /** Receiving a full stream does not imply that the agent finished its step. */
  finishedStep: boolean;
  readonly files: readonly string[];
  /** Whether a summary stands for the older part of the conversation. */
  readonly isCompacted: boolean;
  /** The calls of tools that it has, with their results. */
  readonly prompted: readonly PromptedCall[];
  /** What is wrong with the order of its messages. */
  readonly defect: string | undefined;
  /** About how long it is, where the context window is small. */
  readonly tokens: number;
  /** The text of the answer, unless the model wants a tool. */
  answer: string | undefined;
  /** What the model says before it calls a tool. */
  aside: string | undefined;
  /** Whether its output has reached the limit of the model. */
  isTooLong: boolean;
};

/** What the messages of users ask for. */
export type UsualAct = { readonly answer: string } | Call;

/** More tools for the model, with what it makes of the texts that Core adds to its prompts. */
export interface ModelExtension {
  tools(generation: Generation): ToolSet;
  /** Sees every prompt, and may do something else than what the messages of users ask for. */
  act(call: ModelCall, prompt: Prompt, usual: UsualAct): Act;
  /** The steps that are done in other ways than by the tool that has an effect. */
  doneIn?(prompt: Prompt): readonly string[];
}

function specOf(model: unknown): string {
  if (typeof model === "string") return model;
  const { provider = "", modelId = "" } = model as { provider?: string; modelId?: string };
  return `${provider.split(".")[0]}/${modelId}`;
}

type Step = { readonly step: string; readonly toolName: string; readonly input: object };

/** What the model does for a message before it answers. */
function stepsOf([, name, tools]: RegExpMatchArray, wantsFile: boolean): readonly Step[] {
  const uses = Array.from({ length: Number(tools ?? 0) }, () => ({ toolName: TOOL, input: {} }));
  const files = wantsFile ? [{ toolName: SEND_FILE, input: { file: fileFor(name!) } }] : [];
  return [...uses, ...files].map((use, index) => ({ step: `${name}/tool-${index + 1}`, ...use }));
}

/** A provider and one tool whose effect anybody can count. Both are services of their own. */
export class SimulatedModel {
  readonly calls: ModelCall[] = [];
  /** What Core has asked it to summarize. */
  readonly summaries: SummaryCall[] = [];
  /** Both, in the order in which Core has asked. */
  readonly exchanges: Exchange[] = [];
  /** Wall times of finished steps and successful tools, by delivery, independent of the runner's deadline. */
  readonly confirmed = new Map<string, number[]>();
  readonly tools: ToolRun[] = [];
  readonly streams: ModelStreams;
  extension: ModelExtension | undefined;
  /** The files that a tool has begun to send for an answer, each time. A crash can end it when the file is sent. */
  readonly begunFiles: string[] = [];
  /** Those among them that the tool knows to be sent. */
  readonly sentFiles: string[] = [];
  /** The files whose last try has succeeded. A restart can undo an earlier one, and then the agent tries again. */
  readonly filesInPlace = new Map<string, string>();

  constructor(
    readonly simulation: Simulation,
    /** Whether the provider can fail a request or break off an answer. */
    outages: boolean,
    readonly conduct: ModelConduct = new ModelConduct(simulation, "plain"),
    /** Hears of the messages that the model decides not to answer. */
    private readonly onSilence: (names: readonly string[]) => void = () => {},
  ) {
    this.streams = new ModelStreams(simulation, conduct, outages);
  }

  /** When the last work that has begun is done. */
  get busyUntil(): number {
    return this.streams.busyUntil;
  }

  set busyUntil(at: number) {
    this.streams.busyUntil = at;
  }

  createAgent(
    generation: Generation,
    Agent: typeof AiSdkPiAgent,
  ): (options: AiSdkPiAgentOptions<ToolSet>) => AiSdkPiAgent<ToolSet> {
    return (options) => {
      let deliveryId = "";
      const setup: AgentSetup = {
        system: JSON.stringify(options.system),
        at: this.simulation.now,
      };
      const modelOf = (spec: string): MockLanguageModelV4 =>
        new MockLanguageModelV4({
          provider: "openai",
          modelId: "simulated",
          doStream: (call) =>
            isSummaryRequest(call.prompt)
              ? this.#summarize(generation, deliveryId, setup, call)
              : this.#stream(generation, deliveryId, spec, setup, call),
        });
      const agent = new Agent({ ...options, model: modelOf(specOf(options.model)) });
      agent.subscribe((event) => {
        if (!deliveryId || !generation.alive) return;
        if (
          event.type !== "turn_end" &&
          !(event.type === "tool_execution_end" && event.outcome === "success")
        )
          return;
        if (event.type === "turn_end") {
          const call = this.calls.findLast(
            (item) => item.deliveryId === deliveryId && item.generation === generation,
          );
          if (call?.complete) call.finishedStep = true;
        }
        const steps = this.confirmed.get(deliveryId) ?? [];
        steps.push(this.simulation.wallOf("core"));
        this.confirmed.set(deliveryId, steps);
      });
      const setContext = agent.setContext.bind(agent);
      agent.setContext = (context) => {
        deliveryId = deliveryOf(context);
        setContext(context);
      };
      const requestIdleRecovery = agent.requestIdleRecovery.bind(agent);
      agent.requestIdleRecovery = (...idle) => {
        this.streams.giveUp(generation, deliveryId);
        return requestIdleRecovery(...idle);
      };
      const setModel = agent.setModel.bind(agent);
      agent.setModel = (model, ...rest) => setModel(modelOf(specOf(model)), ...rest);
      return agent;
    };
  }

  #begin(
    generation: Generation,
    deliveryId: string,
    setup: AgentSetup,
    { prompt }: CallOptions,
  ): Exchange {
    return {
      setup,
      prompt: Bun.hash(JSON.stringify(prompt)).toString(36),
      generation,
      deliveryId,
      startedAt: this.simulation.now,
      trouble: undefined,
      open: true,
      complete: false,
      heard: "",
      endedAt: undefined,
    };
  }

  /** What a provider says to a prompt that is longer than the context window of its model. */
  #refusalOf(tokens: number): unknown {
    const { context } = limitOf(this.conduct.kind);
    return tokens > context ? tooLong(tokens, context) : undefined;
  }

  async #summarize(
    generation: Generation,
    deliveryId: string,
    setup: AgentSetup,
    options: CallOptions,
  ) {
    const summary = {
      ...this.#begin(generation, deliveryId, setup, options),
      ...summarize(options.prompt),
    };
    this.summaries.push(summary);
    this.exchanges.push(summary);
    const name = `summary-${this.summaries.length}`;
    generation.note(`${name} is for ${namesIn(summary.text).join(" ") || "nothing"}`);
    const tokens = tokensOf(options);
    return this.streams.serve({
      name,
      exchange: summary,
      parts: plainText(summary.text, tokens),
      abortSignal: options.abortSignal,
      refusal: this.#refusalOf(tokens),
    });
  }

  async #stream(
    generation: Generation,
    deliveryId: string,
    model: string,
    setup: AgentSetup,
    options: CallOptions,
  ) {
    const { prompt, abortSignal } = options;
    const all = texts(prompt);
    const known = withoutRepetition(all).map((text) => text.replace(EARLIER_ANSWER, ""));
    const written = known.filter((text) => !isJobOutput(text));
    const inputs = written.flatMap(namesIn);
    const results = toolResults(prompt);
    const answers = answersIn(prompt);
    // A model does not work again for a message that an answer names.
    const answered = new Set(answers.flatMap(namesIn));
    const asked = written
      .flatMap((text) => [...text.matchAll(INPUT)])
      .filter((match) => !answered.has(match[1]!));
    const done = new Set([
      ...results.map((result) => result.slice(0, result.lastIndexOf("/"))),
      ...(this.extension?.doneIn?.(prompt) ?? []),
    ]);
    const filesFor = wishesIn(written, answered, "with a file");
    const name = `model-${this.calls.length + 1}`;
    const ahead = asked
      .flatMap((match) => stepsOf(match, filesFor.includes(match[1]!)))
      .filter(({ step }) => !done.has(step));
    const next = ahead.slice(0, this.conduct.togetherOf(generation, name));
    // Later lines of a heartbeat have the directory of the case.
    const [first = "nothing"] = (all[0] ?? "nothing").split("\n");
    const about = inputs.length > 0 ? inputs.join(" ") : first;
    const long = wishesIn(written, answered, "at length").map(atLength);
    const verb = isToldToContinue(all) ? "read the rest of" : "read";
    const text = [
      inputs.length > 0 ? `${verb} ${inputs.join(" ")}` : `answer to ${about}`,
      ...long,
    ].join("\n\n");
    const paired = callsIn(prompt);
    const tokens = this.conduct.kind === "small" ? tokensOf(options) : 1;
    const call: ModelCall = {
      ...this.#begin(generation, deliveryId, setup, options),
      inputs,
      results,
      isCompacted: all.some(isSummary),
      prompted: paired.calls,
      defect: paired.defect,
      tokens,
      answered,
      answers,
      model,
      texts: known,
      historyTexts: texts(
        prompt.slice(0, prompt.findLastIndex(({ role }) => role === "assistant") + 1),
      ).length,
      finishedStep: false,
      files: files(prompt),
      answer: undefined,
      aside: undefined,
      isTooLong: false,
    };
    this.calls.push(call);
    this.exchanges.push(call);
    // An interrupted call stays in the history without its result, so the next one needs its own identity.
    const calls = next.map(({ step, toolName, input }) => ({
      toolCallId: `${step}/${this.calls.length}`,
      toolName,
      input,
    }));
    const usual: UsualAct = calls[0] ?? { answer: text };
    const chosen = this.extension?.act(call, prompt, usual) ?? usual;
    const act = chosen === calls[0] && calls.length > 1 ? { calls } : chosen;
    const speech = speak({
      conduct: this.conduct,
      generation,
      name,
      act,
      inputTokens: tokens,
      isLast: isToldToContinue(all) || inputs.length === 0,
    });
    call.answer = speech.answer;
    call.aside = speech.aside;
    call.isTooLong = speech.isTooLong;
    if (speech.isSilent) this.onSilence(inputs.filter((input) => !answered.has(input)));
    const cut = interruptedCalls(prompt);
    generation.note(
      `model reads ${about} and ${results.length} tool results${cut ? ` and ${cut} interrupted` : ""}`,
    );
    return this.streams.serve({
      name,
      exchange: call,
      parts: speech.parts,
      abortSignal,
      refusal: this.#refusalOf(tokens),
    });
  }

  toolSet(
    generation: Generation,
    sendFile: (file: string, context: unknown) => Promise<void>,
  ): ToolSet {
    return { ...modelTools(this, generation, sendFile), ...this.extension?.tools(generation) };
  }

  /** The place of the tools of Core, for a runner that has no others. */
  pluginManager(tools: ToolSet, Result: Production["Result"]): CoreToolPluginManager {
    const names = Object.keys(tools);
    const toolset: BuiltLevel1Toolset = {
      tools,
      specs: new Map(),
      contributionInfo: new Map(),
      directToolNames: new Set(names),
      catalog: [],
      catalogMetadata: {},
      genericOutputNormalizerBypassTools: new Set(names),
      aggregateOutputBudgetExemptTools: new Set(),
      release: async () => Result.ok(undefined),
    };
    return {
      init: async () => Result.ok(undefined),
      destroy: async () => Result.ok(undefined),
      reload: async () => Result.ok(undefined),
      ensureFresh: async () => Result.ok(undefined),
      getStatuses: () => [],
      getLevel2Tools: () => [],
      getLevel2ContributionInfo: () => new Map(),
      buildLevel1ToolsetResult: async () => Result.ok(toolset),
    };
  }
}
