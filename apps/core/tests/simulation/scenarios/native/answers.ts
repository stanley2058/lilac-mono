import type { Generation } from "../../engine/simulation";
import type {
  Act,
  Call,
  ModelCall,
  ModelExtension,
  Prompt,
  SimulatedModel,
  UsualAct,
} from "../../models/language-model";
import { namesIn } from "../../models/language-model";
import { texts } from "../../models/model-prompt";
import { NO_REPLY } from "../../models/model-speech";
import type { AnswerSource, WrittenAnswer } from "../../models/native-ledger";
import { hasLostOutput } from "./losses";
import type { NativeState, Request } from "./state";

const STATES: Readonly<Record<string, WrittenAnswer["state"]>> = {
  completed: "completed",
  cancelled: "cancelled",
};

/** The runner says so when an answer that ends early has no text. */
const CANCELLED = "Cancelled.";
const FAILED = "Error: ";

/** Hears every prompt before the tools of the case do. */
class Listener implements ModelExtension {
  constructor(
    private readonly hear: (call: ModelCall, prompt: Prompt) => void,
    private readonly answered: (call: ModelCall, act: Act) => void,
    private readonly next: ModelExtension | undefined,
  ) {}

  tools(generation: Generation) {
    return this.next?.tools(generation) ?? {};
  }

  act(call: ModelCall, prompt: Prompt, usual: UsualAct): Act {
    this.hear(call, prompt);
    const act = this.next?.act(call, prompt, usual) ?? usual;
    this.answered(call, act);
    return act;
  }

  doneIn(prompt: Prompt): readonly string[] {
    return this.next?.doneIn?.(prompt) ?? [];
  }
}

/** What the model has written for each request, told from its calls and not from what Core has stored. */
export class AgentAnswers implements AnswerSource {
  /** By call, and then by the message of a user, the texts of the agent that follow it in the prompt. */
  readonly #following = new WeakMap<ModelCall, ReadonlyMap<string, readonly string[]>>();
  /** By the call of a tool, the delivery whose agent has asked for it. */
  readonly #askers = new Map<string, string>();

  constructor(
    private readonly state: NativeState,
    private readonly model: SimulatedModel,
  ) {
    model.extension = new Listener(
      (call, prompt) => {
        this.#following.set(call, followingIn(prompt));
      },
      ({ deliveryId }, act) => {
        for (const { toolCallId } of callsOf(act)) this.#askers.set(toolCallId, deliveryId);
      },
      model.extension,
    );
  }

  /** The request whose run has used the tool. */
  askerOf(toolCallId: string): string | undefined {
    return this.state.requests.get(this.#askers.get(toolCallId) ?? "")?.requestId;
  }

  callsOf(requestId: string): readonly ModelCall[] {
    const { requests } = this.state;
    return this.model.calls.filter(
      ({ deliveryId }) => requests.get(deliveryId)?.requestId === requestId,
    );
  }

  get started(): readonly string[] {
    const { requests } = this.state;
    const ids = this.model.calls.map(({ deliveryId }) => requests.get(deliveryId)?.requestId);
    return [...new Set(ids.filter((id) => id !== undefined))];
  }

  get open(): readonly string[] {
    return this.state.open.map((request) => this.state.nameOf(request));
  }

  written(requestId: string): WrittenAnswer | undefined {
    const owner = this.state.ownerOf(requestId);
    if (!owner) return undefined;
    const calls = this.callsOf(requestId);
    const read = new Set(calls.flatMap(({ inputs }) => inputs));
    const heard = [...this.state.requests.values()].filter(
      (request) =>
        request.requestId === requestId &&
        request.queue === "steer" &&
        request.inputs.every((name) => read.has(name)),
    );
    const outcome = this.state.outcomeOf(requestId);
    return {
      state: outcome ? (STATES[outcome.kind] ?? "failed") : "running",
      text: calls.map((call) => this.textAt(call, owner)).at(-1) ?? "",
      versions: calls.map((call) => this.textAt(call, owner)),
      heard: new Set(heard.flatMap(({ inputId }) => inputId ?? [])),
    };
  }

  /** The checks of the requests know whether it had a reason. */
  hasFailedUnstored(deliveryId: string): boolean {
    const request = this.state.requests.get(deliveryId);
    const outcome = request && this.state.outcomeOf(request.requestId);
    return outcome?.kind === "failed";
  }

  agreesWith(
    requestId: string,
    turn: { readonly state: string; readonly answer: string },
  ): boolean {
    if (hasLostOutput(this.state, requestId)) return true;
    const written = this.written(requestId)!;
    const isBegun = ["", ...written.versions].some(
      (version) =>
        version.startsWith(turn.answer) || this.#isWhole(requestId, version, turn.answer),
    );
    switch (turn.state) {
      case "canceled": {
        if (isBegun || turn.answer === CANCELLED) return true;
        if (!turn.answer.startsWith(FAILED) || written.state === "completed") return false;
        // Its run can fail at the moment at which its user stops it. If Core ends before it has stored that, the next
        // one only knows of the stop.
        return written.state !== "cancelled" || this.state.hasToldOfFailure(requestId);
      }
      case "failed":
        return isBegun || turn.answer.startsWith(FAILED);
      default:
        // The end of an answer can come from a Core that is gone, while the next one still works on it again.
        return this.#lastVersions(written).some((text) =>
          this.#isWhole(requestId, text, turn.answer),
        );
    }
  }

  #lastVersions({ state, text, versions }: WrittenAnswer): readonly string[] {
    return state === "running" ? versions : [text];
  }

  #isWhole(requestId: string, text: string, answer: string): boolean {
    if (answer === text) return true;
    const calls = this.callsOf(requestId);
    // The prompt after a compaction no longer says what the agent wrote before it.
    if (!calls.some(({ isCompacted }) => isCompacted)) return false;
    const said = calls
      .flatMap(({ answer: own, aside }) => [own ?? "", aside ?? ""])
      .filter((one) => one !== "")
      .sort((one, other) => other.length - one.length);
    const rest = said.reduce((left, one) => left.replaceAll(one, ""), answer);
    const last = calls.at(-1)!.answer ?? "";
    return rest === "" && (last === NO_REPLY || answer.endsWith(last));
  }

  /** What the prompt of this call has of the answer to the request. */
  #textBefore(call: ModelCall, { inputs: [name = ""] }: Request): string {
    return (this.#following.get(call)?.get(name) ?? []).join("");
  }

  /** The whole answer to the request once Core has all of this call. */
  textAt(call: ModelCall, owner: Request): string {
    const own = call.answer === NO_REPLY ? undefined : call.answer;
    return this.#textBefore(call, owner) + (own ?? call.aside ?? "");
  }
}

function callsOf(act: Act): readonly Pick<Call, "toolCallId">[] {
  if ("calls" in act) return act.calls;
  return "toolCallId" in act ? [act] : [];
}

function followingIn(prompt: Prompt): ReadonlyMap<string, readonly string[]> {
  const following = new Map<string, string[]>();
  for (const message of prompt) {
    if (message.role === "user") {
      for (const name of texts([message]).flatMap(namesIn))
        if (!following.has(name)) following.set(name, []);
      continue;
    }
    if (message.role !== "assistant") continue;
    for (const part of message.content)
      if (part.type === "text") for (const said of following.values()) said.push(part.text);
  }
  return following;
}
