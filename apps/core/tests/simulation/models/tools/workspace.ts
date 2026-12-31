import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const NOTES = "notes.txt";
export const LOG = "log.txt";
export const END = "-- end --";
/** What a file of the agent has before any tool changes it. */
const NOTES_TEXT = [...Array.from({ length: 12 }, (_, index) => `line ${index + 1}`), END, ""].join(
  "\n",
);

/** The directory in which the agent works. Core keeps its own data beside it. */
export function createWorkspace(directory: string): string {
  const workspace = path.join(directory, "workspace");
  mkdirSync(path.join(workspace, "made"), { recursive: true });
  writeFileSync(path.join(workspace, NOTES), NOTES_TEXT);
  writeFileSync(path.join(workspace, LOG), "");
  return workspace;
}

export function linesOf(workspace: string, file: string): readonly string[] {
  return readFileSync(path.join(workspace, file), "utf8").split("\n");
}

/** The file that a call makes. */
export function madeFile(id: string): string {
  return `made/${id.replace(/\W+/gu, "-")}.txt`;
}

export function madeIn(workspace: string, id: string): string | undefined {
  const file = path.join(workspace, madeFile(id));
  return existsSync(file) ? readFileSync(file, "utf8") : undefined;
}

/** The calls whose changes the notes have, in the order of the changes. */
export function notedIn(workspace: string): readonly string[] {
  const lines = linesOf(workspace, NOTES);
  return lines.slice(12, lines.lastIndexOf(END));
}
