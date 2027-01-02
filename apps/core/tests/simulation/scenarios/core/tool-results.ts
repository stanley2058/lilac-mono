import { valueOf } from "../../models/tools/answers";
import type { PromptedCall } from "../../models/tools/prompt";
import { ARTIFACT } from "../../models/tools/plan";
import { callsNamedIn, type AskedCall } from "../../models/tools/steps";

type Written = "notes" | "log" | "made";

/** What a result says about its call. */
export type Verdict = {
  /** What the result cannot say of this call. */
  readonly fault?: string;
  /** The files that the call writes its ID to. */
  readonly writes?: readonly Written[];
  readonly effect: "done" | "none" | "unknown";
};

type Command = {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly executionError?: { readonly type: string; readonly code: string };
};

/** The product itself says that it cannot tell. */
const UNSURE = /may have|may or may not|may still|did not confirm/iu;
/** What each command prints when nothing stops it, after its ID, and how it exits. */
const OUTPUTS: Readonly<Record<string, readonly [stdout: string, exitCode: number]>> = {
  "runs-short": ["", 0],
  "runs-slow": ["and more\n", 0],
  "runs-in-vain": ["", 3],
  "runs-and-writes": ["", 0],
};

export function commandOf(output: string): Command | undefined {
  try {
    const { value } = JSON.parse(output) as { value: Command };
    return typeof value.exitCode === "number" ? value : undefined;
  } catch {
    return undefined;
  }
}

function judgeCommand({ id, output = "" }: PromptedCall, { kind, input }: AskedCall): Verdict {
  const other = callsNamedIn(output).find((name) => name !== id);
  const fault = other && `Its output has ${other}`;
  const writes = String(Reflect.get(input, "command")).includes(">>")
    ? (["log"] as const)
    : undefined;
  const result = commandOf(output);
  if (!result || result.executionError) return { fault, writes, effect: "unknown" };
  const expected = OUTPUTS[kind];
  if (!expected) return { fault, writes, effect: result.exitCode === 0 ? "done" : "unknown" };
  const [stdout, exitCode] = expected;
  const isWhole = result.exitCode === exitCode && result.stdout === `${id}\n${stdout}`;
  return {
    fault: fault || (isWhole ? undefined : `It gave ${output.slice(0, 300)}`),
    writes,
    effect: "done",
  };
}

/** By its URI, whether an artifact has the output of a command that ran to its end. */
export type Artifacts = ReadonlyMap<string, boolean>;

/** The artifacts that a prompt names, without those of an earlier Core. They end with it. */
export function artifactsIn(
  calls: readonly PromptedCall[],
  isOwn: (id: string) => boolean,
): Artifacts {
  const artifacts = new Map<string, boolean>();
  for (const { id, toolName, output = "" } of calls) {
    if (toolName !== "bash" || !isOwn(id)) continue;
    const uri = ARTIFACT.exec(output)?.[0];
    const result = commandOf(output);
    if (uri) artifacts.set(uri, result?.exitCode === 0 && !result.executionError);
  }
  return artifacts;
}

function judgeRead(
  { output = "", isError }: PromptedCall,
  { input, kind }: AskedCall,
  artifacts: Artifacts,
): Verdict {
  const file = String(Reflect.get(input, "path"));
  const isMissing = isError || !output.includes('"success":true');
  const isCut = artifacts.get(file) && !output.includes("much more output");
  if (artifacts.has(file) && (isMissing || isCut))
    return {
      fault: `The rest of the output is not there: ${output.slice(0, 300)}`,
      effect: "done",
    };
  if (kind === "reads" && !isError && output.includes('"success":true') && !output.includes(file))
    return { fault: `It has another file: ${output.slice(0, 300)}`, effect: "done" };
  return { effect: "done" };
}

function judgeChange(
  { toolName, output = "", isError }: PromptedCall,
  { kind }: AskedCall,
): Verdict {
  const makesFile = toolName === "patch" && ["changes-two-files", "changes-in-vain"].includes(kind);
  const writes = makesFile ? (["notes", "made"] as const) : (["notes"] as const);
  const hasFailed = isError || /"success":false|"status":"failed"/u.test(output);
  if (!hasFailed) return { writes, effect: "done" };
  return { writes, effect: UNSURE.test(output) ? "unknown" : "none" };
}

/** The lines of the notes that nobody changes and that the pattern of a search is in. */
const FOUND = ["line 1", "line 10", "line 11", "line 12"];

function judgeSearch(call: PromptedCall, { input }: AskedCall): Verdict {
  const value = valueOf<{ results: readonly { text: string }[]; error: unknown }>(call);
  if (Reflect.get(input, "pattern") !== FOUND[0] || !value || value.error)
    return { effect: "done" };
  const texts = value.results?.map(({ text }) => text.trimEnd());
  const isWhole = FOUND.every((line) => texts?.includes(line));
  const fault = isWhole ? undefined : `It gave ${call.output?.slice(0, 300)}`;
  return { fault, effect: "done" };
}

export function judge(call: PromptedCall, asked: AskedCall, artifacts: Artifacts): Verdict {
  switch (call.toolName) {
    case "bash":
      return judgeCommand(call, asked);
    case "grep":
      return judgeSearch(call, asked);
    case "read":
      return judgeRead(call, asked, artifacts);
    case "edit":
    case "patch":
      return judgeChange(call, asked);
    default:
      return { effect: "done" };
  }
}
