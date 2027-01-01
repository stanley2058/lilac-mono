import type { Domain } from "../engine/decisions";
import type { Generation, Simulation } from "../engine/simulation";

const FAULTS: Domain = ["none", "no start", "dies", "tears", "ignores SIGTERM", "slow", "split"];
const SLOW_MS = 700;

/** One start of the program that runs a workflow, and what goes wrong with it. */
export type SandboxStart = { readonly name: string; readonly fault: string };

/** What can go wrong with the programs that run workflows, one decision for each start. */
export class SandboxFaults {
  /** What is wrong with each start that has no fault of its own. */
  usual = "none";
  /** The starts that had to end without a result. A run can fail for each one. */
  readonly deaths: string[] = [];
  readonly #living = new Map<string, Generation>();
  /** The lives of Core in which a program did not start. */
  readonly #refusing = new Set<Generation>();

  constructor(private readonly simulation: Simulation) {}

  /** Programs of a Core that still runs. */
  get living(): readonly string[] {
    return [...this.#living].filter(([, { alive }]) => alive).map(([name]) => name);
  }

  countIn(core: Generation): number {
    return [...this.#living.values()].filter((generation) => generation === core).length;
  }

  refusedIn(core: Generation): boolean {
    return this.#refusing.has(core);
  }

  start(generation: Generation): SandboxStart {
    const name = this.simulation.uniqueId("sandbox");
    const chosen = String(this.simulation.choose(`sandbox:${name}`, FAULTS));
    const fault = chosen === "none" ? this.usual : chosen;
    if (fault !== "none") generation.note(`${name}: ${fault}`);
    if (fault === "no start") {
      this.deaths.push(name);
      this.#refusing.add(generation);
      throw new Error(`${name} did not start`);
    }
    this.#living.set(name, generation);
    this.simulation.changed();
    return { name, fault };
  }

  /** It ends without a result. */
  dies(name: string): void {
    this.deaths.push(name);
    this.simulation.changed();
  }

  ended(name: string): void {
    this.#living.delete(name);
    this.simulation.changed();
  }
}

/** One direction between Core and the program. */
export class Pipe implements AsyncIterable<Uint8Array> {
  readonly #chunks: Uint8Array[] = [];
  readonly #underWay: Array<Uint8Array | "end"> = [];
  #ended = false;
  #wake = (): void => {};

  constructor(
    private readonly generation: Generation,
    private readonly fault = "none",
  ) {}

  write(text: string): void {
    const bytes = new TextEncoder().encode(text);
    for (const part of this.fault === "split" ? cutInParts(bytes) : [bytes]) this.#send(part);
  }

  end(): void {
    this.#send("end");
  }

  /** The kernel closes the pipes of a program that is gone. */
  close(): void {
    this.#ended = true;
    this.#wake();
  }

  #send(part: Uint8Array | "end"): void {
    if (this.fault !== "slow") return this.#arrive(part);
    this.#underWay.push(part);
    this.generation.after("slow pipe", SLOW_MS, () => this.#arrive(this.#underWay.shift()!));
  }

  #arrive(part: Uint8Array | "end"): void {
    if (part === "end") return this.close();
    if (!this.#ended) this.#chunks.push(part);
    this.#wake();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
    for (;;) {
      const chunk = this.#chunks.shift();
      if (chunk) yield chunk;
      else if (this.#ended) return;
      else await new Promise<void>((resolve) => (this.#wake = resolve));
    }
  }
}

/** Cuts off the first and the last byte, and cuts inside each character that has more than one. */
export function cutInParts(bytes: Uint8Array): readonly Uint8Array[] {
  const cuts = new Set([1, bytes.length - 1]);
  for (const [index, byte] of bytes.entries()) if (byte >= 0xc0) cuts.add(index + 1);
  const ends = [...cuts].filter((end) => end > 0 && end < bytes.length).sort((a, b) => a - b);
  return [0, ...ends].map((from, index) => bytes.slice(from, ends[index]));
}
