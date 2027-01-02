import path from "node:path";
import type { ToolSet } from "ai";
import { tool } from "ai";
import type { Generation, Simulation } from "../engine/simulation";
import type { Production } from "../production";
import type { ExtendCore } from "./core-extension";
import {
  deliveryOf,
  namesIn,
  type Act,
  type Call,
  type ModelCall,
  type ModelExtension,
  type Prompt,
  type SimulatedModel,
  type UsualAct,
} from "./language-model";

const ASK = "question";
const RESULT = /^<question_result>\n"([^"]+)"\n(.*)\n<\/question_result>$/su;
export const OPTIONS = ["first", "second"] as const;

type QuestionProduction = {
  readonly service: typeof import("@stanley2058/lilac-request-delivery/question-service");
  readonly store: typeof import("@stanley2058/lilac-request-delivery/question-store");
  readonly tool: typeof import("../../../src/tools/question");
};

type QuestionTool = ReturnType<QuestionProduction["tool"]["createQuestionTool"]>;

/** What the tool gets to know of the people whose request it works on. */
type Asker = {
  readonly currentTurnUserId?: string;
  readonly requestInitiator: { readonly userId: string };
};

/** What the model asked its user with one call of the tool. */
export type AskedQuestion = {
  readonly name: string;
  readonly mode: "sync" | "deferred";
  readonly toolCallId: string;
  readonly deliveryId: string;
  /** How many questions the user answers one after the other. */
  readonly parts: number;
};

export type StoredAnswer = {
  readonly questionId: string;
  readonly answer:
    | { readonly kind: "option"; readonly optionId: string }
    | { readonly kind: "custom"; readonly text: string }
    /** The web client answers with a message of the conversation. */
    | { readonly kind: "message"; readonly text: string };
};

/** What a prompt says of a question that has ended. */
export type QuestionNews = {
  readonly call: ModelCall;
  readonly name: string;
  /** Without one, the tool has only told of its failure. */
  readonly answers: readonly StoredAnswer[] | undefined;
  readonly status: string;
  /** New to this request, with no assistant reply since. */
  readonly isFresh: boolean;
  /** The message before it, which tells an old place in the history from a new one. */
  readonly follows: string;
};

/** A failed or cancelled run can leave an answer in history without an assistant reply after it. */
export function isQuestionHistory<News extends Pick<QuestionNews, "name" | "follows" | "call">>(
  news: News,
  earlier: readonly News[],
  asker: string | undefined,
): boolean {
  if (!asker || asker === news.call.deliveryId) return false;
  return earlier.some(
    (other) =>
      other.call !== news.call && other.name === news.name && other.follows === news.follows,
  );
}

type ToolOutput = {
  readonly done?: string;
  readonly failed?: string;
  readonly result?: { readonly status: string; readonly answers?: readonly StoredAnswer[] };
};

export async function loadQuestions({ root }: Production): Promise<QuestionProduction> {
  const core = path.join(root, "apps/core");
  const dependency = (name: string) =>
    import(Bun.resolveSync(`@stanley2058/lilac-request-delivery/${name}`, core));
  return {
    service: await dependency("question-service"),
    store: await dependency("question-store"),
    tool: await import(path.join(core, "src/tools/question.ts")),
  };
}

/** What the card in the chat has as its heading. */
export function headerOf(name: string, part: number): string {
  return `${name}.${part}`;
}

/** Questions to the user: the service and the tool of production, and a model that asks and reads the answers. */
export class SimulatedQuestions implements ModelExtension {
  /** By name. */
  readonly asked = new Map<string, AskedQuestion>();
  readonly news: QuestionNews[] = [];
  /** By the call of the tool, the ID of the only user who may answer. */
  readonly #askers = new Map<string, string>();
  /** The deliveries whose runs have the tool, if it comes from its plugin. */
  #askable: Set<string> | undefined;
  /** The latest life of Core, also while it starts. */
  core: Generation | undefined;
  /** A Core that fails while it starts forgets its own, although the start goes on. */
  readonly #services = new WeakMap<
    Generation,
    InstanceType<QuestionProduction["service"]["QuestionService"]>
  >();

  constructor(
    private readonly simulation: Simulation,
    private readonly model: SimulatedModel,
    private readonly production: QuestionProduction,
    private readonly Result: Production["Result"],
    private readonly dbName: string,
    private readonly platform: "discord" | "native" = "discord",
  ) {
    model.extension = this;
  }

  byToolCall(id: string): AskedQuestion | undefined {
    return [...this.asked.values()].find(({ toolCallId }) => toolCallId === id);
  }

  askerOf(name: string): string | undefined {
    return this.#askers.get(this.asked.get(name)?.toolCallId ?? "");
  }

  readonly extendCore: ExtendCore = ({ generation, directory, logger, closing }) => {
    const { SqliteQuestionStore } = this.production.store;
    const store = new SqliteQuestionStore({ dbPath: path.join(directory, this.dbName) });
    this.core = generation;
    return {
      parts: {
        createQuestions: (surfaces, ownsDeferredQuestion) => {
          const service = new this.production.service.QuestionService({
            store,
            ownsDeferredQuestion,
            surfaces: surfaces.questionResolver(),
            logger,
          });
          this.#services.set(generation, service);
          return this.Result.ok(service);
        },
      },
      releases: { "questionStore.close": closing(store) },
    };
  };

