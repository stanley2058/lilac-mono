import type { MockLanguageModelV4 } from "ai/test";
import type { Domain } from "../engine/decisions";
import type { Generation, Simulation } from "../engine/simulation";
import { AGENT_IDLE_TIMEOUT_MS, type Hang, type ModelConduct, type Trouble } from "./model-conduct";

export type StreamPart =
  Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"] extends ReadableStream<infer Part>
    ? Part
    : never;

/** What a run was set up with, and when. */
export type AgentSetup = {
  readonly system: string;
  readonly at: number;
};

/** One request to the provider, as far as it has come. */
export type Exchange = {
  readonly setup: AgentSetup;
  readonly generation: Generation;
  readonly deliveryId: string;
  readonly startedAt: number;
  /** The same for each request with the same prompt. */
  readonly prompt: string;
  /** What went wrong with it, once Core has heard of that. */
  trouble: Trouble | undefined;
  open: boolean;
  /** Whether Core has received all of it. */
  complete: boolean;
  /** The text that Core has received of it. */
  heard: string;
  endedAt: number | undefined;
};

/** Something that says nothing any more, and until when. */
export type Silence = {
  readonly name: string;
  readonly generation: Generation;
  readonly deliveryId: string;
  readonly since: number;
  readonly isDeaf: boolean;
  /** When Core has told it to stop. */
  stoppedAt: number | undefined;
};

/** Core takes a run for idle. */
export type Timeout = Pick<Exchange, "generation" | "deliveryId"> & {
  readonly at: number;
  /** When Core had last heard something of it. */
  readonly heardAt: number;
};

/** How long a provider or a tool works. Around the lease of a delivery, and longer than Core waits when it stops. */
const DURATIONS: Domain = [0, 1_000, 8_000, 20_000, 70_000];
/** The longest wait of production between two tries. */
const LONGEST_BACKOFF_MS = 60_000;

/** Carries what a provider says to Core, with the time that this takes and with what goes wrong. */
export class ModelStreams {
  readonly silences: Silence[] = [];
  readonly timeouts: Timeout[] = [];
  /** By run, when Core last heard something of it. */
  readonly #heardAt = new Map<string, number>();
  /** By prompt. */
  readonly #lastTrouble = new Map<string, Trouble>();
  /** When the last work that has begun is done. */
  busyUntil = 0;
  /** How long a provider or a tool works at least. */
  leastWorkMs = 0;

  constructor(
    private readonly simulation: Simulation,
    private readonly conduct: ModelConduct,
    /** Whether the provider can fail a request or break off an answer. */
    private readonly outages: boolean,
  ) {}

  heardAt(generation: Generation, deliveryId: string): number | undefined {
    return this.#heardAt.get(`${generation.id} ${deliveryId}`);
  }

  /** Core hears something of the run, from its model or from a tool. */
  hear(generation: Generation, deliveryId: string): void {
    this.#heardAt.set(`${generation.id} ${deliveryId}`, this.simulation.now);
  }

  giveUp(generation: Generation, deliveryId: string): void {
    const heardAt = this.heardAt(generation, deliveryId) ?? 0;
    this.timeouts.push({ generation, deliveryId, at: this.simulation.now, heardAt });
    generation.note(`the run of ${deliveryId} is idle`);
  }

