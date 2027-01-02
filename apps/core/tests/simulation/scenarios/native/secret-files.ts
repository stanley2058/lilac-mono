import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { CommandHost } from "../../models/runner/process";
import type { SecretAgent } from "../../models/tools/secret-agent";
import type { Check } from "../core/state";
import { SECRETS } from "./secret-places";
import type { Attempt, SecretValues } from "./secret-values";
import type { NativeState } from "./state";

const MINUTE_MS = 60_000;
/** `REQUESTED_SECRET_IDLE_MS` and `REQUESTED_SECRET_MAX_AGE_MS` in requested-secrets.ts */
export const IDLE_MS = 2 * 60 * MINUTE_MS;
export const MOST_MS = 24 * 60 * MINUTE_MS;
/** The maintenance looks once a minute. */
const GONE_WITHIN_MS = 3 * MINUTE_MS;
/** A clock can have been set back since Core has looked at it, and a command can take its time to start. */
const SLACK_MS = 2 * MINUTE_MS;

export type SecretFile = {
  readonly name: string;
  readonly content: string;
  readonly attempt: Attempt;
  readonly createdAt: number;
  usedAt: number;
  isThere: boolean;
  /** Since when it should be gone. */
  overdueSince: number | undefined;
};

/** The files that Core keeps the values in: who can read them, and for how long they are there. */
export class SecretFiles implements Check {
  readonly #directory: string;
  /** By name. */
  readonly all = new Map<string, SecretFile>();
  #asked = 0;
  #commands = 0;

  constructor(
    private readonly state: NativeState,
    private readonly values: SecretValues,
    private readonly agent: SecretAgent,
    private readonly host: CommandHost,
  ) {
    this.#directory = path.join(state.directory, SECRETS);
  }

  /** What the host of Core takes for the time. */
  get #wall(): number {
    return this.state.simulation.wallOf("core");
  }

  get present(): readonly SecretFile[] {
    return [...this.all.values()].filter(({ isThere }) => isThere);
  }

  named(file: string): SecretFile | undefined {
    return this.all.get(path.basename(file));
  }

  /** When Core has to delete it, if nothing uses it until then. */
  static endOf({ createdAt, usedAt }: SecretFile): number {
    return Math.min(createdAt + MOST_MS, usedAt + IDLE_MS);
  }

  isExpired(file: SecretFile, slack: number): boolean {
    return this.#wall >= SecretFiles.endOf(file) + slack;
  }

  /** A command has run that first had to delete these. */
  requireGone(expired: readonly SecretFile[]): void {
    const left = expired.find(({ name }) => existsSync(path.join(this.#directory, name)));
    if (!left) return;
    this.#violation(
      "a-command-finds-what-has-not-expired",
      "expired",
      `A command finds a file that has ended ${this.#wall - SecretFiles.endOf(left)} ms before`,
    );
  }

  #violation(invariant: string, operation: string, detail: string): never {
    return this.state.simulation.violation({ invariant, operation, detail });
  }

  check(): void {
    if (this.values.isEmpty) return;
    this.#look();
    this.#followUses();
    for (const file of this.present) {
      this.#requireOwner(file);
      this.#requireEnd(file);
    }
  }

  /** A command names the file, here or in what the agent has asked for. */
  #followUses(): void {
    const { asked } = this.agent.steps;
    for (const { input } of [...asked.values()].slice(this.#asked))
      this.uses(String(Reflect.get(input, "command")));
    this.#asked = asked.size;
    for (const { command } of this.host.commands.slice(this.#commands)) this.uses(command.script);
    this.#commands = this.host.commands.length;
  }

  /** Each command first deletes what has expired, and only then uses a file. */
  uses(command: string): void {
    for (const file of this.present)
      if (command.includes(file.name) && !this.isExpired(file, 0))
        file.usedAt = Math.max(file.usedAt, this.#wall);
  }

  #look(): void {
    const names = existsSync(this.#directory) ? readdirSync(this.#directory) : [];
    for (const name of names) if (!this.all.has(name)) this.#add(name);
    for (const file of this.present) {
      if (names.includes(file.name)) continue;
      file.isThere = false;
      if (file.attempt.reply !== "accepted" || this.isExpired(file, -SLACK_MS)) continue;
      this.#violation(
        "a-saved-value-stays",
        "early",
        `The file of a value is gone ${SecretFiles.endOf(file) - this.#wall} ms before its end`,
      );
    }
  }

  #add(name: string): void {
    const file = path.join(this.#directory, name);
    const modes = [this.#directory, file].map((place) =>
      (statSync(place).mode & 0o777).toString(8),
    );
    if (modes.join() !== "700,600")
      this.#violation(
        "a-secret-file-is-private",
        modes.join(),
        `Its modes are ${modes.join(" and ")}`,
      );
    const content = readFileSync(file, "utf8");
    const attempt = this.values.attemptWith(content);
    if (!attempt)
      return this.#violation(
        "a-secret-file-has-its-value",
        "disk",
        `No user has given "${content}"`,
      );
    const createdAt = Number(name.split("-")[0]);
    // A clock can jump while Core writes the file.
    const times = [attempt.wallAt, this.#wall];
    const isRecent =
      createdAt > Math.min(...times) - SLACK_MS && createdAt < Math.max(...times) + SLACK_MS;
    if (!isRecent)
      this.#violation(
        "a-secret-file-has-its-value",
        "age",
        `A new file is ${this.#wall - createdAt} ms old by its name`,
      );
    this.all.set(name, {
      name,
      content,
      attempt,
      createdAt,
      usedAt: createdAt,
      isThere: true,
      overdueSince: undefined,
    });
  }

  /** Nobody learns of the file of an answer that Core did not take. */
  #requireOwner({ attempt }: SecretFile): void {
    if (attempt.reply !== "refused") return;
    this.#violation(
      "a-refused-answer-leaves-nothing",
      attempt.kind,
      `Core has refused the answer of ${attempt.by}, and keeps a value from it`,
    );
  }

  #requireEnd(file: SecretFile): void {
    const { simulation, live } = this.state;
    if (!this.isExpired(file, 0)) {
      file.overdueSince = undefined;
      return;
    }
    file.overdueSince ??= simulation.now;
    if (!live?.generation.alive || live.generation.pausedUntil > simulation.now) return;
    const since = Math.max(file.overdueSince, simulation.disturbedUntil, live.generation.startedAt);
    if (simulation.now - since <= GONE_WITHIN_MS) return;
    const isIdle = file.usedAt + IDLE_MS < file.createdAt + MOST_MS;
    this.#violation(
      "a-secret-file-ends-in-time",
      isIdle ? "idle" : "old",
      `A value is still there ${simulation.now - file.overdueSince} ms after its end`,
    );
  }

  /** What Core still has to delete. */
  unfinished(): readonly string[] {
    return this.present
      .filter(({ overdueSince }) => overdueSince !== undefined)
      .map(() => "a file with an expired secret is there");
  }
}
