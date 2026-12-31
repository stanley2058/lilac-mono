import fs from "node:fs";
import path from "node:path";
import { isDenied, readText, refusable, RunnerError, writeText } from "./paths";
import { parsePatch, PatchRejected, type Chunk, type Hunk } from "./patch-text";
import type { Unsupported } from "./read";

export type PatchRequest = {
  readonly patchText: string;
  readonly baseDir: string;
  readonly denyPaths: readonly string[];
};

/** One change to one file. Another program can see the files between two of them. */
type Step = { readonly operation: string; readonly change: string; readonly run: () => void };

class PatchFailure extends Error {
  constructor(
    readonly kind: string,
    message: string,
    readonly operation?: string,
  ) {
    super(message);
  }
}

export function describePatch(patchText: string): object {
  try {
    const hunks = parsePatch(patchText).map((hunk) => ({
      type: hunk.type,
      path: hunk.path,
      ...(hunk.type === "update" && hunk.movePath ? { movePath: hunk.movePath } : {}),
    }));
    return { status: "parsed", hunks };
  } catch (error) {
    if (error instanceof PatchRejected) return { status: "rejected", message: error.message };
    throw error;
  }
}

function seekLines(
  lines: readonly string[],
  wanted: readonly string[],
  from: number,
  atEnd: boolean,
) {
  if (wanted.length === 0) return undefined;
  const last = lines.length - wanted.length;
  const matchers = [
    (line: string) => line,
    (line: string) => line.trimEnd(),
    (line: string) => line.trim(),
  ];
  for (const normal of matchers) {
    const isAt = (position: number): boolean =>
      wanted.every((line, index) => normal(line) === normal(lines[position + index]!));
    if (atEnd && last >= from && isAt(last)) return last;
    for (let position = from; position <= last; position += 1) if (isAt(position)) return position;
  }
  return undefined;
}

type Replacement = {
  readonly start: number;
  readonly count: number;
  readonly lines: readonly string[];
};

function withoutLastBlank(lines: readonly string[]): string[] {
  return lines.at(-1) === "" ? lines.slice(0, -1) : [...lines];
}

