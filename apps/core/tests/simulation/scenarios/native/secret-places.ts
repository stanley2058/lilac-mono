import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Logger } from "@stanley2058/simple-module-logger";
import type { Scene } from "../client/scene";
import type { Check } from "../core/state";
import type { SecretValues } from "./secret-values";
import type { NativeState } from "./state";

const METHODS = ["debug", "info", "warn", "error"] as const;
/** `requestedSecretsDir` in requested-secrets.ts */
export const SECRETS = "requested-secrets";

/** A value that a user has typed is in its own file, and nowhere else. */
export class SecretPlaces implements Check {
  /** What was found inside an event of Core, which an error there would only look like one of Core. */
  #found: string | undefined;
  #change: object | undefined;
  readonly #read = new Map<string, string>();
  #exchanges = 0;
  #ended = 0;

  constructor(
    private readonly state: NativeState,
    private readonly values: SecretValues,
    private readonly scene: () => Scene,
  ) {}

  #has(text: string | Buffer): boolean {
    return this.values.marks.some((mark) => text.includes(mark));
  }

  note(place: string, text: string): void {
    if (!this.values.isEmpty && this.#has(text)) this.#found ??= place;
  }

  /** The case keeps only the texts of messages, and production tells more beside them. */
  follow(logger: Logger): void {
    for (const method of METHODS) {
      const log = logger[method].bind(logger) as (...args: readonly unknown[]) => void;
      Object.assign(logger, {
        [method]: (...args: readonly unknown[]) => {
          if (!this.values.isEmpty) this.note("log", Bun.inspect(args, { depth: 8 }));
          log(...args);
        },
      });
    }
  }

  #violation(place: string): never {
    return this.state.simulation.violation({
      invariant: "a-secret-is-only-in-its-file",
      operation: place,
      detail: `A value that a user has given for a secret request is in a ${place}`,
    });
  }

  check(): void {
    if (this.values.isEmpty) return;
    if (this.#found) this.#violation(this.#found);
    this.#lookInRedis();
    // The rest stays where it is, so it is enough to look for it from time to time.
    const ended = this.state.requests.size - this.state.open.length;
    const { length } = this.state.model.exchanges;
    if (ended === this.#ended && length === this.#exchanges) return;
    this.#ended = ended;
    this.#exchanges = length;
    this.look();
  }

  #lookInRedis(): void {
    const { keyspace } = this.state.redis;
    if (this.#change === keyspace.lastChange) return;
    this.#change = keyspace.lastChange;
    for (const key of keyspace.keys()) {
      if (this.#has(key)) this.#violation("Redis key");
      const type = keyspace.typeOf(key);
      if (type === "hash" && this.#has([...keyspace.hash(key)!.values()].join("\n")))
        this.#violation("Redis hash");
      if (type !== "stream") continue;
      const { entries } = keyspace.stream(key)!;
      const known = entries.findLastIndex(({ id }) => id === this.#read.get(key));
      for (const { id, fields } of entries.slice(known + 1)) {
        if (this.#has(Object.values(fields).join("\n"))) this.#violation("event");
        this.#read.set(key, id);
      }
    }
  }

  look(): void {
    if (this.values.isEmpty) return;
    const { directory, blobs } = this.state;
    for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
      const file = path.join(entry.parentPath, entry.name);
      if (!entry.isFile() || path.relative(directory, file).startsWith(SECRETS)) continue;
      if (this.#has(readFileSync(file))) this.#violation(`file ${path.extname(entry.name)}`);
    }
    for (const bytes of blobs!.kept.values())
      if (this.#has(Buffer.from(bytes))) this.#violation("blob");
    for (const session of this.scene().live) {
      const shown = [...session.threads().values()].flatMap((thread) =>
        thread.slotIds.map((id) => thread.get(id)),
      );
      if (this.#has(JSON.stringify(shown))) this.#violation("page");
    }
  }
}
