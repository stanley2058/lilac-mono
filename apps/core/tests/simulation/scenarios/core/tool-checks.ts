import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import type { CommandHost, StartedCommand } from "../../models/runner/process";
import type { ToolAgent, ToolPrompt } from "../../models/tools/agent";
import { EFFECT } from "../../models/tools/plan";
import type { PromptedCall } from "../../models/tools/prompt";
import type { AskedCall } from "../../models/tools/steps";
import { linesOf, LOG, madeIn, notedIn } from "../../models/tools/workspace";
import type { Check, CoreState } from "./state";
import { artifactsIn, judge, type Artifacts } from "./tool-results";

/** 40 KiB of output, with what describes it. */
const LONGEST_RESULT = 48 * 1024;
/**
 * How long a command may run on when nobody waits for it. A runner that Core no longer answers stops it after
 * two seconds, and one that hangs is given up after 30 to 40.
 */
const COMMAND_ENDS_MS = 45_000;

type ToolStatus = { readonly toolCallId: string; readonly status: string; readonly run?: number };
type Started = StartedCommand & { readonly startedAt: number };

function callOf(script: string): string {
  return /channel-\d+\/message-\d+\/tool-\d+\/\d+(?:\+\d+)?/u.exec(script)?.[0] ?? "";
}

/** What the tools of an agent tell its model, and what they do to files and processes. */
export function toolChecks(
  state: CoreState,
  { steps, prompts }: ToolAgent,
  host: CommandHost,
  workspace: string,
): Check {
  const { simulation, model } = state;
  const judged = new Set<string>();
  const running = new Set<Started>();
  let checkedPrompts = 0;
  let checkedRuns = 0;
  let checkedCommands = 0;
  let checkedStops = 0;

  const violate = (invariant: string, operation: string, detail: string): void =>
    simulation.violation({ invariant, operation, detail });

  const requireResult = (call: PromptedCall, asked: AskedCall, artifacts: Artifacts): void => {
    const { id, toolName, input, output } = call;
    if (toolName !== asked.toolName || !Bun.deepEquals(input, asked.input)) {
      violate(
        "call-is-kept",
        toolName,
        `${id} asked for ${JSON.stringify(asked.input)}, and a prompt has ${JSON.stringify(input)}`,
      );
    }
    if (output === undefined || call.isInterrupted || toolName === EFFECT) return;
    if (Buffer.byteLength(output) > LONGEST_RESULT)
      violate("output-is-limited", toolName, `${id} gave ${Buffer.byteLength(output)} bytes`);
    const verdict = judge(call, asked, artifacts);
    // Core keeps what does not fit into a result in the blob storage.
    const isUnreadable = asked.kind === "floods" && (state.blobs?.failures ?? 0) > 0;
    if (verdict.fault && !isUnreadable)
      violate("result-is-of-its-call", `${toolName} ${asked.kind}`, `${id}: ${verdict.fault}`);
    if (!verdict.writes || verdict.effect === "unknown") return;
    const found = verdict.writes.map((file) => {
      if (file === "notes") return notedIn(workspace).filter((line) => line === id).length;
      if (file === "log") return linesOf(workspace, LOG).filter((line) => line === id).length;
      return madeIn(workspace, id) === `${id}\n` ? 1 : 0;
    });
    const expected = verdict.effect === "done" ? 1 : 0;
    if (found.every((times) => times === expected)) return;
    violate(
      expected ? "change-is-made" : "failed-change-leaves-nothing",
      `${toolName} ${asked.kind}`,
      `${id} says ${output.slice(0, 300)}, and ${verdict.writes.join(" and ")} have it ${found.join(" and ")} times`,
    );
  };

  /**
   * The changes for one message follow each other as the model asked for them. A prompt has earlier requests in the
   * order of their messages, and Core can have worked for them in another one. Two of them can be about one message.
   */
  const requireOrder = ({ calls }: ToolPrompt): void => {
    const noted = notedIn(workspace);
    const positions = calls
      .map(({ id, after }) => ({
        id,
        run: `${after} ${steps.asked.get(id)?.deliveryId}`,
        at: noted.indexOf(id),
      }))
      .filter(({ at }) => at >= 0);
    const late = positions.findIndex(({ at, run }, index) => {
      const previous = positions[index - 1];
      return previous?.run === run && at < previous.at;
    });
    if (late < 0) return;
    violate(
      "changes-are-in-order",
      calls.find(({ id }) => id === positions[late]!.id)!.toolName,
      `${positions[late]!.id} is before ${positions[late - 1]!.id} in the notes`,
    );
  };

  const requireFiles = (): void => {
    for (const [file, lines] of [
      ["notes", notedIn(workspace)],
      ["log", linesOf(workspace, LOG).slice(0, -1)],
    ] as const) {
      const foreign = lines.find((line) => !steps.asked.has(line));
      if (foreign !== undefined)
        violate("files-have-only-changes", file, `The ${file} have the line ${foreign}`);
      const repeated = lines.find((line, index) => lines.indexOf(line) !== index);
      if (repeated !== undefined)
        violate("change-is-made-once", file, `The ${file} have ${repeated} twice`);
    }
  };

  const requirePrompt = (prompt: ToolPrompt): void => {
    const { call, calls, defect } = prompt;
    if (defect) violate("result-follows-its-call", "model call", defect);
    const artifacts = artifactsIn(
      calls,
      (id) => steps.asked.get(id)?.generation === call.generation,
    );
    for (const prompted of calls) {
      const key = `${prompted.id}: ${prompted.output}`;
      const asked = steps.asked.get(prompted.id);
      if (!asked || judged.has(key)) continue;
      judged.add(key);
      requireResult(prompted, asked, artifacts);
    }
    requireOrder(prompt);
    requireFiles();
  };

  const isAwaited = ({ command }: StartedCommand): boolean => {
    // Some commands name no channel.
    const channel = /channel-\d+/u.exec(command.script)?.[0];
    const states = new Map(state.rows().map((row) => [row.id, row.state]));
    return [...state.requests].some(
      ([id, request]) =>
        (channel === undefined || request.channel === channel) && states.get(id) !== "terminal",
    );
  };
  /** Until when a command may run although it has a limit of its own. */
  const limitOf = ({ command, generation, startedAt }: Started): number => {
    const { timeoutMs } = (steps.asked.get(callOf(command.script))?.input ?? {}) as {
      timeoutMs?: number;
    };
    if (timeoutMs === undefined) return Number.POSITIVE_INFINITY;
    return Math.max(startedAt + timeoutMs, generation.pausedUntil) + COMMAND_ENDS_MS;
  };
  const unawaitedSince = new Map<StartedCommand, number>();
  const requireNoStrays = (): void => {
    for (const started of running) {
      const { command, generation } = started;
      // A runner ends its commands when it hears that its Core is gone.
      if (!command.isAlive || !generation.alive) {
        running.delete(started);
        continue;
      }
      if (simulation.now > limitOf(started))
        violate(
          "command-ends-at-its-limit",
          "timeout",
          `${command.script} still runs ${simulation.now - started.startedAt} ms after its start`,
        );
      if (isAwaited(started)) {
        unawaitedSince.delete(started);
        continue;
      }
      const since = Math.max(unawaitedSince.get(started) ?? simulation.now, generation.pausedUntil);
      unawaitedSince.set(started, since);
      if (simulation.now - since <= COMMAND_ENDS_MS) continue;
      violate(
        "command-ends-with-its-run",
        "after its request",
        `${command.script} still runs ${simulation.now - since} ms later`,
      );
    }
  };

  /**
   * A reply shows a tool as running from its start in the output of the request until its end there. The first event of
   * a later run ends the tools of the one before. A run without a number, which the answer store has refused, takes back
   * text first when it goes on after a crash, and that ends them too.
   */
  const requireToolEnds = (): void => {
    for (const { id, requestId, outcome } of state.requests.values()) {
      if (outcome?.kind !== "completed" || ended.has(id)) continue;
      ended.add(id);
      // A cancel of a queued message is a delivery of its request too, and ends before the run.
      const isGoingOn = [...state.requests.values()].some(
        (other) => other.requestId === requestId && !other.outcome,
      );
      if (isGoingOn) continue;
      const running = new Set<string>();
      let newest = 0;
      for (const { fields } of state.outputEvents(requestId)) {
        const {
          run = 0,
          toolCallId,
          status,
        } = (JSON.parse(fields.data!) as { json: ToolStatus }).json;
        if (run > newest || (run === 0 && fields.type === "evt.agent.output.text.reset"))
          running.clear();
        newest = Math.max(newest, run);
        if (fields.type !== "evt.agent.output.toolcall" || run < newest) continue;
        if (status === "end") running.delete(toolCallId);
        else running.add(toolCallId);
      }
      const [unended] = running;
      // Without Redis nothing can say that a tool has ended. The last text replaces what the reply shows of it.
      const isUnsent = simulation.unsentCalls.some((call) =>
        call.includes(`publish-output(out.req.${requestId})`),
      );
      if (unended === undefined || isUnsent) continue;
      violate(
        "tool-status-ends",
        "finish-output",
        `The reply for ${requestId} ends while it shows that ${unended} runs`,
      );
    }
  };
  const ended = new Set<string>();

  /** The files that tools made for themselves. */
  const requireNoTemporaryFiles = (when: string): void => {
    const root = path.dirname(workspace);
    const left = readdirSync(root)
      .filter((name) => /^lilac-[0-9a-f]{8}$/u.test(name))
      .map((name) => path.join(root, name, "tools"))
      .filter((directory) => existsSync(directory))
      .flatMap((directory) => readdirSync(directory, { recursive: true, encoding: "utf8" }));
    if (left.length === 0) return;
    violate("no-temporary-file-is-left", when, `${left.join(" ")} is left`);
  };

  return {
    check() {
      for (const run of steps.runs.slice(checkedRuns)) {
        checkedRuns += 1;
        if (!run.isRestricted) continue;
        violate(
          "trusted-session-has-its-tools",
          "run",
          `${run.requestId} runs without the tools for files`,
        );
      }
      for (const prompt of prompts.slice(checkedPrompts)) {
        checkedPrompts += 1;
        requirePrompt(prompt);
        // In a case with one session, nothing but a command that still runs can need such a file here.
        const { channels, workflow } = state.parameters;
        if (channels === 1 && workflow === "none" && running.size === 0)
          requireNoTemporaryFiles("model call");
      }
      for (const started of host.commands.slice(checkedCommands))
        running.add({ ...started, startedAt: simulation.now });
      checkedCommands = host.commands.length;
      if (running.size > 0) {
        requireNoStrays();
        // A command takes the time that it has been told to take.
        model.busyUntil = Math.max(model.busyUntil, simulation.now);
      }
      requireToolEnds();
      if (state.stopped.size === checkedStops) return;
      checkedStops = state.stopped.size;
      requireNoTemporaryFiles("stop");
    },
  };
}
