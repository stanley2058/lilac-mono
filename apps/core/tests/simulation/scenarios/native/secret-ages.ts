import type { Domain } from "../../engine/decisions";
import type { Generation } from "../../engine/simulation";
import type { Check } from "../core/state";
import { IDLE_MS, type SecretFiles } from "./secret-files";
import type { NativeState } from "./state";

const MINUTE_MS = 60_000;
/** How long nobody does anything. On a whole day, something still uses the files from time to time. */
const AGES: Domain = ["no time", "an hour", "two hours", "a day", "too long for a command"];
const MOST_AGES = 3;
const USES_A_DAY = 14;
const BETWEEN_USES_MS = IDLE_MS - 10 * MINUTE_MS;

type UseSecrets = (dataDir: string, command: string) => Promise<unknown>;

/** Time passes while the conversations rest and Core has files with secrets. */
export class SecretAges implements Check {
  #ages = 0;
  #known = 0;
  #usesLeft = 0;
  #isBusy = false;

  constructor(
    private readonly state: NativeState,
    private readonly files: SecretFiles,
    private readonly useSecrets: UseSecrets,
  ) {}

  /** A day goes on whenever no conversation works. */
  check(): void {
    const generation = this.state.live?.generation;
    if (this.#usesLeft === 0 || this.#isBusy || !generation?.alive || this.state.isBusy) return;
    if (this.files.present.length > 0) {
      this.#usesLeft -= 1;
      return this.#useAfter(BETWEEN_USES_MS, generation);
    }
    this.#usesLeft = 0;
  }

  /** Nothing is open now. */
  rest(): void {
    const { live, simulation } = this.state;
    if (!live?.generation.alive || this.files.present.length === 0) return;
    // Each new file gives the case another chance.
    if (this.files.all.size === this.#known || this.#ages === MOST_AGES) return;
    this.#known = this.files.all.size;
    this.#ages += 1;
    const age = simulation.choose(`age:${this.#ages}`, AGES);
    if (age === "an hour") simulation.suspend(IDLE_MS / 2);
    if (age === "two hours") simulation.suspend(IDLE_MS + MINUTE_MS);
    if (age === "a day") this.#usesLeft = USES_A_DAY;
    if (age === "too long for a command") this.#useAfter(IDLE_MS + 3 * MINUTE_MS, live.generation);
  }

  /** Another conversation has a command that names every file. Core does this for each command that Bash runs. */
  #useAfter(time: number, generation: Generation): void {
    this.#isBusy = true;
    this.state.simulation.suspend(time);
    generation.onEnd(() => {
      this.#isBusy = false;
    });
    const expired = this.files.present.filter((file) => this.files.isExpired(file, 2 * MINUTE_MS));
    const command = `cat ${this.files.present.map(({ name }) => name).join(" ")}`;
    generation.task("a command names the secrets", async () => {
      await this.useSecrets(this.state.directory, command);
      this.files.requireGone(expired);
      this.files.uses(command);
      this.#isBusy = false;
    });
  }

  /** The day is not over yet. */
  unfinished(): readonly string[] {
    return this.#isBusy || this.#usesLeft > 0 ? [`the day has ${this.#usesLeft} uses left`] : [];
  }
}
