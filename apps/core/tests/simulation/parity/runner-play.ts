import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Result } from "better-result";
import { z } from "zod";
import { seededRandom } from "../engine/decisions";

type Request = { readonly op: string; readonly [field: string]: unknown };
type Failure = { readonly phase: string; readonly code: string; readonly message: string };
type StartedCommand = {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<{ readonly exitCode: number; readonly signal: string | null }>;
  terminate(): void;
  kill(): void;
  release(): void;
};
/** The part of the client of the runner that a case uses. */
export type PlayedRunner = {
  call(
    request: Request,
    schema: z.ZodType,
    options: { readonly effect: "read" | "write" },
  ): Promise<Result<{ readonly value: unknown; readonly bytes: Uint8Array }, Failure>>;
  spawn(spec: object): Promise<Result<StartedCommand, Failure>>;
  close(): Promise<void>;
};
type Random = () => number;
/** What the case knows of a file from its last read of it. */
type Seen = { readonly hash: string; readonly anchors: readonly string[] };

const replyOfRead = z.object({
  result: z.object({ fileHash: z.string(), hashlineContent: z.string().optional() }),
});
const NAMES = ["notes.txt", "notes.txt", "notes.txt", "short.txt", "sub/other.md", "absent.txt"];
const FILES = {
  "notes.txt": `${Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n")}\n-- end --\n`,
  "short.txt": "é one\n\n  two  \nline 1",
  "sub/other.md": "# line 1\nline 2\nline 2\n",
  "denied/secret.txt": "line 1\n",
  "empty.txt": "",
};

function pick<T>(random: Random, from: readonly T[]): T {
  return from[Math.floor(random() * from.length)]!;
}

function readOf(random: Random, file: string): Request {
  return {
    op: "read_file",
    path: file,
    start: {
      type: "line",
      line: pick(random, [1, 1, 1, 3, 12, 14, 40]),
      column: pick(random, [0, 0, 0, 2, 100]),
    },
    maxLines: pick(random, [1, 4, 2_000]),
    maxCharacters: pick(random, [5, 40, 10_000, 10_000]),
    ...pick(random, [{}, {}, { maxBytes: 9 }, { maxBytes: 60 }]),
    format: pick(random, ["raw", "numbered", "hashline"]),
  };
}

function bytesOf(random: Random, file: string): Request {
  const limits = [
    {},
    { maxBytes: 9 },
    { maxBytes: 1_000 },
    { prefixBytes: 4 },
    { prefixBytes: 900 },
  ];
  return { op: "read_file_bytes", path: file, ...pick(random, limits) };
}

function searchOf(random: Random, directory: string): Request {
  const name = pick(random, ["", "", "notes.txt", "absent.txt", "denied"]);
  return {
    op: "grep",
    path: path.join(directory, name),
    reportedPath: name,
    mode: "default",
    // The real one searches files in parallel, so which matches a limit cuts off depends on the host.
    maxResults: name === "notes.txt" ? pick(random, [1, 3, 100]) : 100,
    ...pick(random, [
      { pattern: "line 1" },
      { pattern: "line [12]$", regex: true },
      { pattern: "é", regex: false },
      { pattern: "nowhere" },
    ]),
    ...pick(random, [{}, {}, { fileExtensions: ["md"] }]),
  };
}

function editOf(random: Random, file: string, seen: Seen | undefined, step: number): Request {
  const known = pick(random, [
    { expectedHash: seen?.hash },
    { expectedHash: seen?.hash },
    { lastSeen: seen && { realPath: file, hash: seen.hash } },
    { expectedHash: "0".repeat(64) },
    {},
  ]);
  if (random() < 0.5) {
    const anchors = [...(seen?.anchors ?? []), "2#0000", "99#1234", "no anchor"];
    const op = pick(random, ["append", "prepend", "replace"]);
    const lines = pick(random, [[`anchored ${step}`], [`a ${step}`, "", "b"], `${step}\ntwo`]);
    const end = op === "replace" && random() < 0.5 ? { end: pick(random, anchors) } : {};
    const edits = [{ op, pos: pick(random, anchors), ...end, lines }];
    return { op: "hashline_edit_file", path: file, ...known, edits };
  }
  const edits = Array.from({ length: pick(random, [1, 1, 2]) }, () => ({
    target: pick(random, ["line 1\n", "line 2", "-- end --", "nowhere", "é", ""]),
    newText: pick(random, [`edit ${step}\n-- end --`, "", "line 2", `line 1\nedit ${step}`]),
    ...pick(random, [
      {},
      {},
      { occurrence: "all", expectedMatches: "any" },
      { expectedMatches: 2 },
    ]),
  }));
  return { op: "edit_file", path: file, ...known, edits };
}

function hunkOf(random: Random, step: number): readonly string[] {
  const name = pick(random, NAMES);
  switch (Math.floor(random() * 6)) {
    case 0:
      return [`*** Add File: ${pick(random, ["new/a.txt", "b.txt", name])}`, `+added ${step}`, "+"];
    case 1:
      return [`*** Delete File: ${pick(random, [name, "b.txt", "sub"])}`];
    case 2:
      return [
        `*** Update File: ${name}`,
        `*** Move to: ${pick(random, ["moved.txt", "notes.txt", "denied/b.txt"])}`,
        "@@",
        "-line 1",
        `+moved ${step}`,
      ];
    case 3:
      return [`*** Update File: ${name}`, "@@ line 2", "-line 3", `+after ${step}`];
    case 4:
      return [`*** Update File: ${name}`, "@@", ` line 2 `, `+between ${step}`, "*** End of File"];
    default:
      return [`*** Update File: ${name}`, "@@", `+patch ${step}`, " -- end --"];
  }
}

