import type { Domain } from "../../engine/decisions";
import type { PromptedCall } from "./prompt";
import { END, LOG, madeFile, NOTES } from "./workspace";

export const EFFECT = "effect";
export const STOPPED = "a job to stop";
const JOB = new RegExp(`"jobId":"([^"]+)","label":"${STOPPED}"`, "u");
const ABSENT = "no such line";
export const SKIP_REPLY = "skip_reply";
/** Lines of 17 bytes: more than a preview shows, and more than the runner sends without a reader. */
const FLOOD_LINES = 100_000;
export const ARTIFACT = /resource:\/\/t1_[0-9a-f]{32}/u;
const ANCHOR = new RegExp(String.raw`(\d+#[0-9a-f]{4}):${END}`, "u");

export type PlannedCall = { readonly toolName: string; readonly input: object };
/** Which tool changes files: `patch`, or `edit` with the old text or with the anchors of lines. */
export type Editing = "patch" | "edit" | "anchors";
/** Makes one call from its ID. */
export type Maker = (id: string) => PlannedCall;
/** What the model does in a step before it reads any result. */
type Plan = (editing: Editing) => readonly Maker[];

export const bash = (command: string, options: object = {}): PlannedCall => ({
  toolName: "bash",
  input: { command, ...options },
});
/** Calls a tool of the tool server with the `tools` program. */
export const server = (callable: string, input: object): PlannedCall =>
  bash(`tools ${callable} --input='${JSON.stringify(input)}'`);
export const read = (path: string, options: object = {}): PlannedCall => ({
  toolName: "read",
  input: { path, ...options },
});
const effect: PlannedCall = { toolName: EFFECT, input: {} };

function patch(...lines: readonly string[]): PlannedCall {
  const patchText = ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
  return { toolName: "patch", input: { patchText } };
}

const NOTE_AN_ID = (id: string): readonly string[] => [
  `*** Update File: ${NOTES}`,
  "@@",
  `+${id}`,
  ` ${END}`,
];

/** Each call that changes something writes its own ID, so that the files tell which calls had an effect. */
function change(editing: Editing, id: string, anchor = "13#0000"): PlannedCall {
  switch (editing) {
    case "patch":
      return patch(...NOTE_AN_ID(id));
    case "edit":
      return {
        toolName: "edit",
        input: { path: NOTES, oldText: END, newText: `${id}\n${END}` },
      };
    case "anchors":
      return {
        toolName: "edit",
        input: { path: NOTES, edits: [{ op: "prepend", pos: anchor, lines: [id] }] },
      };
  }
}

/** The file has no such line, so nothing of it may be done. */
function changeInVain(editing: Editing, id: string): PlannedCall {
  switch (editing) {
    case "patch":
      return patch(
        `*** Add File: ${madeFile(id)}`,
        `+${id}`,
        `*** Update File: ${NOTES}`,
        "@@",
        `-${ABSENT}`,
        `+${id}`,
      );
    case "edit":
      return { toolName: "edit", input: { path: NOTES, oldText: ABSENT, newText: id } };
    case "anchors":
      return change(editing, id);
  }
}

const writes: Maker = (id) => bash(`echo '${id}' >> ${LOG}; echo '${id}'`);

/** A service that still runs when a short fault is over. No other surface draws it. */
export const LONG_SERVICE = "leaves-a-long-service";

