import { homedir } from "node:os";
import { join } from "node:path";

export function expandTilde(input: string, home: string = homedir()) {
  if (input === "~") return home;
  if (input.startsWith("~/")) return join(home, input.slice(2));
  return input;
}