/** Lines that the chunk keeps stay out of the replacement, so that they keep their exact text. */
function changedPart(
  found: number,
  oldLines: readonly string[],
  newLines: readonly string[],
): Replacement {
  const shortest = Math.min(oldLines.length, newLines.length);
  let prefix = 0;
  while (prefix < shortest && oldLines[prefix] === newLines[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < shortest - prefix && oldLines.at(-1 - suffix) === newLines.at(-1 - suffix))
    suffix += 1;
  return {
    start: found + prefix,
    count: oldLines.length - prefix - suffix,
    lines: newLines.slice(prefix, newLines.length - suffix),
  };
}

function updated(original: string, file: string, chunks: readonly Chunk[]): string {
  const lines = original.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const replacements: Replacement[] = [];
  let position = 0;
  for (const { oldLines, newLines, context, atEnd } of chunks) {
    if (context !== undefined) {
      const found = seekLines(lines, [context], position, false);
      if (found === undefined)
        throw new PatchFailure(
          "content_mismatch",
          `Failed to find context '${context}' in ${file}`,
        );
      position = found + 1;
    }
    if (oldLines.length === 0) {
      const start = lines.length - (lines.at(-1) === "" ? 1 : 0);
      replacements.push({ start, count: 0, lines: newLines });
      continue;
    }
    let part = { oldLines, newLines };
    let found = seekLines(lines, oldLines, position, atEnd);
    if (found === undefined && oldLines.at(-1) === "") {
      part = { oldLines: oldLines.slice(0, -1), newLines: withoutLastBlank(newLines) };
      found = seekLines(lines, part.oldLines, position, atEnd);
    }
    if (found === undefined)
      throw new PatchFailure(
        "content_mismatch",
        `Failed to find expected lines in ${file}:\n${oldLines.join("\n")}`,
      );
    position = found + part.oldLines.length;
    replacements.push(changedPart(found, part.oldLines, part.newLines));
  }
  replacements.sort((left, right) => left.start - right.start);
  for (const { start, count, lines: inserted } of replacements.reverse())
    lines.splice(start, count, ...inserted);
  if (lines.at(-1) !== "") lines.push("");
  return lines.join("\n");
}

/** Checks every hunk against the files, and against what the hunks before it leave, before it changes one. */
class Plan {
  readonly steps: Step[] = [];
  readonly summary: string[] = [];
  /** What the hunks so far leave in each file, or undefined where they leave none. */
  readonly #contents = new Map<string, string | undefined>();

  constructor(
    private readonly request: PatchRequest,
    private readonly unsupported: Unsupported,
  ) {}

  add(hunk: Hunk): void {
    const file = this.#resolve(hunk.path);
    switch (hunk.type) {
      case "add":
        return this.#addFile(file, hunk.contents);
      case "delete":
        return this.#delete(file, hunk.path);
      case "update":
        return this.#update(file, hunk.movePath, hunk.chunks);
    }
  }

  #addFile(file: string, contents: string): void {
    const text = contents === "" || contents.endsWith("\n") ? contents : `${contents}\n`;
    this.#write(file, text, `A ${this.#shown(file)}`);
  }

  #delete(file: string, name: string): void {
    if (!this.#contents.has(file) && fs.statSync(file, { throwIfNoEntry: false })?.isDirectory())
      throw new PatchFailure("directory_delete_denied", `Refusing to delete directory: ${name}`);
    const change = `D ${this.#shown(file)}`;
    this.#remove(file, `removing ${file}`, change);
    this.summary.push(change);
  }

  #update(file: string, movePath: string | undefined, chunks: readonly Chunk[]): void {
    const target = movePath ? this.#resolve(movePath) : file;
    const text = updated(this.#text(file), file, chunks);
    this.#write(target, text, `M ${this.#shown(target)}`);
    if (target !== file)
      this.#remove(file, `removing moved source ${file}`, `D ${this.#shown(file)}`);
  }

  #write(file: string, text: string, change: string): void {
    this.#contents.set(file, text);
    this.steps.push({
      operation: `writing ${file}`,
      change,
      run: () => writeText(file, text, true),
    });
    this.summary.push(change);
  }

  #remove(file: string, operation: string, change: string): void {
    this.#contents.set(file, undefined);
    this.steps.push({ operation, change, run: () => fs.rmSync(file, { force: true }) });
  }

  #text(file: string): string {
    const planned = this.#contents.get(file);
    if (planned !== undefined) return planned;
    if (this.#contents.has(file))
      throw new PatchFailure(
        "content_mismatch",
        `Failed to update ${file}: an earlier hunk of this patch deletes or moves it`,
      );
    const text = asOperation(`reading ${file}`, () => readText(file));
    return text.includes("\r") ? this.unsupported("a patch of a file with CRLF") : text;
  }

  #resolve(name: string): string {
    const file = path.resolve(this.request.baseDir, name);
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink())
      this.unsupported("a patch of a symlink");
    if (isDenied(this.request.denyPaths, file))
      throw new PatchFailure("access_denied", `Access denied: '${file}' is blocked for patch`);
    return file;
  }

  #shown(file: string): string {
    const relative = path.relative(this.request.baseDir, file);
    return relative.startsWith("..") ? file : relative;
  }
}

function asOperation<T>(operation: string, work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof RunnerError) throw new PatchFailure("operation", error.message, operation);
    throw error;
  }
}

/**
 * Applies a patch in the steps of src/files/patch.rs. Each resume of the generator is one step, so that the
 * runner can end, be cancelled or be slow between two of them. It returns the result of the tool.
 */
export function* applyPatch(
  request: PatchRequest,
  isCancelled: () => boolean,
  unsupported: Unsupported,
): Generator<string, object> {
  const changes: string[] = [];
  const earlier = (stopped: string): string =>
    changes.length === 0
      ? ""
      : `\nThe patch stopped ${stopped}. It has already changed these files:\n${changes.join("\n")}`;
  try {
    const plan = new Plan(request, unsupported);
    for (const hunk of parsePatch(request.patchText)) plan.add(hunk);
    for (const { operation, change, run } of plan.steps) {
      yield change;
      if (isCancelled())
        throw new PatchFailure("cancelled", `patch was cancelled${earlier(`before ${operation}`)}`);
      try {
        refusable("write", undefined, run);
      } catch (error) {
        if (!(error instanceof RunnerError)) throw error;
        throw new PatchFailure(
          "operation",
          `${error.message}${earlier(`while ${operation}`)}`,
          operation,
        );
      }
      changes.push(change);
    }
    const summary = plan.summary.join("\n");
    return { status: "applied", output: `Success. Updated the following files:\n${summary}` };
  } catch (error) {
    if (error instanceof PatchRejected)
      return { status: "failed", kind: "rejected", message: error.message };
    if (!(error instanceof PatchFailure)) throw error;
    const { kind, message, operation } = error;
    return { status: "failed", kind, ...(operation ? { operation } : {}), message };
  }
}
