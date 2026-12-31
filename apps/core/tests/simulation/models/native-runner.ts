import type { LilacBus } from "@stanley2058/lilac-event-bus";
import type { NativeRuntime } from "@stanley2058/lilac-surface-native/runtime";
import type { SqliteTranscriptStore } from "@stanley2058/lilac-transcript/transcript-store";
import type { Domain } from "../engine/decisions";
import type { Generation, Simulation } from "../engine/simulation";
import type { Production } from "../production";
import { AnswerWriter, type NativeOutput, type Run } from "./native-answer";
import {
  Delivery,
  type DeliveryLedger,
  type DeliveryState,
  type TranscriptMessages,
} from "./native-ledger";

const HANDOFFS: Domain = [1, 40, 700, 6_000];
const ENDS: Domain = ["complete", "failed"];
/**
 * What a publish of a request comes to. Production stores the request before it sends it. So an error can mean
 * that the runner has it, that a later attempt brings it, or that it was not stored at all.
 */
const PUBLISH_FATES: Domain = ["ok", "taken", "later", "lost"];
/** `RETRY_INTERVAL_MS` in publication-retry.ts */
const PUBLISH_AGAIN_MS = 5_000;

type RequestEnvelope = {
  readonly data: {
    readonly requestDeliveryId: string;
    readonly queue: string;
    readonly messages: TranscriptMessages;
    readonly raw: { readonly native: { readonly inputId: string } };
  };
  readonly headers: { readonly request_id: string; readonly session_id: string };
};

type Session = {
  readonly queue: Delivery[];
  run: Run | undefined;
  drain: Promise<void>;
};

/**
 * Stands in for `bus-agent-runner.ts` and the request delivery in what the native surface depends on. It
 * accepts a request before the publish returns, runs one request of a conversation at a time, lets steers
 * join the run, writes the answer through production's native output, and continues accepted work after a
 * restart.
 */
export class NativeRunner {
  readonly #sessions = new Map<string, Session>();
  readonly #blocked = new Set<string>();

  constructor(
    private readonly input: {
      readonly generation: Generation;
      readonly simulation: Simulation;
      readonly ledger: DeliveryLedger;
      readonly production: Pick<Production, "Result" | "eventBus">;
      readonly answers: "short" | "long";
      readonly runtime: () => NativeRuntime;
      readonly transcripts: SqliteTranscriptStore;
    },
  ) {}

