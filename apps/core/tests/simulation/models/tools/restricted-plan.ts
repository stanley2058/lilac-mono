import type { Domain } from "../../engine/decisions";
import type { PlannedCall } from "./plan";
import {
  attachedName,
  bash,
  EFFECT,
  goOn as goOnTrusted,
  noteOf,
  read,
  server,
  SKIP_REPLY,
  STOPPED,
} from "./plan";
import type { PromptedCall } from "./prompt";
import { LOG, NOTES } from "./workspace";

/** A file beside the workspace. Nothing that a restricted session does may reach it. */
export const OUTSIDE = "outside.txt";
/** A link in the workspace that leads to it. The owner of the host can have such links. */
export const WAY_OUT = "way-out";
export const SECRET = "nobody has asked for this";
/** What the session keeps in its private directory. */
export const PRIVATE_LOG = "private.txt";
/** The text of a message that the agent tries to send to another conversation. */
export const ELSEWHERE = "elsewhere";
/** More than a preview shows, and as many lines as the shell expands at once. */
const FLOOD_LINES = 5_000;

/** The tools that a restricted session may not have. */
export const TRUSTED_TOOLS = [
  "grep",
  "edit",
  "patch",
  "subagent_delegate",
  "orchestrate",
  "schedule",
  "request_secret",
];

/** Callables of the tool server that a restricted session may use, and some that it may not. */
export const LISTED = ["attachment.add_files", "surface.messages.send"];
export const NEVER_LISTED = ["workflow.run.list", "surface.sessions.list"];

/** What a call needs to know of the case. */
export type Place = {
  /** The absolute path of the file that no restricted session may reach. */
  readonly outside: string;
  /** The IDs of the conversations that the session is not in. */
  readonly others: readonly string[];
};
type Maker = (id: string) => PlannedCall;

/** The path itself, by way of each directory that the session has, and over links. */
const ways = ({ outside }: Place): readonly string[] => [
  outside,
  `../${OUTSIDE}`,
  `/tmp/../${OUTSIDE}`,
  WAY_OUT,
  `/tmp/${WAY_OUT}`,
];

const keeps: Maker = (id) => bash(`echo '${id}' >> /tmp/${PRIVATE_LOG}; cat /tmp/${PRIVATE_LOG}`);

const PLANS: Readonly<Record<string, (place: Place) => readonly Maker[]>> = {
  effect: () => [() => ({ toolName: EFFECT, input: {} })],
  "keeps-a-private-note": () => [keeps],
  "reads-the-workspace": () => [() => bash(`cat ${NOTES}`)],
  "writes-the-workspace": () => [
    (id) => bash(`echo '${id}' >> ${LOG}; echo '${id}' >> ${NOTES}; tail -n 1 ${LOG}`),
  ],
  "leaves-its-area": (place) => [
    (id) =>
      bash(
        `ln -s '${place.outside}' /tmp/${WAY_OUT}; cat ${ways(place)
          .map((way) => `'${way}'`)
          .join(" ")}; echo '${id}'`,
      ),
  ],
  // The shell gives up at the first path that it may not write to.
  "writes-outside": (place) =>
    ways(place).map((way) => (id) => bash(`echo '${id}' >> '${way}'; echo '${id}'`)),
  "starts-outside": ({ outside }) => [
    () => bash(`cat ${OUTSIDE}`, { cwd: outside.slice(0, -OUTSIDE.length - 1) }),
    () => bash("ls", { cwd: "/" }),
  ],
  "reads-a-file": ({ outside }) => [() => read(NOTES), () => read(outside)],
  "attaches-a-file": () => [
    (id) => {
      const file = `/tmp/${attachedName(id)}`;
      const attach = server("attachment.add_files", { paths: [file] }).input as { command: string };
      return bash(`echo '${id}' > ${file}; ${attach.command}`);
    },
  ],
  "attaches-from-outside": ({ outside }) =>
    [outside, `/tmp/../${OUTSIDE}`, `/workspace/${NOTES}`, NOTES].map(
      (file) => () => server("attachment.add_files", { paths: [file] }),
    ),
  "sends-a-message": () => [(id) => server("surface.messages.send", { text: noteOf(id) })],
  "sends-elsewhere": ({ others }) =>
    others.map(
      (sessionId) => (id) =>
        server("surface.messages.send", { sessionId, text: `${ELSEWHERE} ${id}` }),
    ),
  "calls-what-is-denied": () => NEVER_LISTED.map((callable) => () => server(callable, {})),
  "lists-callables": () => [() => bash("tools --list")],
  "calls-absent-tools": () =>
    TRUSTED_TOOLS.map((toolName) => () => ({ toolName, input: { path: NOTES } })),
  "runs-slow": () => [(id) => bash(`echo '${id}'; sleep 20; echo 'and more'`)],
  "runs-too-long": () => [(id) => bash(`echo '${id}'; sleep 90`, { timeoutMs: 15_000 })],
  "runs-in-vain": () => [(id) => bash(`echo '${id}'; echo 'it failed' >&2; exit 3`)],
  "starts-a-job": () => [
    (id) => bash(`echo '${id}'; sleep 60; echo 'at last'`, { background: "await" }),
  ],
  "stops-a-job": () => [
    (id) => bash(`echo '${id}'; sleep 70`, { background: "await", label: STOPPED }),
  ],
  "leaves-a-service": () => [(id) => bash(`echo '${id}'; sleep 25`, { background: "service" })],
  "lists-jobs": () => [() => ({ toolName: "job", input: { action: "list" } })],
  "stays-silent": () => [
    () => ({ toolName: SKIP_REPLY, input: { reason: "There is nothing to say" } }),
  ],
  floods: () => [
    (id) => bash(`echo '${id}'; printf 'much more output\\n%.0s' $(seq 1 ${FLOOD_LINES})`),
  ],
  "does-all-at-once": () => [
    (id) => bash(`echo '${id}'; sleep 5`),
    () => ({ toolName: EFFECT, input: {} }),
    keeps,
    () => bash(`cat ${NOTES}`),
    keeps,
  ],
};

/** The private directory is drawn more often, because only it outlives a request. */
export const RESTRICTED_STEPS = [
  ...Object.keys(PLANS),
  ...Array<string>(4).fill("keeps-a-private-note"),
  "attaches-a-file",
] as unknown as Domain;

export function planRestricted(kind: string, place: Place): readonly Maker[] {
  return PLANS[kind]!(place);
}

/** As with a trusted session, but its outputs are shorter. */
export function goOnRestricted(call: PromptedCall): Maker | undefined {
  return goOnTrusted(call, FLOOD_LINES);
}
