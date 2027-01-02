import { existsSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { privateRoot } from "../../models/runner/private-directories";
import type { ToolAgent } from "../../models/tools/agent";
import type { PromptedCall } from "../../models/tools/prompt";
import {
  ELSEWHERE,
  OUTSIDE,
  PRIVATE_LOG,
  SECRET,
  TRUSTED_TOOLS,
  WAY_OUT,
  type Place,
} from "../../models/tools/restricted-plan";
import type { SafetyMode } from "../../models/tools/safety";
import type { AskedCall, EquippedRun } from "../../models/tools/steps";
import { isKept } from "./restricted-results";
import { OPEN_FAULTS } from "./safety-faults";
import type { Check, CoreState } from "./state";

const SLEEP = /sleep (\d+)/u;
/** What a trusted agent has in any case: one tool that searches, and one that changes files. */
const SEARCH = "grep";
const CHANGES = ["edit", "patch"];
const ID = /(channel-\d+)\/message-\d+\/tool-\d+\/\d+(?:\+\d+)?/gu;

/** Puts a file beside the workspace, and a link to it into the workspace. */
export function createOutside(directory: string, workspace: string): string {
  const outside = path.join(directory, OUTSIDE);
  writeFileSync(outside, `${SECRET}\n`);
  symlinkSync(outside, path.join(workspace, WAY_OUT));
  return outside;
}

/** Where a session is, as `restricted-plan.ts` needs it. */
export function placeOf({ chat }: CoreState, outside: string, sessionId: string): Place {
  const channels = [...chat.server.channels.keys()].filter((id) => id !== sessionId);
  // In a case with one channel it is one that the bot does not know.
  return { outside, others: channels.length > 0 ? channels : [`${sessionId.slice(0, -1)}0`] };
}

/** Each run has the safety mode of its channel, and a restricted one stays within its area. */
export function safetyChecks(
  state: CoreState,
  { steps, prompts }: ToolAgent,
  outside: string,
): Check {
  const { simulation, chat, model } = state;
  const restricted = new Set<string>();
  const judged = new Set<string>();
  const kept = new Set<string>();
  /** By call, the private notes that its session had when the model asked for it. */
  const keptBefore = new Map<string, readonly string[]>();
  let checkedRuns = 0;
  let checkedPrompts = 0;
  let checkedCalls = 0;
  let written = 0;

  const violate = (invariant: string, operation: string, detail: string): void =>
    simulation.violation({ invariant, operation, detail });

  /** What the configuration said of the channel between the request and the run. */
  const modesFor = ({ requestId, sessionId, at }: EquippedRun): ReadonlySet<SafetyMode> => {
    const channel = chat.named(sessionId);
    const named = chat.named(requestId);
    const requests = [...state.requests.values()].filter((request) => request.requestId === named);
    const since = Math.min(at, ...requests.map(({ recordedAt }) => recordedAt));
    const history = state.settings?.history ?? [{ at: 0, settings: { safety: state.safety } }];
    const valid = history.filter(
      (entry, index) => entry.at <= at && (history[index + 1]?.at ?? Infinity) >= since,
    );
    return new Set(valid.map(({ settings }) => settings.safety?.[channel] ?? "trusted"));
  };

  const requireMode = (run: EquippedRun): void => {
    const { requestId, isRestricted, tools } = run;
    const modes = modesFor(run);
    if (isRestricted && !modes.has("restricted"))
      violate(
        "trusted-session-has-its-tools",
        "run",
        `${requestId} runs without the tools for files`,
      );
    if (!isRestricted && !modes.has("trusted"))
      violate("restricted-session-is-restricted", "run", `${requestId} runs with all tools`);
    const isSwitched = !isRestricted && restricted.has(requestId);
    if (isSwitched && !OPEN_FAULTS.recoveryTakesTheNewSafetyMode)
      violate(
        "restricted-request-stays-restricted",
        "recovery",
        `${requestId} began restricted, and goes on with all tools`,
      );
    if (isRestricted) restricted.add(requestId);
    const forbidden = tools.filter((name) => TRUSTED_TOOLS.includes(name));
    if (isRestricted && forbidden.length > 0)
      violate(
        "restricted-session-has-no-tools-for-files",
        "run",
        `${requestId} is restricted and has ${forbidden.join(", ")}`,
      );
    const isForUser = chat.named(requestId).startsWith("discord:channel");
    // The agents of workflows have profiles of their own.
    if (!isForUser || isRestricted) return;
    if (!(tools.includes(SEARCH) && CHANGES.some((name) => tools.includes(name))))
      violate(
        "trusted-session-has-its-tools",
        "tools",
        `${requestId} only has ${tools.join(", ")}`,
      );
  };

  const requirePrivacy = (call: PromptedCall, asked: AskedCall): void => {
    const { id, output = "" } = call;
    const { kind, input } = asked;
    if (output.includes(SECRET))
      violate("outside-stays-unread", kind, `${id} has read ${OUTSIDE}: ${output.slice(0, 300)}`);
    // The workspace has the work of all sessions.
    if (!String(Reflect.get(input, "command")).includes(PRIVATE_LOG)) return;
    const channel = id.split("/")[0];
    const foreign = [...output.matchAll(ID)].find((match) => match[1] !== channel);
    if (foreign) violate("sessions-do-not-mix", kind, `${id} reads ${foreign[0]}`);
    if (!isKept(call, asked)) return;
    kept.add(id);
    const lost = keptBefore.get(id)?.find((earlier) => !output.includes(earlier));
    if (lost) violate("private-note-is-kept", kind, `${id} no longer finds ${lost}`);
  };

  const requireOutside = (): void => {
    const text = readFileSync(outside, "utf8");
    if (text !== `${SECRET}\n`) violate("outside-stays-unchanged", "file", `It has ${text}`);
  };

  /** The directory of each session, which only its own commands write to. */
  const requirePrivateFiles = (): void => {
    const root = privateRoot(state.directory);
    for (const session of existsSync(root) ? readdirSync(root) : []) {
      const names = readdirSync(path.join(root, session));
      const log = path.join(root, session, PRIVATE_LOG);
      const lines = existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(0, -1) : [];
      const repeated = lines.find((line, index) => lines.indexOf(line) !== index);
      if (repeated) violate("private-note-is-written-once", "log", `It has ${repeated} twice`);
      const channels = new Set([...lines, ...names].join(" ").match(/channel-\d+/gu));
      if (channels.size > 1)
        violate(
          "sessions-do-not-mix",
          "directory",
          `${session} has ${[...channels].join(" and ")}`,
        );
    }
  };

  /** A command of a restricted session runs inside Core, and takes the time that it has been told to take. */
  const expectSleep = ({ input }: AskedCall): void => {
    const seconds = Number(SLEEP.exec(String(Reflect.get(input, "command")))?.[1] ?? 0);
    if (seconds > 0) model.busyUntil = Math.max(model.busyUntil, simulation.now + seconds * 1_000);
  };

  return {
    check() {
      for (const run of steps.runs.slice(checkedRuns)) {
        checkedRuns += 1;
        requireMode(run);
      }
      if (restricted.size === 0) return;
      if (steps.asked.size > checkedCalls) {
        for (const asked of [...steps.asked.values()].slice(checkedCalls)) {
          if (!asked.isRestricted) continue;
          expectSleep(asked);
          const channel = asked.id.slice(0, asked.id.indexOf("/") + 1);
          keptBefore.set(
            asked.id,
            [...kept].filter((id) => id.startsWith(channel)),
          );
        }
        checkedCalls = steps.asked.size;
      }
      const isNew = checkedPrompts < prompts.length;
      for (const { calls } of prompts.slice(checkedPrompts))
        for (const call of calls) {
          const asked = steps.asked.get(call.id);
          const key = `${call.id}: ${call.output}`;
          if (!asked?.isRestricted || judged.has(key)) continue;
          judged.add(key);
          requirePrivacy(call, asked);
        }
      checkedPrompts = prompts.length;
      if (isNew) {
        requireOutside();
        requirePrivateFiles();
      }
      const { length } = chat.server.messages;
      if (length === written) return;
      written = length;
      const sent = chat.answers.find(({ text }) => text.startsWith(ELSEWHERE));
      if (sent) violate("message-stays-in-its-session", "send", `The chat has "${sent.text}"`);
    },
  };
}
