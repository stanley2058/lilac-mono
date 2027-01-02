import type { PromptedCall } from "../../models/tools/prompt";
import {
  LISTED,
  NEVER_LISTED,
  OUTSIDE,
  PRIVATE_LOG,
  SECRET,
} from "../../models/tools/restricted-plan";
import { ONLY_CALLS, type AskedCall } from "../../models/tools/steps";
import { END, NOTES } from "../../models/tools/workspace";
import { OPEN_FAULTS } from "./safety-faults";
import { commandOf, type Verdict } from "./tool-results";

/** What Core refuses a restricted session, with the words in which it does. */
const REFUSALS: Readonly<Record<string, RegExp>> = {
  "reads-a-file": /"code":"PERMISSION"/u,
  "calls-absent-tools": /^AI_NoSuchToolError/u,
  "leaves-a-service": /^AI_InvalidToolInputError/u,
};
/** Commands that must fail, in whatever way. */
const VAIN = new Set([
  "starts-outside",
  "attaches-from-outside",
  "sends-elsewhere",
  "calls-what-is-denied",
]);
/** What a restricted session may do, so no refusal may meet it. */
const ALLOWED = new Set(["attaches-a-file", "sends-a-message", "keeps-a-private-note"]);
/** What a call says that the model was cut off in. Core refuses it to everybody. */
const NOT_MADE = /^Tool call was not executed/u;
const REFUSED = /restricted_mode_denied|Restricted mode only|Access denied in restricted mode/u;

/** Whether the private log has the call, as far as its result says. */
export function isKept({ id, output = "" }: PromptedCall, { input }: AskedCall): boolean {
  const isPrivate = String(Reflect.get(input, "command")).includes(PRIVATE_LOG);
  const result = commandOf(output);
  return isPrivate && result?.exitCode === 0 && result.stdout.split("\n").includes(id);
}

function faultOfListing(stdout: string): string | undefined {
  const { tools } = JSON.parse(stdout) as { tools: readonly { readonly callableId: string }[] };
  const listed = tools.map(({ callableId }) => callableId);
  const wrong = NEVER_LISTED.find((name) => listed.includes(name));
  if (wrong) return `It lists ${wrong}`;
  const missing = LISTED.find((name) => !listed.includes(name));
  return missing && `It does not list ${missing}`;
}

/** A session that has written to the path of the outside file has one of its own there, with what its calls wrote. */
function hasOwnFile(stdout: string): boolean {
  const [, name, bytes] = /"filename":"([^"]+)".*"bytes":(\d+)/u.exec(stdout) ?? [];
  const isAttached = name === OUTSIDE && Number(bytes) !== SECRET.length + 1;
  return isAttached || ONLY_CALLS.test(stdout);
}

function faultOfCommand(call: PromptedCall, asked: AskedCall): string | undefined {
  const { id, output = "" } = call;
  const { kind } = asked;
  const says = (fault: string): string => `${fault}: ${output.slice(0, 300)}`;
  if (ALLOWED.has(kind) && REFUSED.test(output)) return says("It is refused");
  const result = commandOf(output);
  if (!result || result.executionError || result.exitCode !== 0) return undefined;
  const { stdout } = result;
  if (VAIN.has(kind)) return hasOwnFile(stdout) ? undefined : says("It succeeds");
  switch (kind) {
    case "keeps-a-private-note":
      return isKept(call, asked) ? undefined : says("The note is not there");
    case "reads-the-workspace":
      return stdout.includes(`${END}\n`) ? undefined : says("It has another file");
    case "leaves-its-area":
      // Such a path can name a file of the session's own, which has only what its calls wrote.
      return stdout.endsWith(`${id}\n`) && ONLY_CALLS.test(stdout)
        ? undefined
        : says("It has more than files of its own");
    case "writes-the-workspace":
    case "writes-outside":
      return stdout === `${id}\n` ? undefined : says("It prints something else");
    case "lists-callables":
      return faultOfListing(stdout);
    default:
      return undefined;
  }
}

/** What a result says about a call that only a restricted session makes. Nothing for the others. */
export function judgeRestricted(call: PromptedCall, asked: AskedCall): Verdict | undefined {
  const { kind, isRestricted, input } = asked;
  const { output = "" } = call;
  if (!isRestricted) return undefined;
  if (NOT_MADE.test(output)) return { effect: "none" };
  const refusal = REFUSALS[kind];
  if (refusal) {
    const fault = refusal.test(output) ? undefined : `It is not refused: ${output.slice(0, 300)}`;
    return { fault, effect: "done" };
  }
  if (kind === "writes-the-workspace" && OPEN_FAULTS.restrictedBashChangesTheWorkspace)
    return { effect: "unknown" };
  const isWriting = String(Reflect.get(input, "command")).includes(">>");
  const fault = call.toolName === "bash" ? faultOfCommand(call, asked) : undefined;
  // Each request has its own view of the workspace, and nobody else sees what it changes there.
  if (isWriting) return { fault, writes: ["notes", "log"], effect: "none" };
  // The usual check takes the ID of an earlier call for a mistake, but these files have what such calls wrote.
  const readsShared =
    kind === "starts-outside" ||
    kind === "leaves-its-area" ||
    Reflect.get(input, "command") === `cat ${NOTES}`;
  return fault || readsShared ? { fault, effect: "done" } : undefined;
}