  #occupy(ms: number): void {
    this.busyUntil = Math.max(this.busyUntil, this.simulation.now + ms);
  }

  /** Lets the time pass that the work of a service takes. */
  async work(generation: Generation, name: string, signal?: AbortSignal): Promise<void> {
    const ms = Number(this.simulation.choose(`time:${generation.id}>${name}`, DURATIONS));
    await this.#wait(generation, `${name} works`, Math.max(ms, this.leastWorkMs), signal);
  }

  async #wait(
    generation: Generation,
    label: string,
    ms: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (ms === 0) return;
    this.#occupy(ms);
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = generation.after(label, ms, resolve);
    const abort = (): void => {
      timer.cancel();
      resolve();
    };
    signal?.addEventListener("abort", abort, { once: true });
    await promise;
    signal?.removeEventListener("abort", abort);
  }

  /** Says nothing until Core tells it to stop, and a deaf one not even then. */
  async hang(
    { generation, deliveryId }: Pick<Exchange, "generation" | "deliveryId">,
    name: string,
    hang: Hang,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const { now: since } = this.simulation;
    const isDeaf = hang === "deaf";
    const silence: Silence = {
      name,
      generation,
      deliveryId,
      since,
      isDeaf,
      stoppedAt: undefined,
    };
    this.silences.push(silence);
    this.#occupy(AGENT_IDLE_TIMEOUT_MS + LONGEST_BACKOFF_MS);
    generation.note(`${name} hangs${isDeaf ? " and hears nothing" : ""}`);
    const waiting = generation.exchange<void>("model", `${name} hangs`, () => {}, {
      resend: this.outages ? false : "always",
    });
    const stop = (): void => {
      silence.stoppedAt ??= this.simulation.now;
      if (!isDeaf) waiting.abandon(new DOMException("Aborted", "AbortError"));
    };
    if (signal?.aborted) stop();
    signal?.addEventListener("abort", stop, { once: true });
    await waiting.answer;
  }

  async serve(input: {
    readonly name: string;
    readonly exchange: Exchange;
    readonly parts: readonly StreamPart[];
    readonly abortSignal: AbortSignal | undefined;
    /** What the provider says instead of an answer. */
    readonly refusal?: unknown;
  }): Promise<{ stream: ReadableStream<StreamPart> }> {
    const { name, exchange, abortSignal, refusal } = input;
    const { generation, deliveryId } = exchange;
    const parts = [...input.parts];
    const trouble = this.conduct.troubleOf(
      generation,
      name,
      this.#lastTrouble.get(exchange.prompt),
    );
    if (trouble) this.#lastTrouble.set(exchange.prompt, trouble);
    else this.#lastTrouble.delete(exchange.prompt);
    const hang = this.conduct.hangOf(generation, name, ["no", "at once", "midway"]);
    /** The last part ends the answer, so what goes wrong comes before it. */
    const troubledPart = trouble ? Math.min(trouble.after, parts.length - 1) : undefined;
    const silentPart = hang === "midway" ? Math.floor(parts.length / 2) : undefined;
    const close = (): void => {
      exchange.open = false;
      exchange.endedAt ??= this.simulation.now;
    };
    const fail = (): unknown => {
      exchange.trouble = trouble;
      this.#occupy(LONGEST_BACKOFF_MS);
      generation.note(`${name} is ${trouble!.name}`);
      close();
      return trouble!.error();
    };
    const receive = async (operation: string): Promise<void> => {
      abortSignal?.throwIfAborted();
      const sent = generation.exchange<string>(
        "model",
        operation,
        (reply) => reply({ value: "done" }),
        { resend: this.outages ? false : "always" },
      );
      const abort = (): void => sent.abandon(new DOMException("Aborted", "AbortError"));
      abortSignal?.addEventListener("abort", abort, { once: true });
      try {
        await sent.answer;
      } finally {
        abortSignal?.removeEventListener("abort", abort);
      }
    };
    this.hear(generation, deliveryId);
    try {
      await receive("request");
      await this.work(generation, name, abortSignal);
      abortSignal?.throwIfAborted();
      if (hang === "at once") await this.hang(exchange, name, hang, abortSignal);
      if (trouble?.arrives === "as a refusal") throw fail();
      if (refusal !== undefined) throw refusal;
    } catch (error) {
      close();
      throw error;
    }
    let sent = 0;
    const next = async (controller: ReadableStreamDefaultController<StreamPart>): Promise<void> => {
      const part = parts.shift();
      if (!part) {
        exchange.complete = exchange.trouble === undefined;
        close();
        controller.close();
        return;
      }
      const pace = this.conduct.paceOf(generation, name, sent);
      await this.#wait(generation, `${name} thinks`, pace, abortSignal);
      if (sent === silentPart) await this.hang(exchange, name, hang, abortSignal);
      await receive("part");
      if (trouble && sent === troubledPart) {
        const error = fail();
        if (trouble.arrives === "as a break") throw error;
        parts.length = 0;
        controller.enqueue({ type: "error", error });
        return;
      }
      sent += 1;
      this.hear(generation, deliveryId);
      if (part.type === "text-delta") exchange.heard += part.delta;
      controller.enqueue(part);
    };
    const stream = new ReadableStream<StreamPart>(
      {
        async pull(controller) {
          try {
            await next(controller);
          } catch (error) {
            close();
            controller.error(error);
          }
        },
        cancel: close,
      },
      { highWaterMark: 0 },
    );
    return { stream };
  }
}
