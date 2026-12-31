import type { LilacBus } from "@stanley2058/lilac-event-bus";
import type { DurableWorkflowStore } from "@stanley2058/lilac-workflow/durable-workflow-store";
import type { Generation } from "../engine/simulation";
import type { Production } from "../production";
import type { AcceptedWork, AgentLedger, Behaviour, Headers, Receipt } from "./workflow-agents";

/** WORKFLOW_REQUEST_CLAIM_HEARTBEAT_MS in bus-agent-runner.ts */
const CLAIM_REFRESH_MS = 10_000;
/** How often an agent with steady output says something. */
const OUTPUT_MS = 8_000;
const USAGE = { inputTokens: 3, outputTokens: 2, totalTokens: 5 };

type Dispatch = {
  readonly runId: string;
  readonly operationId: string;
  readonly dispatchEpoch: string;
};
type RunnerRaw = {
  readonly workflow: Dispatch;
  readonly subagent: { readonly profile: string; readonly reasoning?: string };
  readonly workflowDispatchEpoch?: string;
};
type LifecycleState = "running" | "resolved" | "failed" | "cancelled";

/**
 * Stands in for `bus-agent-runner.ts` in what the workflow engine depends on: it accepts a request before it
 * acknowledges the delivery, gives each session one agent at a time, continues accepted work after a restart,
 * holds the claim of the dispatch while an agent works, and stores the receipt before it announces the end.
 */
export class WorkflowRunner {
  readonly #owner: string;
  readonly #aborts = new Map<AcceptedWork, () => void>();
  /** The sessions with an agent, and what waits for its end. */
  readonly #sessions = new Map<string, AcceptedWork[]>();
  #active = false;

  constructor(
    private readonly input: {
      readonly generation: Generation;
      readonly bus: LilacBus;
      readonly store: DurableWorkflowStore;
      readonly production: Production;
      readonly ledger: AgentLedger;
      /** Compares what a request and its policy ask for with what the workflow has asked for. */
      readonly checkRequest?: (work: AcceptedWork, policy: object) => void;
      /** The runner cannot do without its subscription, so Core ends. */
      readonly fatal: (error: Error) => void;
    },
  ) {
    this.#owner = `agent-runner:${input.generation.id}`;
  }

  async start(): Promise<void> {
    const { bus, production, ledger } = this.input;
    const { eventBus, Result } = production;
    for (const work of ledger.accepted.values()) this.#claim(work);
    const started = await bus.subscribeTopic(
      "cmd.request",
      {
        mode: "work",
        subscriptionId: "runner",
        consumerId: this.#owner,
        batch: { maxWaitMs: 1_000 },
      },
      async (message) => {
        if (message.type === eventBus.lilacEventTypes.CmdRequestMessage) {
          const { queue, messages, modelOverride } = message.data;
          const headers = message.headers as Headers;
          const raw = message.data.raw as RunnerRaw;
          if (queue === "interrupt") this.#cancel(headers.request_id, raw.workflowDispatchEpoch);
          else this.#accept(headers, String(messages[0]?.content), raw, modelOverride);
        }
        return Result.ok(undefined);
      },
      () => "commit",
    );
    if (started.isErr()) throw started.error;
    void started.value.done.then((done) => {
      if (done.isErr()) this.input.fatal(done.error);
    });
  }

  /** The engine starts before the runner continues with what it had accepted. */
  activate(): void {
    this.#active = true;
    for (const work of this.input.ledger.accepted.values()) this.#enqueue(work);
  }

  #accept(headers: Headers, prompt: string, raw: RunnerRaw, model: string | undefined): void {
    const { ledger, generation } = this.input;
    const { runId, operationId, dispatchEpoch } = raw.workflow;
    if (ledger.accepted.has(dispatchEpoch)) return;
    const { profile, reasoning } = raw.subagent;
    const work = {
      name: ledger.nameFor(prompt),
      prompt,
      headers,
      runId,
      operationId,
      dispatchEpoch,
      asked: { profile, model, reasoning },
      acceptedBy: generation,
      cancelled: false,
    };
    ledger.accepted.set(dispatchEpoch, work);
    if (this.#active) this.#enqueue(work);
  }

