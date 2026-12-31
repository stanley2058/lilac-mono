import type { Domain } from "../engine/decisions";
import type { Generation, Simulation } from "../engine/simulation";

const DURATIONS: Domain = [300, 5_000, 45_000, 100_000];
const ENDS: Domain = ["answers", "fails", "no receipt"];
const OUTPUTS: Domain = ["none", "final", "steady"];
/** What an agent does with an interrupt. The engine waits 10 s for one that it interrupts as idle. */
const STOPS: Domain = ["at once", "after 3000", "after 15000", "answers first"];
/** Longer than any idle timeout of a case that has one. */
const SILENCE_MS = 24 * 60 * 60_000;

export type Headers = Record<string, string> & {
  readonly request_id: string;
  readonly session_id: string;
  readonly request_client: "unknown";
};

/** What the runner keeps in its own database from accepting a request until the end of its run. */
export type AcceptedWork = {
  readonly name: string;
  readonly prompt: string;
  readonly headers: Headers;
  readonly runId: string;
  readonly operationId: string;
  readonly dispatchEpoch: string;
  /** What the request asks for besides its prompt. */
  readonly asked: unknown;
  /** The life of Core that accepted it. A later one continues it. */
  readonly acceptedBy: Generation;
  cancelled: boolean;
};

/** An agent and the life of Core that it works in. */
export type WorkingAgent = { readonly work: AcceptedWork; readonly by: Generation };

export type Receipt = {
  readonly state: "resolved" | "failed" | "cancelled";
  readonly output: string | null;
  readonly detail: string | null;
};

export type Behaviour = {
  readonly duration: number;
  readonly end: string;
  readonly output: string;
};

/** Agents that a case needs at a moment when nothing is left to chance. */
export type Script = (runId: string) => Partial<Behaviour> | undefined;

/** What became of every agent, as the rules of the scenario need it. */
export class AgentLedger {
  /** By dispatch, because an older delivery of a request can arrive after a newer one. */
  readonly accepted = new Map<string, AcceptedWork>();
  /** The agents that work now, by dispatch. */
  readonly working = new Map<string, WorkingAgent>();
  readonly receipts = new Map<string, Receipt>();
  /** Requests of agents that ended, or never began, without telling how. */
  readonly unexplained = new Set<string>();
  /** Requests whose agent was told to stop, or that were dropped before they had one. */
  readonly interrupted = new Set<string>();
  readonly #executions = new Map<string, number>();
  readonly #settled = new Set<string>();

  constructor(
    private readonly simulation: Simulation,
    private readonly input: {
      readonly answer: (prompt: string, execution: number) => string;
      readonly stateOf: (runId: string) => string | undefined;
      /** Whether an agent can say nothing and never end, which only an idle timeout can settle. */
      readonly canBeSilent: boolean;
      readonly script: Script;
    },
  ) {}

  nameFor(prompt: string): string {
    return this.simulation.uniqueId(`agent(${prompt})`);
  }

  /** The agents of a run that work in a Core that still runs. */
  workingFor(runId: string): readonly AcceptedWork[] {
    return [...this.working.values()]
      .filter(({ work, by }) => work.runId === runId && by.alive)
      .map(({ work }) => work);
  }

  behaviour(work: AcceptedWork): Behaviour {
    const { simulation } = this;
    const key = (kind: string): string => simulation.uniqueId(`${kind}:(${work.name})`);
    const duration = Number(simulation.choose(key("work"), DURATIONS));
    const end = String(simulation.choose(key("agent"), ENDS));
    const output = String(simulation.choose(key("output"), OUTPUTS));
    const silent =
      this.input.canBeSilent && simulation.choose(key("silence"), ["no", "yes"]) === "yes";
    return {
      duration: silent ? SILENCE_MS : duration,
      end,
      output: silent ? "none" : output,
      ...this.input.script(work.runId),
    };
  }

  stopsHow(work: AcceptedWork): string {
    const { simulation } = this;
    return String(simulation.choose(simulation.uniqueId(`stop:(${work.name})`), STOPS));
  }

  starts(work: AcceptedWork, by: Generation): number {
    const step = `${work.runId} ${work.operationId}`;
    const state = this.input.stateOf(work.runId);
    if (state !== "running")
      this.#broken("ended-run-starts-no-agent", work, `started, although its run is ${state}`);
    if (this.#settled.has(step))
      this.#broken("step-is-not-repeated", work, "started, although its step has a stored result");
    const execution = (this.#executions.get(step) ?? 0) + 1;
    this.#executions.set(step, execution);
    by.note(`${work.name} starts`);
    this.working.set(work.dispatchEpoch, { work, by });
    return execution;
  }

  answerOf(work: AcceptedWork, execution: number): string {
    return this.input.answer(work.prompt, execution);
  }

  /** The life can end right after `store`, so the receipt is known before. Returns what `store` does. */
  async stores(
    work: AcceptedWork,
    receipt: Receipt,
    store: () => Promise<boolean>,
  ): Promise<boolean> {
    const requestId = work.headers.request_id;
    const before = this.receipts.get(requestId);
    this.receipts.set(requestId, receipt);
    if (await store()) {
      if (receipt.state !== "cancelled") this.#settled.add(`${work.runId} ${work.operationId}`);
      return true;
    }
    if (before) this.receipts.set(requestId, before);
    else this.receipts.delete(requestId);
    return false;
  }

  ended(work: AcceptedWork): void {
    this.working.delete(work.dispatchEpoch);
    this.accepted.delete(work.dispatchEpoch);
  }

  #broken(invariant: string, work: AcceptedWork, what: string): never {
    return this.simulation.violation({
      invariant,
      operation: "claimWorkflowRequest",
      detail: `${work.name} ${what}`,
    });
  }
}
