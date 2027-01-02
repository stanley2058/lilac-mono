import { attachedName, noteOf } from "../../models/tools/plan";
import type { PromptedCall } from "../../models/tools/prompt";
import type { ToolAgent } from "../../models/tools/agent";
import type { HistoryTurn } from "../../models/native-history";
import type { Check } from "../core/state";
import { hasLostOutput } from "./losses";
import type { NativeState } from "./state";

type Written = { readonly id: string; readonly threadId: string; readonly generation: number };

/** An error proves nothing, because the server can have done its work when the answer is lost. */
function succeeded({ output = "", isInterrupted }: PromptedCall): boolean {
  return !isInterrupted && output.includes('\\"ok\\":true');
}

/** What the agent sends with the tools of the tool server is in its conversation, and once. */
export class ToolOutputChecks implements Check {
  #prompts = 0;
  /** By call, the last turn that was looked at. */
  readonly #turns = new Map<string, HistoryTurn>();
  readonly #files = new Map<string, { readonly requestId: string }>();
  /** By call, with the state of the conversation when the agent heard of it. */
  readonly #notes = new Map<string, Written>();

  constructor(
    private readonly state: NativeState,
    private readonly agent: ToolAgent,
  ) {}

  #violation(invariant: string, operation: string, detail: string): never {
    return this.state.simulation.violation({ invariant, operation, detail });
  }

  #copiesOf(id: string): number {
    const text = `assistant: ${noteOf(id)}`;
    return [...this.state.history.threads.values()]
      .filter(({ deleted }) => !deleted)
      .flatMap((thread) => this.state.history.latest(thread.id).turns)
      .flatMap(({ messages }) => [...messages.values()])
      .filter((message) => message === text).length;
  }

  #listen(): void {
    const { requests, history } = this.state;
    for (const { calls } of this.agent.prompts.slice(this.#prompts))
      for (const call of calls) {
        const asked = this.agent.steps.asked.get(call.id);
        const request = requests.get(asked?.deliveryId ?? "");
        // After a crash, the agent can hear that it is unclear what has become of a file, and sends it again.
        if (call.isInterrupted) this.#files.delete(call.id);
        if (!asked || !request || !succeeded(call)) continue;
        if (asked.kind === "attaches-a-file") this.#files.set(call.id, request);
        const threadId = this.state.inputOf(request)?.threadId;
        if (asked.kind !== "sends-a-message" || !threadId || this.#notes.has(call.id)) continue;
        const { historyGeneration } = history.thread(threadId);
        this.#notes.set(call.id, { id: call.id, threadId, generation: historyGeneration });
      }
    this.#prompts = this.agent.prompts.length;
  }

  #turnOf(requestId: string): HistoryTurn | undefined {
    const { history } = this.state;
    const input = history.inputs.find(
      (candidate) => candidate.requestId === requestId && candidate.mode !== "steer",
    );
    if (!input?.turnId || history.thread(input.threadId).deleted) return undefined;
    return history.latest(input.threadId).turns.find(({ id }) => id === input.turnId);
  }

  check(): void {
    this.#listen();
    for (const [id, { kind }] of this.agent.steps.asked) {
      if (kind !== "sends-a-message") continue;
      const copies = this.#copiesOf(id);
      if (copies > 1)
        this.#violation("message-is-sent-once", "send", `"${noteOf(id)}" is there ${copies} times`);
    }
    for (const [id, { requestId }] of this.#files) this.#requireFile(id, requestId);
  }

  #requireFile(id: string, requestId: string): void {
    const turn = this.#turnOf(requestId);
    if (!turn || this.#turns.get(id) === turn) return;
    this.#turns.set(id, turn);
    const count = turn.files.filter((file) => file === attachedName(id)).length;
    if (count > 1)
      this.#violation("file-is-in-its-answer", "twice", `${attachedName(id)} is there twice`);
    if (turn.state !== "complete" || count === 1 || hasLostOutput(this.state, requestId)) return;
    this.#violation(
      "file-is-in-its-answer",
      "missing",
      `Turn ${turn.position} is complete without ${attachedName(id)}, which its agent has sent`,
    );
  }

  /** Once nothing waits any more. A rewind takes a message away with what is around it. */
  missing(): readonly string[] {
    const { history } = this.state;
    return [...this.#notes.values()]
      .filter(({ threadId, generation }) => {
        const thread = history.thread(threadId);
        return !thread.deleted && thread.historyGeneration === generation;
      })
      .filter(({ id }) => this.#copiesOf(id) === 0)
      .map(({ id }) => `"${noteOf(id)}" is not in its conversation`);
  }
}
