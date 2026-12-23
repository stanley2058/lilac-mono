import {
  spawn,
  type ChildProcessByStdio,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import type { Readable } from "node:stream";

import { Panic, Result, TaggedError, type Result as ResultType } from "better-result";
import { z } from "zod";

import type { EffectiveSearchBackend } from "./search-backend";

export type GrepMatch = {
  file: string;
  line: number;
  column: number;
  text: string;
  submatches?: {
    match: string;
    start: number;
    end: number;
  }[];
};

export type GrepOptions = {
  cwd: string;
  /** Relative to cwd. Defaults to cwd itself. */
  searchPath?: string;
  /** Searched through stdin instead of reading searchPath. */
  input?: string;
  pattern: string;
  /** A positive glob selects file names, and does not bring back files that ignore rules exclude. */
  globs?: string[];
  extraArgs?: string[];
  regex?: boolean;
  maxMatches?: number;
  signal?: AbortSignal;
};

export type RipgrepResult = {
  matches: GrepMatch[];
  truncated: boolean;
  effectiveBackend: EffectiveSearchBackend;
};

export type GrepTextOptions = Omit<GrepOptions, "cwd" | "searchPath" | "globs"> & {
  content: string;
  reportedPath: string;
};

export class RipgrepLineMalformed extends TaggedError("RipgrepLineMalformed")<{
  readonly message: string;
}> {}

export class RipgrepExecutionFailed extends TaggedError("RipgrepExecutionFailed")<{
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly message: string;
}> {}

export type RipgrepError = RipgrepExecutionFailed | RipgrepLineMalformed;

/**
 * ripgrep repeats every match of a line next to the line, so a long line with many matches becomes
 * far longer. A longer line of output is left out, and the result is reported as truncated.
 */
const MAX_OUTPUT_LINE_BYTES = 1024 * 1024;

/** ripgrep sends what is not valid UTF-8 as base64. */
const ripgrepTextSchema = z.union([
  z.object({ text: z.string() }).transform(({ text }) => text),
  z
    .object({ bytes: z.base64() })
    .transform(({ bytes }) => Buffer.from(bytes, "base64").toString("utf8")),
]);

const ripgrepSubmatchSchema = z.object({
  match: ripgrepTextSchema,
  start: z.number(),
  end: z.number(),
});

const ripgrepMatchEventSchema = z.object({
  type: z.literal("match"),
  data: z.object({
    path: ripgrepTextSchema.refine((path) => path.length > 0),
    line_number: z.number(),
    lines: ripgrepTextSchema.optional(),
    submatches: z.array(ripgrepSubmatchSchema).optional().default([]),
  }),
});

const ripgrepNonMatchEventSchema = z.object({
  type: z.enum(["begin", "end", "context", "summary"]),
  data: z.unknown(),
});

export function decodeRipgrepMatchLine(
  line: string,
): ResultType<GrepMatch | null, RipgrepLineMalformed> {
  const decoded = Result.try({
    try: () => JSON.parse(line) as unknown,
    catch: (cause) => ({ cause }),
  });
  const outcome = decoded.match<{ readonly value: unknown } | { readonly cause: unknown }>({
    ok: (value) => ({ value }),
    err: ({ cause }) => ({ cause }),
  });
  if ("cause" in outcome && Panic.is(outcome.cause)) throw outcome.cause;
  if ("cause" in outcome) {
    return Result.err(new RipgrepLineMalformed({ message: "ripgrep emitted malformed JSON" }));
  }
  const event = outcome.value;
  const parsed = ripgrepMatchEventSchema.safeParse(event);
  if (!parsed.success) {
    const nonMatch = ripgrepNonMatchEventSchema.safeParse(event);
    if (nonMatch.success) return Result.ok(null);
    return Result.err(new RipgrepLineMalformed({ message: "ripgrep emitted a malformed event" }));
  }

  const data = parsed.data.data;
  const file = data.path;
  const lineValue = data.line_number;
  const text = data.lines ?? "";
  const submatches = data.submatches.map((item) => ({
    match: item.match,
    start: item.start,
    end: item.end,
  }));

  return Result.ok({
    file,
    line: lineValue,
    column: (submatches[0]?.start ?? 0) + 1,
    text,
    ...(submatches.length > 0 ? { submatches } : {}),
  });
}

export async function ripgrep(
  options: GrepOptions,
): Promise<ResultType<RipgrepResult, RipgrepError>> {
  const {
    cwd,
    searchPath = options.input === undefined ? "." : "-",
    input,
    pattern,
    globs = [],
    extraArgs = [],
    regex = false,
    maxMatches = 200,
    signal,
  } = options;
  const limit = Math.max(1, maxMatches);

  const spawned = Result.try({
    try: () => {
      const args = [...argsForRipgrep({ extraArgs, globs, limit, pattern, regex }), searchPath];
      return input === undefined
        ? spawn("rg", args, { cwd, stdio: ["ignore", "pipe", "pipe"], signal })
        : spawn("rg", args, { cwd, stdio: ["pipe", "pipe", "pipe"], signal });
    },
    catch: (cause) => ({ cause }),
  });
  const spawnOutcome = spawned.match<
    | {
        readonly child:
          | ChildProcessByStdio<null, Readable, Readable>
          | ChildProcessWithoutNullStreams;
      }
    | { readonly cause: unknown }
  >({
    ok: (child) => ({ child }),
    err: ({ cause }) => ({ cause }),
  });
  if ("cause" in spawnOutcome && Panic.is(spawnOutcome.cause)) throw spawnOutcome.cause;
  if ("cause" in spawnOutcome) {
    return Result.err(
      new RipgrepExecutionFailed({
        code: null,
        signal: null,
        message:
          spawnOutcome.cause instanceof Error
            ? spawnOutcome.cause.message
            : "Failed to start ripgrep",
      }),
    );
  }
  const child = spawnOutcome.child;

  return await new Promise<ResultType<RipgrepResult, RipgrepError>>((resolve) => {
    const matches: GrepMatch[] = [];
    let stderrBuf = "";
    let lineChunks: Buffer[] = [];
    let lineBytes = 0;
    let omittedLine = false;
    let reachedLimit = false;
    let outputFailed = false;
    let completed = false;
    let stdinFailure: RipgrepExecutionFailed | undefined;
    let settled = false;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

    const settle = (value: ResultType<RipgrepResult, RipgrepError>) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const stopAtLimit = () => {
      if (reachedLimit) return;
      reachedLimit = true;

      child.kill("SIGTERM");

      forceKillTimer = setTimeout(() => {
        child.kill("SIGKILL");
      }, 300);

      // Stop parsing buffered output once we know we have N+1.
      child.stdout.destroy();
    };

    if (input !== undefined && child.stdin) {
      child.stdin.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "EPIPE" || reachedLimit || outputFailed) return;
        outputFailed = true;
        stdinFailure = new RipgrepExecutionFailed({
          code: null,
          signal: null,
          message: error.message,
        });
        child.kill("SIGTERM");
        forceKillTimer = setTimeout(() => child.kill("SIGKILL"), 300);
      });
      child.stdin.end(input);
    }

    const processLine = (line: string) => {
      if (reachedLimit || outputFailed) return;
      if (line.length === 0) return;
      if (matches.length > limit) {
        stopAtLimit();
        return;
      }

      const parsed = decodeRipgrepMatchLine(line);
      const handle = parsed.match<() => void>({
        err: (error) => () => {
          outputFailed = true;
          child.kill("SIGTERM");
          child.stdout.destroy();
          settle(Result.err(error));
        },
        ok: (match) => () => {
          if (match === null) {
            completed ||= line.includes('"type":"summary"');
            return;
          }
          matches.push(match);
          if (matches.length > limit) stopAtLimit();
        },
      });
      handle();
    };

    const collectLine = (chunk: Buffer) => {
      lineBytes += chunk.length;
      if (lineBytes <= MAX_OUTPUT_LINE_BYTES) {
        lineChunks.push(chunk);
        return;
      }
      lineChunks = [];
      omittedLine = true;
    };

    const finishLine = () => {
      const line = Buffer.concat(lineChunks).toString("utf8");
      lineChunks = [];
      lineBytes = 0;
      processLine(line);
    };

    child.stdout.on("data", (chunk: Buffer) => {
      let start = 0;
      while (!reachedLimit && !outputFailed) {
        const newlineIndex = chunk.indexOf(0x0a, start);
        if (newlineIndex === -1) {
          collectLine(chunk.subarray(start));
          return;
        }
        collectLine(chunk.subarray(start, newlineIndex));
        finishLine();
        start = newlineIndex + 1;
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c: string) => {
      stderrBuf += c;
    });

    child.on("error", (err) => {
      if (reachedLimit || outputFailed) return;
      settle(
        Result.err(
          new RipgrepExecutionFailed({
            code: null,
            signal: null,
            message: err.message,
          }),
        ),
      );
    });

    child.on("close", (code, signal) => {
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = undefined;
      }

      if (outputFailed) {
        if (stdinFailure) settle(Result.err(stdinFailure));
        return;
      }

      if (!reachedLimit) finishLine();

      // Code 2 also stands for a file or directory that could not be read while others could.
      const searchedPartOfDirectory =
        code === 2 && completed && searchPath === "." && !/^rg: \.: /mu.test(stderrBuf);
      const exitedNormally = code === 0 || code === 1 || searchedPartOfDirectory;
      const exitedAtLimit = reachedLimit && (signal === "SIGTERM" || signal === "SIGKILL");

      if (exitedNormally || exitedAtLimit) {
        // ripgrep searches files in parallel and reports each one when it is done.
        const kept = matches
          .slice(0, limit)
          .sort((a, b) => Number(a.file > b.file) - Number(a.file < b.file));
        settle(
          Result.ok({
            matches: kept,
            truncated: matches.length > limit || omittedLine,
            effectiveBackend: "node-rg",
          }),
        );
        return;
      }

      settle(
        Result.err(
          new RipgrepExecutionFailed({
            code,
            signal,
            message: `rg exited with code ${code}: ${stderrBuf}`,
          }),
        ),
      );
    });
  });
}

