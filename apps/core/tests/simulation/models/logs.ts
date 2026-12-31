import type { Logger } from "@stanley2058/simple-module-logger";
import type { Generation, Simulation } from "../engine/simulation";

export type LogEntry = {
  readonly generation: Generation;
  readonly level: "warn" | "error";
  readonly message: string;
  readonly context: Readonly<Record<string, unknown>>;
  readonly at: number;
};

function causeOf(context: unknown): string {
  if (context instanceof Error) return context.message;
  if (typeof context !== "object" || context === null) return "";
  for (const key of ["error", "message", "reason", "cause"]) {
    const found = Reflect.get(context, key);
    if (found instanceof Error) return found.message;
    if (typeof found === "string") return found;
    if (typeof found === "object" && found !== null) return causeOf(found);
  }
  return "";
}

/** Keeps warnings and errors for the checks of a scenario. */
export function keepLogs(simulation: Simulation, entries: LogEntry[]) {
  return (entry: Omit<LogEntry, "at">): void => {
    entries.push({ ...entry, at: simulation.now });
  };
}

/** Writes what production logs to the trace too. */
export function createLogs(simulation: Simulation, entries: LogEntry[]) {
  const keep = keepLogs(simulation, entries);
  return (generation: Generation): Logger => {
    const info = (message: string): void => generation.note(`logs ${message}`);
    const problem =
      (level: LogEntry["level"]) =>
      (message: string, ...context: readonly unknown[]): void => {
        const cause = context.map(causeOf).filter(Boolean).join(", ").split("\n", 1)[0]!;
        generation.note(`logs ${message}${cause ? `: ${cause.slice(0, 200)}` : ""}`);
        keep({ generation, level, message, context: Object.assign({}, ...context) });
      };
    const logger = { info, debug: info, warn: problem("warn"), error: problem("error") };
    return logger as unknown as Logger;
  };
}