  #enqueue(work: AcceptedWork): void {
    const session = work.headers.session_id;
    const waiting = this.#sessions.get(session);
    if (waiting) {
      waiting.push(work);
      return;
    }
    this.#sessions.set(session, []);
    this.#run(work);
  }

  /** An interrupt that names a dispatch must not reach a newer one of the same request. */
  #cancel(requestId: string, dispatchEpoch: string | undefined): void {
    const { ledger, generation } = this.input;
    for (const work of [...ledger.accepted.values()]) {
      if (work.headers.request_id !== requestId) continue;
      if (dispatchEpoch !== undefined && dispatchEpoch !== work.dispatchEpoch) continue;
      ledger.interrupted.add(requestId);
      work.cancelled = true;
      const waiting = this.#sessions.get(work.headers.session_id);
      const place = waiting?.indexOf(work) ?? -1;
      if (place < 0) {
        this.#aborts.get(work)?.();
        continue;
      }
      waiting!.splice(place, 1);
      ledger.ended(work);
      const { headers } = work;
      generation.task(`${work.name} is dropped`, () => this.#announce(work, "cancelled", headers));
    }
  }

  #claim(work: AcceptedWork): boolean {
    return this.input.store.claimWorkflowRequest({
      requestId: work.headers.request_id,
      dispatchEpoch: work.dispatchEpoch,
      ownerId: this.#owner,
      now: Date.now(),
    });
  }

  #run(work: AcceptedWork): void {
    const session = work.headers.session_id;
    this.input.generation.task(work.name, async () => {
      await this.#execute(work);
      this.input.store.expireWorkflowRequest(work.headers.request_id, Date.now(), {
        ownerId: this.#owner,
        dispatchEpoch: work.dispatchEpoch,
      });
      this.input.ledger.ended(work);
      const next = this.#sessions.get(session)?.shift();
      if (next) this.#run(next);
      else this.#sessions.delete(session);
    });
  }

  async #execute(work: AcceptedWork): Promise<void> {
    const { store, generation, ledger } = this.input;
    const { request_id: requestId, session_id: sessionId, request_client: platform } = work.headers;
    const authorized = await store.takeWorkflowRequest({
      requestId,
      sessionId,
      platform,
      runId: work.runId,
      operationId: work.operationId,
      dispatchEpoch: work.dispatchEpoch,
      ownerId: this.#owner,
    });
    if (!authorized) {
      generation.note(`${work.name} is not authorized`);
      await this.#announce(work, "failed");
      return;
    }
    this.input.checkRequest?.(work, authorized.policy);
    const execution = ledger.starts(work, generation);
    const behaviour = ledger.behaviour(work);
    await this.#announce(work, "running");
    const stopped = await this.#work(work, behaviour);
    if (behaviour.end === "no receipt" && !stopped) {
      generation.note(`${work.name} ends without a receipt`);
      ledger.unexplained.add(requestId);
      await this.#announce(work, "failed");
      return;
    }
    const receipt = this.#receiptOf(work, behaviour, execution, stopped);
    const recorded = await ledger.stores(work, receipt, () =>
      store.recordWorkflowRequestEnd({
        requestId,
        runId: work.runId,
        operationId: work.operationId,
        dispatchEpoch: work.dispatchEpoch,
        ownerId: this.#owner,
        state: receipt.state,
        ...(receipt.detail === null ? {} : { detail: receipt.detail }),
        ...(receipt.output === null ? {} : { output: receipt.output, usage: USAGE }),
        now: Date.now(),
      }),
    );
    generation.note(`${work.name} ${receipt.state}, receipt ${recorded}`);
    if (!recorded) return;
    if (behaviour.output !== "none" && receipt.output !== null)
      await this.#say(work, "final", receipt.output);
    await this.#announce(work, receipt.state);
  }

  #receiptOf(work: AcceptedWork, { end }: Behaviour, execution: number, stopped: boolean): Receipt {
    if (stopped) return { state: "cancelled", output: null, detail: "cancelled by interrupt" };
    if (end !== "fails") {
      const output = this.input.ledger.answerOf(work, execution);
      return { state: "resolved", output, detail: null };
    }
    const detail = `agent ${execution} failed`;
    return { state: "failed", output: `Error: ${detail}`, detail };
  }

  /** Whether the agent was stopped before it had an answer. */
  #work(work: AcceptedWork, { duration, output }: Behaviour): Promise<boolean> {
    if (work.cancelled) return Promise.resolve(true);
    const { store, ledger, generation } = this.input;
    const requestId = work.headers.request_id;
    return new Promise((resolve) => {
      let stopping: ReturnType<typeof setTimeout> | undefined;
      let words = 0;
      const finish = (stopped: boolean): void => {
        for (const timer of [end, stopping]) clearTimeout(timer);
        for (const timer of [refresh, speech]) clearInterval(timer);
        this.#aborts.delete(work);
        resolve(stopped);
      };
      const end = setTimeout(() => finish(false), duration);
      const refresh = setInterval(() => {
        if (!store.refreshWorkflowRequestClaim(requestId, this.#owner, Date.now())) finish(true);
      }, CLAIM_REFRESH_MS);
      const speech =
        output === "steady"
          ? setInterval(() => {
              words += 1;
              const kind = words % 3 === 0 ? "reset" : "delta";
              generation.task(`${work.name} says`, () => this.#say(work, kind, `${words}`));
            }, OUTPUT_MS)
          : undefined;
      this.#aborts.set(work, () => {
        if (stopping) return;
        const how = ledger.stopsHow(work);
        if (how === "at once") return finish(true);
        const answers = how === "answers first";
        stopping = setTimeout(() => finish(!answers), answers ? 1_000 : Number(how.split(" ")[1]));
      });
    });
  }

  async #say(work: AcceptedWork, kind: "delta" | "reset" | "final", text: string): Promise<void> {
    const { bus, production } = this.input;
    const { lilacEventTypes: types } = production.eventBus;
    const headers = { ...work.headers, workflow_dispatch_epoch: work.dispatchEpoch };
    if (kind === "delta")
      await bus.publish(types.EvtAgentOutputDeltaText, { delta: text, seq: 1 }, { headers });
    else if (kind === "reset")
      await bus.publish(types.EvtAgentOutputTextReset, { text }, { headers });
    else await bus.publish(types.EvtAgentOutputResponseText, { finalText: text }, { headers });
  }

  async #announce(
    work: AcceptedWork,
    state: LifecycleState,
    headers: Headers = { ...work.headers, workflow_dispatch_epoch: work.dispatchEpoch },
  ): Promise<void> {
    const { bus, production, generation } = this.input;
    const published = await bus.publish(
      production.eventBus.lilacEventTypes.EvtRequestLifecycleChanged,
      { state, ts: Date.now() },
      { headers },
    );
    published.match({
      ok: () => undefined,
      err: (error) => generation.note(`${work.name} could not announce ${state}: ${error.message}`),
    });
  }
}