  act(call: ModelCall, prompt: Prompt, usual: UsualAct): Act {
    const answeredAt = prompt.findLastIndex(({ role }) => role === "assistant");
    const writtenAt = prompt.findLastIndex(
      (message) =>
        message.role === "user" &&
        message.content.some((part) => part.type === "text" && namesIn(part.text).length > 0),
    );
    const fresh = new Set<string>();
    for (const [index, message] of prompt.entries()) {
      const follows = JSON.stringify(prompt[index - 1]);
      for (const found of this.#newsIn(message)) {
        const news = { call, follows, ...found };
        const isHistory =
          index < writtenAt &&
          isQuestionHistory(news, this.news, this.asked.get(found.name)?.deliveryId);
        const isFresh = index > answeredAt && !isHistory;
        this.news.push({ ...news, isFresh });
        if (isFresh) fresh.add(found.name);
      }
    }
    if (fresh.size > 0) call.generation.note(`tells the model of ${[...fresh].join(" ")}`);
    if (!("answer" in usual)) return this.#use(call, usual);
    return fresh.size > 0 ? { answer: `${usual.answer} after ${[...fresh].join(" ")}` } : usual;
  }

  /** The result of the tool has the answers when it waited for them. Otherwise they come as a text of their own. */
  #newsIn(message: Prompt[number]): readonly Omit<QuestionNews, "call" | "isFresh" | "follows">[] {
    if (message.role === "user") {
      return message.content.flatMap((part) => {
        const [, , json] = (part.type === "text" && RESULT.exec(part.text)) || [];
        if (json === undefined) return [];
        const { status, questions, answers } = JSON.parse(json) as {
          status: string;
          questions: readonly { readonly header: string }[];
          answers: readonly StoredAnswer[];
        };
        return [{ name: questions[0]!.header.split(".")[0]!, status, answers }];
      });
    }
    if (message.role !== "tool") return [];
    return message.content.flatMap((part) => {
      if (part.type !== "tool-result" || part.toolName !== ASK || part.output.type !== "json")
        return [];
      const { failed, result } = part.output.value as ToolOutput;
      const question = this.byToolCall(part.toolCallId);
      if (!question || result?.status === "accepted") return [];
      return [
        {
          name: question.name,
          status: result?.status ?? `failed: ${failed}`,
          answers: result?.answers,
        },
      ];
    });
  }

  /** What the model does for a step in place of the tool that has an effect. */
  #use(call: ModelCall, usual: Call): Act {
    const { simulation } = this;
    const { toolCallId } = usual;
    if (this.#askable?.has(call.deliveryId) === false) return usual;
    const wanted = simulation.choose(`uses:${toolCallId}`, ["effect", "deferred", "sync"]);
    if (wanted === "effect") return usual;
    const mode = wanted === "sync" ? "sync" : "deferred";
    const name = `question-${this.asked.size + 1}`;
    const parts = Number(simulation.choose(`question:parts(${name})`, [1, 2]));
    this.asked.set(name, { name, mode, toolCallId, deliveryId: call.deliveryId, parts });
    const questions = Array.from({ length: parts }, (_, index) => ({
      id: headerOf(name, index + 1),
      header: headerOf(name, index + 1),
      question: "Which one?",
      options: OPTIONS.map((id) => ({ id, label: id, description: `Takes the ${id}` })),
    }));
    return { toolCallId, toolName: ASK, input: { mode, questions } };
  }

  tools(generation: Generation): ToolSet {
    const service =
      this.#services.get(generation) ?? generation.unsupported("a runner without its questions");
    return this.#watched(
      generation,
      this.production.tool.createQuestionTool(service, this.platform),
    );
  }

  /** For an agent that has the tool from its plugin. A run without it asks nothing. */
  watch(generation: Generation, tools: ToolSet, deliveryId: string | undefined): ToolSet {
    this.#askable ??= new Set();
    const ask = tools[ASK];
    if (!ask || !deliveryId) return tools;
    this.#askable.add(deliveryId);
    return { ...tools, ...this.#watched(generation, ask as QuestionTool) };
  }

  #watched(generation: Generation, ask: QuestionTool): ToolSet {
    const { execute } = ask;
    return {
      [ASK]: tool({
        description: "Asks the user",
        inputSchema: ask.inputSchema,
        execute: async (input, options): Promise<ToolOutput> => {
          const { toolCallId, context, abortSignal } = options;
          const { currentTurnUserId, requestInitiator } = context as Asker;
          this.#askers.set(toolCallId, currentTurnUserId ?? requestInitiator.userId);
          this.model.tools.push({
            step: toolCallId.slice(0, toolCallId.lastIndexOf("/")),
            toolCallId,
            deliveryId: deliveryOf(context),
            generation,
            startedAt: this.simulation.now,
          });
          const done = `${toolCallId} is done`;
          try {
            return { done, result: (await execute!(input, options)) as ToolOutput["result"] };
          } catch (error) {
            // The run has ended while it waited. Otherwise the model learns that it has no answer, and goes on.
            if (abortSignal?.aborted || !generation.alive) throw error;
            return { done, failed: error instanceof Error ? error.message : String(error) };
          }
        },
      }),
    };
  }
}