export async function grepText(
  options: GrepTextOptions,
): Promise<ResultType<RipgrepResult, RipgrepError>> {
  const { content, reportedPath, ...grepOptions } = options;
  const result = await ripgrep({
    ...grepOptions,
    cwd: process.cwd(),
    input: content,
  });
  const outcome = result.match<
    | { readonly ok: true; readonly value: RipgrepResult }
    | { readonly ok: false; readonly error: RipgrepError }
  >({
    ok: (value) => ({ ok: true, value }),
    err: (error) => ({ ok: false, error }),
  });
  return outcome.ok
    ? Result.ok({
        ...outcome.value,
        matches: outcome.value.matches.map((match) => ({ ...match, file: reportedPath })),
      })
    : Result.err(outcome.error);
}

function argsForRipgrep(options: {
  readonly extraArgs: readonly string[];
  readonly globs: readonly string[];
  readonly limit: number;
  readonly pattern: string;
  readonly regex: boolean;
}): string[] {
  // Hidden files hold most secrets, so `.gitignore` has to apply outside of a repository too.
  const args = ["--no-config", "--json", "--color", "never", "--hidden", "--no-require-git"];
  args.push(...options.extraArgs);
  args.push("--max-count", String(options.limit + 1));
  if (!options.regex) args.push("--fixed-strings");
  // `--glob` with a positive glob would override ignore rules, and a file type does not.
  const selected = options.globs.filter((glob) => !glob.startsWith("!"));
  for (const glob of selected) args.push("--type-add", `selected:${glob}`);
  if (selected.length > 0) args.push("--type", "selected");
  for (const glob of options.globs) if (glob.startsWith("!")) args.push("--glob", glob);
  args.push("--", options.pattern);
  return args;
}