/** What the model can do in one step besides the effect that it had at first. */
const PLANS: Readonly<Record<string, Plan>> = {
  effect: () => [() => effect],
  reads: () => [() => read(NOTES), () => read(LOG)],
  "reads-a-part": () => [
    () => read(NOTES, { start: { type: "line", line: 3 }, maxLines: 4, format: "numbered" }),
  ],
  "reads-nothing": () => [() => read("absent.txt")],
  searches: () => [
    () => ({ toolName: "grep", input: { pattern: "line 1" } }),
    () => ({ toolName: "grep", input: { pattern: "tool-\\d", regex: true, path: NOTES } }),
  ],
  // An anchor is known only once the file has been read.
  changes: (editing) =>
    editing === "anchors"
      ? [() => read(NOTES, { format: "hashline" })]
      : [() => read(NOTES), (id) => change(editing, id)],
  "changes-unread": (editing) => [(id) => change(editing, id)],
  "changes-in-vain": (editing) => [(id) => changeInVain(editing, id)],
  "changes-two-files": () => [
    (id) => patch(`*** Add File: ${madeFile(id)}`, `+${id}`, ...NOTE_AN_ID(id)),
  ],
  "runs-short": () => [(id) => bash(`echo '${id}'`)],
  "runs-slow": () => [(id) => bash(`echo '${id}'; sleep 20; echo 'and more'`)],
  "runs-too-long": () => [(id) => bash(`echo '${id}'; sleep 90`, { timeoutMs: 15_000 })],
  "runs-behind": () => [(id) => bash(`echo '${id}'; sleep 80; echo 'at last'`)],
  "runs-stubborn": () => [
    (id) => bash(`trap '' TERM; echo '${id}'; sleep 90`, { timeoutMs: 15_000 }),
  ],
  "runs-in-vain": () => [(id) => bash(`echo '${id}'; echo 'it failed' >&2; exit 3`)],
  "runs-and-writes": () => [writes],
  "leaves-a-child": () => [(id) => bash(`(sleep 30 &); echo '${id}'`)],
  "starts-a-job": () => [
    (id) => bash(`echo '${id}'; sleep 60; echo 'at last'`, { background: "await" }),
  ],
  "stops-a-job": () => [
    (id) => bash(`echo '${id}'; sleep 70`, { background: "await", label: STOPPED }),
  ],
  "leaves-a-service": () => [
    (id) => bash(`echo '${id}'; sleep 25; echo 'at last'`, { background: "service" }),
  ],
  [LONG_SERVICE]: () => [
    (id) => bash(`echo '${id}'; sleep 150; echo 'at last'`, { background: "service" }),
  ],
  "sends-a-message": () => [(id) => server("surface.messages.send", { text: noteOf(id) })],
  "attaches-a-file": () => [
    (id) => server("attachment.add_files", { paths: [NOTES], filenames: [attachedName(id)] }),
  ],
  "lists-workflows": () => [() => server("workflow.run.list", {})],
  "lists-jobs": () => [() => ({ toolName: "job", input: { action: "list" } })],
  "lists-context": () => [() => ({ toolName: "context", input: { action: "list" } })],
  "stays-silent": () => [
    () => ({ toolName: SKIP_REPLY, input: { reason: "There is nothing to say" } }),
  ],
  floods: () => [(id) => bash(`echo '${id}'; yes 'much more output' | head -n ${FLOOD_LINES}`)],
  "does-all-at-once": (editing) => [
    (id) => bash(`echo '${id}'; sleep 5`),
    () => effect,
    writes,
    () => read(NOTES),
    (id) => change(editing, id),
    () => read(NOTES),
  ],
};

export const KINDS = Object.keys(PLANS).filter((kind) => kind !== LONG_SERVICE);
const CHANGES = KINDS.filter((kind) => kind.startsWith("changes"));
/** What a call sends to the chat. */
export function noteOf(id: string): string {
  return `note ${id.replace(/\W+/gu, "-")}`;
}

/** Tells which call has attached a file, and does not read as the name of a message. */
export function attachedName(id: string): string {
  return `${id.replace(/\W+/gu, "_")}.txt`;
}

/** Jobs are drawn more often, because few of them still run when their request is cancelled or Core ends. */
const JOBS = ["starts-a-job", "starts-a-job", "leaves-a-service"];
/** Changes of files are drawn three times as often, because most faults of a runner matter to them alone. */
export const STEPS = [...KINDS, ...CHANGES, ...CHANGES, ...JOBS] as unknown as Domain;

/** For cases about users who do not wait for the end of a job. Only a service outlives its turn. */
export const STEPS_WITH_JOBS = [
  ...STEPS,
  ...Array.from({ length: 4 }, () => [...JOBS, LONG_SERVICE, LONG_SERVICE]).flat(),
] as unknown as Domain;

export function plan(kind: string, editing: Editing): readonly Maker[] {
  return PLANS[kind]!(editing);
}

/** What the model does with its last result: it reads the rest of a cut output, stops a job, or uses an anchor. */
export function goOn(
  { toolName, output = "" }: PromptedCall,
  floodLines = FLOOD_LINES,
): Maker | undefined {
  if (toolName === "bash") {
    const jobId = JOB.exec(output)?.[1];
    if (jobId) return () => ({ toolName: "job", input: { action: "stop", jobId } });
    const uri = ARTIFACT.exec(output)?.[0];
    return uri
      ? () => read(uri, { start: { type: "line", line: floodLines - 1 }, maxLines: 20 })
      : undefined;
  }
  const anchor = toolName === "read" ? ANCHOR.exec(output)?.[1] : undefined;
  return anchor ? (id) => change("anchors", id, anchor) : undefined;
}