function patchOf(random: Random, directory: string, step: number): Request {
  const hunks = Array.from({ length: pick(random, [1, 1, 2, 3]) }, () => hunkOf(random, step));
  const lines = ["*** Begin Patch", ...hunks.flat(), "*** End Patch"];
  const broken = random();
  if (broken < 0.05) lines.pop();
  if (broken > 0.95) lines.splice(2, 0, "neither added nor removed");
  const patchText = lines.join("\n");
  return random() < 0.2
    ? { op: "parse_patch", patchText }
    : { op: "apply_patch", patchText, baseDir: directory };
}

async function textOf(stream: ReadableStream<Uint8Array>): Promise<string> {
  const text = await new Response(stream).text();
  return text.length > 200 ? `${text.length} characters, ${Bun.hash(text)}` : text;
}

/** Runs a script and stops it once it has said that it runs, if the case wants that. */
async function command(runner: PlayedRunner, random: Random, cwd: string, step: number) {
  const [script, stop] = pick(random, [
    [`echo 'out ${step}'; echo 'err ${step}' >&2; exit ${step % 4}`],
    [`echo '${step}' >> log.txt; sleep 0.02; echo 'done'`],
    ["yes 'much more output' | head -n 40000; echo 'the end' >&2"],
    ["(sleep 0.05 &); echo 'the shell is gone'"],
    ["echo 'runs'; sleep 30; echo 'never'", "terminate"],
    ["trap '' TERM; echo 'runs'; sleep 30", "kill"],
  ] as const);
  const spec = {
    args: ["bash", "-c", `exec 0>/dev/null; ${script}`],
    cwd: random() < 0.95 ? cwd : path.join(cwd, "absent"),
    env: { PATH: "/usr/bin:/bin" },
    inheritEnv: false,
    killTree: false,
  };
  const started = await runner.spawn(spec);
  if (started.isErr()) return { script, failure: failureOf(started.error) };
  const child = started.value;
  const [output, watched] = child.stdout.tee();
  const reader = watched.getReader();
  await reader.read();
  if (stop) child[stop]();
  void reader.cancel();
  const [stdout, stderr, exit] = await Promise.all([
    textOf(output),
    textOf(child.stderr),
    child.exited,
  ]);
  child.release();
  return { script, stdout, stderr, exit };
}

function failureOf({ phase, code, message }: Failure): Failure {
  return { phase, code, message };
}

function filesIn(directory: string): readonly string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .toSorted()
    .map(
      (file) => `${path.relative(directory, file)} = ${JSON.stringify(readFileSync(file, "utf8"))}`,
    );
}

/** Does the operations of a seed. What they are depends on the seed and on the replies alone. */
export async function playRunner(
  seed: number,
  steps: number,
  directory: string,
  runner: PlayedRunner,
): Promise<readonly string[]> {
  for (const [name, text] of Object.entries(FILES)) {
    mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
    writeFileSync(path.join(directory, name), text);
  }
  const random = seededRandom(seed);
  const seen = new Map<string, Seen>();
  const trace: string[] = [];
  const denyPaths = [path.join(directory, "denied")];

  const call = async (request: Request, effect: "read" | "write"): Promise<unknown> => {
    const reply = await runner.call({ denyPaths, ...request }, z.unknown(), { effect });
    const answer = reply.isErr() ? { failure: failureOf(reply.error) } : reply.value.value;
    const bytes = reply.isErr() ? "" : Buffer.from(reply.value.bytes).toString("hex");
    trace.push(`${JSON.stringify(request)}\n    -> ${JSON.stringify(answer)} ${bytes}`);
    return answer;
  };
  const look = async (file: string, request: Request): Promise<void> => {
    const { data } = replyOfRead.safeParse(await call(request, "read"));
    if (!data) return;
    const anchors = data.result.hashlineContent?.match(/^\d+#[0-9a-f]{4}/gmu) ?? [];
    seen.set(file, { hash: data.result.fileHash, anchors });
  };

  for (let step = 1; step <= steps; step += 1) {
    const file = path.join(directory, pick(random, [...NAMES, "denied/secret.txt", "sub"]));
    const drawn = random();
    if (drawn < 0.25) await look(file, readOf(random, file));
    else if (drawn < 0.3) await call(bytesOf(random, file), "read");
    else if (drawn < 0.38) await call(searchOf(random, directory), "read");
    else if (drawn < 0.6) {
      const whole = { maxLines: 2_000, maxCharacters: 10_000, format: "hashline" };
      if (random() < 0.8)
        await look(file, {
          op: "read_file",
          path: file,
          start: { type: "line", line: 1 },
          ...whole,
        });
      await call(editOf(random, file, seen.get(file), step), "write");
    } else if (drawn < 0.85) await call(patchOf(random, directory, step), "write");
    else trace.push(JSON.stringify(await command(runner, random, directory, step)));
  }
  return [...trace, ...filesIn(directory)];
}
