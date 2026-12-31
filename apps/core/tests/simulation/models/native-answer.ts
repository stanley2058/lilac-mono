import type { NativeRuntime } from "@stanley2058/lilac-surface-native/runtime";
import type { Domain } from "../engine/decisions";
import type { Generation, Simulation } from "../engine/simulation";
import type { Delivery } from "./native-ledger";

const CHUNKS: Domain = [2, 1, 4, 9];
/** More messages than a turn has in the window of a client, and more bytes than a window has. */
const LONG_CHUNKS: Domain = [2, 1, 9, 40, 140];
/** Around the window in which production joins paragraphs, and long enough for a client to reconnect. */
const GAPS: Domain = [40, 1, 499, 700, 4_800, 31_000];
const TOOLS: Domain = ["none", "complete", "failed"];
const TEXTS: Domain = ["line", "paragraphs", "long"];
/** The model fails in the middle of a step, and the runner takes back what the step wrote. */
const RETRIES: Domain = ["none", "retry"];
const LONG_TEXT = "0123456789".repeat(900);
/** After the first parts of a long answer, only some of them take time. */
const TIMED_PARTS = 4;

export type NativeOutput = NonNullable<ReturnType<NativeRuntime["createOutput"]>>;

export type Run = {
  readonly delivery: Delivery;
  readonly waiting: Delivery[];
  readonly cancelled: PromiseWithResolvers<void>;
  isCancelled: boolean;
};

/** In production's sense, a line is text that ends with a blank line, and a text can have several. */
function deltasOf(kind: string, title: string): readonly string[] {
  if (kind === "paragraphs")
    return [
      title.slice(0, 8),
      `${title.slice(8)}\r`,
      "\n\r\n```ts\nfirst();\n\n",
      "second();\n```\n\n",
      `The end of it.`,
    ];
  const text = kind === "long" ? `${title}\n\n${LONG_TEXT}\n\n` : `${title}\n\n`;
  return [text.slice(0, 8), text.slice(8)];
}

/** Writes the answer to one request through production's native output, part by part. */
export class AnswerWriter {
  readonly #life: string;

  constructor(
    private readonly simulation: Simulation,
    private readonly generation: Generation,
    private readonly run: Run,
    private readonly output: NativeOutput,
    private readonly length: "short" | "long",
  ) {
    this.#life = `${run.delivery.name} in ${generation.id}`;
  }

  /** Returns false when the output failed, which ends the runner too. */
  async write(): Promise<boolean> {
    const { run } = this;
    const { delivery } = run;
    const size = Number(
      this.simulation.choose(`chunks:${this.#life}`, this.length === "long" ? LONG_CHUNKS : CHUNKS),
    );
    for (
      let part = delivery.texts.length;
      !run.isCancelled && (part < size || delivery.unwritten.length > 0);
      part += 1
    ) {
      if (!(await this.#useTool(part))) return true;
      if (!(await this.#writePart(part))) return true;
      const { frontier, barrier } = this.output.captureCheckpoint();
      if ((await barrier).isErr()) return false;
      delivery.storePart(frontier);
    }
    return true;
  }

  /** Returns false when the run is cancelled before the end of the part. */
  async #writePart(part: number): Promise<boolean> {
    const { run, simulation, output } = this;
    const { delivery } = run;
    const joined = run.waiting.splice(0);
    delivery.consumed.push(...joined);
    delivery.unwritten.push(...joined);
    const heard = delivery.unwritten.map(({ name }) => ` Heard ${name}.`).join("");
    const key = `${this.#life}/${part}`;
    const deltas = deltasOf(
      String(simulation.choose(`text:${key}`, TEXTS)),
      `Part ${part + 1} for ${delivery.name}.${heard}`,
    );
    const stepId = this.#stepId(part);
    const fails = simulation.choose(`retry:${key}`, RETRIES) === "retry";
    if (fails) {
      if (!(await this.#stream(`${key} failed`, stepId, deltas.slice(0, -1), part))) return false;
      delivery.discardPart();
      output.reset(this.generation.uuid(), stepId);
    }
    if (!(await this.#stream(key, stepId, deltas, part))) return false;
    output.textEnd(key);
    output.stepEnd("stop");
    return true;
  }

  async #stream(
    partId: string,
    stepId: string,
    deltas: readonly string[],
    part: number,
  ): Promise<boolean> {
    const { delivery } = this.run;
    this.output.textStart({ partId, stepId, phase: "final_answer" });
    for (const [index, delta] of deltas.entries()) {
      if (index > 0 && !(await this.#pass(`gap:${partId}/${index}`, part))) return false;
      delivery.write(delta);
      this.output.textDelta(partId, delta);
    }
    return true;
  }

  async #useTool(part: number): Promise<boolean> {
    const { output, run, simulation } = this;
    const key = `${this.#life}/${part}`;
    const state = String(simulation.choose(`tool:${key}`, TOOLS));
    if (state === "none") return !run.isCancelled;
    const stepId = this.#stepId(part);
    const activity = {
      activityId: `tool ${part}`,
      stepId,
      kind: "tool",
      label: "Reads a file",
    } as const;
    output.activity({ ...activity, state: "start" });
    if (!(await this.#pass(`gap:${key} tool`, part))) return false;
    output.activity({ ...activity, state: state === "failed" ? "failed" : "complete" });
    return true;
  }

  #stepId(part: number): string {
    return `${this.run.delivery.request.requestId}:step:${part}`;
  }

  /** Waits, unless the run is cancelled first. */
  async #pass(key: string, part: number): Promise<boolean> {
    const { run } = this;
    if (run.isCancelled) return false;
    if (part >= TIMED_PARTS && part % 16 !== 0) return true;
    const waited = Promise.withResolvers<void>();
    const timer = this.generation.after(
      `writes ${run.delivery.name}`,
      Number(this.simulation.choose(key, GAPS)),
      waited.resolve,
    );
    await Promise.race([waited.promise, run.cancelled.promise]);
    timer.cancel();
    return !run.isCancelled;
  }
}