  /** Core's bus, on which a request goes to this runner and everything else to Redis. */
  bus(bus: LilacBus, requestType: string): LilacBus {
    const publish = bus.publish.bind(bus);
    const intercepted = (type: string, data: unknown, options: unknown) =>
      type === requestType
        ? this.#publish(type, { data, ...(options as object) } as RequestEnvelope)
        : (publish as (...args: unknown[]) => unknown)(type, data, options);
    return new Proxy(bus, {
      get(target, key) {
        if (key === "publish") return intercepted;
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  #publish(eventType: string, envelope: RequestEnvelope) {
    const { simulation, generation, ledger, production } = this.input;
    const { Result, eventBus } = production;
    const id = envelope.data.requestDeliveryId;
    const name = this.#nameOf(envelope);
    const fate = ledger.deliveries.has(id)
      ? "ok"
      : String(
          simulation.choose(`publish:${simulation.uniqueId(`request of ${name}`)}`, PUBLISH_FATES),
        );
    if (fate !== "ok") generation.note(`fails to publish ${name}: ${fate}`);
    if (fate === "lost") ledger.refused.set(id, name);
    else this.#accept(envelope, name, fate === "later" ? PUBLISH_AGAIN_MS : 0);
    if (fate === "ok")
      return Promise.resolve(Result.ok({ id, cursor: id, topic: "cmd.request" as const }));
    return Promise.resolve(
      Result.err(
        new eventBus.EventPublishTransportFailed({
          cause: new Error("The connection was lost"),
          eventType,
          message: "Durable cmd.request preparation or publication failed",
          ...(fate === "lost" ? {} : { pending: true as const }),
        }),
      ),
    );
  }

  #nameOf({ data }: RequestEnvelope): string {
    const text = JSON.stringify(data.messages.at(-1)?.content);
    return /ask-\w+/u.exec(text)?.[0] ?? "a request";
  }

  #accept({ data, headers }: RequestEnvelope, name: string, delay: number): void {
    const { ledger, simulation } = this.input;
    const id = data.requestDeliveryId;
    ledger.refused.delete(id);
    if (ledger.deliveries.has(id)) return;
    const delivery = new Delivery(
      simulation.uniqueId(name),
      {
        requestDeliveryId: id,
        requestId: headers.request_id,
        sessionId: headers.session_id,
        raw: data.raw,
      },
      id,
      data.raw.native.inputId,
      data.queue === "steer",
      data.messages,
    );
    ledger.deliveries.set(id, delivery);
    this.#handOff(delivery, delay);
  }

  #handOff(delivery: Delivery, after = 0): void {
    const { simulation, generation } = this.input;
    const label = simulation.uniqueId(`${generation.id} takes ${delivery.name}`);
    const delay = after + Number(simulation.choose(`handoff:${label}`, HANDOFFS));
    generation.after(`intake ${delivery.name}`, delay, () => void this.#take(delivery));
  }

  /** What an earlier life of Core accepted. Its consumed steers belong to the runs that consumed them. */
  resume(): void {
    const owned = [...this.input.ledger.deliveries.values()].filter(
      ({ state }) => state === "owned",
    );
    const consumed = new Set(owned.flatMap((delivery) => delivery.consumed));
    for (const delivery of owned) if (!consumed.has(delivery)) this.#handOff(delivery);
  }

  #session(id: string): Session {
    const session = this.#sessions.get(id) ?? {
      queue: [],
      run: undefined,
      drain: Promise.resolve(),
    };
    this.#sessions.set(id, session);
    return session;
  }

  async #take(delivery: Delivery): Promise<void> {
    if (delivery.state !== "owned") return;
    if (!this.#valid(delivery)) return this.#reject(delivery);
    const session = this.#session(delivery.request.sessionId);
    if (!delivery.steers) {
      session.queue.push(delivery);
      this.#drain(session);
      return;
    }
    if (session.run?.delivery.request.requestId === delivery.request.requestId) {
      session.run.waiting.push(delivery);
      return;
    }
    this.#settle(delivery, "abandoned");
  }

  #valid(delivery: Delivery): boolean {
    if (this.#blocked.has(delivery.request.sessionId)) return false;
    const { generation, runtime } = this.input;
    return runtime()
      .execution.runnerLifecycle.validate(delivery.request)
      .match({
        ok: () => true,
        err: (error) => {
          generation.note(`refuses ${delivery.name}: ${error.message}`);
          return false;
        },
      });
  }

  #settle(delivery: Delivery, state: DeliveryState): void {
    delivery.state = state;
    this.input.generation.note(`${delivery.name} is ${state}`);
  }

  async #reject(delivery: Delivery): Promise<void> {
    this.#settle(delivery, "cancelled");
    for (const steer of delivery.consumed) this.#settle(steer, "cancelled");
    const { runtime, generation, production, simulation } = this.input;
    const rejected = await runtime().execution.runnerLifecycle.rejected(delivery.deliveryId);
    rejected.match({
      ok: () => undefined,
      err: (error) => {
        const line = `${delivery.name} is not rejected: ${error.message}`;
        // The next request of the conversation could not be published.
        if (production.eventBus.EventPublishTransportFailed.is(error)) return generation.note(line);
        simulation.report(line);
      },
    });
  }

  #drain(session: Session): void {
    if (session.run) return;
    const delivery = session.queue.shift();
    if (!delivery) return;
    const run: Run = {
      delivery,
      waiting: [],
      cancelled: Promise.withResolvers<void>(),
      isCancelled: false,
    };
    session.run = run;
    const ended = Promise.withResolvers<void>();
    session.drain = ended.promise;
    this.input.generation.task(`answers ${delivery.name}`, async () => {
      const done = this.#valid(delivery) ? await this.#run(run) : await this.#refuse(delivery);
      ended.resolve();
      if (!done) return;
      session.run = undefined;
      this.#drain(session);
    });
  }

  async #refuse(delivery: Delivery): Promise<boolean> {
    await this.#reject(delivery);
    return true;
  }

  /** Returns false after a failure of the runner itself, which leaves the conversation as running. */
  async #run(run: Run): Promise<boolean> {
    const { delivery } = run;
    const { runtime, simulation, generation, answers } = this.input;
    const { request } = delivery;
    const output = runtime().createOutput({
      getSafetyMode: () => "trusted",
      requestId: request.requestId,
      sessionId: request.sessionId,
      requestClient: "native",
      recoveryOutputFrontier: delivery.frontier,
      recoveredTexts: delivery.texts,
      prompt: "",
    });
    if (!output) throw new Error(`${delivery.name} has no output`);
    output.model("openai/native-fixture");
    if (!delivery.end) {
      delivery.discardPart();
      const writer = new AnswerWriter(simulation, generation, run, output, answers);
      if (!(await writer.write())) return false;
    }
    return this.#finish(run, output);
  }

  async #finish(run: Run, output: NativeOutput): Promise<boolean> {
    const { delivery } = run;
    const { simulation, generation } = this.input;
    if (!run.isCancelled) {
      const life = `${delivery.name} in ${generation.id}`;
      const chosen = simulation.choose(`end:${life}`, ENDS) === "failed" ? "failed" : "completed";
      delivery.end ??= chosen;
    }
    const outcome = run.isCancelled ? "cancelled" : delivery.end!;
    this.#saveTranscript(delivery);
    const states = { completed: "complete", failed: "failed", cancelled: "canceled" } as const;
    if ((await output.terminal(states[outcome])).isErr()) return false;
    const missed = run.waiting.splice(0);
    if (outcome !== "cancelled") this.#session(delivery.request.sessionId).queue.unshift(...missed);
    else for (const steer of missed) this.#settle(steer, "cancelled");
    this.#settle(delivery, outcome);
    for (const steer of delivery.consumed) this.#settle(steer, "completed");
    await this.#settled(delivery, outcome);
    return true;
  }

  /** The runner logs a failure and goes on, because the maintenance of the native surface tries it again. */
  async #settled(delivery: Delivery, outcome: "completed" | "failed" | "cancelled"): Promise<void> {
    const { runtime, generation } = this.input;
    const settled = await runtime().execution.runnerLifecycle.settled(delivery.request, outcome);
    settled.match({
      ok: () => undefined,
      err: ({ message }) => generation.note(`${delivery.name} is not settled: ${message}`),
    });
  }

  #saveTranscript({ request, messages, texts }: Delivery): void {
    const { requestId, sessionId } = request;
    const answer = { role: "assistant" as const, content: texts.join("") };
    this.input.transcripts
      .saveRequestTranscript({
        requestId,
        sessionId,
        requestClient: "native",
        messages: [...messages, answer],
        finalText: answer.content,
      })
      .unwrap();
  }

  readSubagentSnapshot(): undefined {}

  async cancelNativeSession(sessionId: string) {
    const { production, generation } = this.input;
    generation.note("cancels what runs");
    this.#blocked.add(sessionId);
    const session = this.#session(sessionId);
    for (const delivery of session.queue.splice(0)) await this.#reject(delivery);
    if (session.run) {
      session.run.isCancelled = true;
      session.run.cancelled.resolve();
    }
    await session.drain;
    this.#blocked.delete(sessionId);
    return production.Result.ok(undefined);
  }
}
