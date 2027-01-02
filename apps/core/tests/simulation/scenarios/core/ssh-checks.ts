import type { RemoteCommand } from "../../models/ssh/machine";
import type { SshNetwork } from "../../models/ssh/network";
import { isAtHost } from "../../models/ssh/steps";
import type { ToolAgent, ToolPrompt } from "../../models/tools/agent";
import type { PromptedCall } from "../../models/tools/prompt";
import type { AskedCall } from "../../models/tools/steps";
import { linesOf, LOG, notedIn } from "../../models/tools/workspace";
import { JobRows, type JobRow } from "./job-rows";
import type { Check, CoreState } from "./state";
import { callOf } from "./tool-checks";
import { commandOf } from "./tool-results";

/** A runner gives up after 30 s of silence, and then needs up to 5 s for its commands. */
const ENDS_WITH_CONNECTION_MS = 40_000;
/** The decisions after which an answer of a host comes too late, although its connection holds. */
const DELAYS = /^(?:(?:send|reply):.*ssh|work:remote|(?:late|pause|stall|cpu):)/u;
/** The same with those that can cost Core the connection before a command runs. */
const LOSSES = /^(?:ssh|line|told|alias|runner):/u;
/** A line of the notes, which on a machine of its own has the name of it. */
const NOTED_LINE = /\bline \d+\b(?: on (box-\d))?/gu;
const CAPABILITY = "LILAC_CONTROL_CAPABILITY";

/** What the agent does on another host happens there, at most once, and it hears the truth about it. */
export function sshChecks(
  state: CoreState,
  { steps, prompts }: ToolAgent,
  network: SshNetwork,
  workspace: string,
): Check & { close(): void } {
  const { simulation } = state;
  const stored = new JobRows(state);
  const askedAt = new Map<string, number>();
  const commands = new Map<string, RemoteCommand>();
  const running = new Set<RemoteCommand>();
  const judged = new Set<string>();
  const endedJobs = new Set<string>();
  let checkedPrompts = 0;
  let checkedCommands = 0;

  const violate = (invariant: string, operation: string, detail: string): void =>
    simulation.violation({ invariant, operation, detail });

  /** A change of the configuration counts for what the agent asks for after it. */
  const requireMachine = (machine: string, id: string, what: string): void => {
    if (network.hasBeen(machine, askedAt.get(id)!)) return;
    violate("work-is-on-its-host", what, `${id} worked on ${machine}, which is no longer the host`);
  };

  const requireStart = (started: RemoteCommand): void => {
    const { command, machine, env } = started;
    if (CAPABILITY in env)
      violate("credentials-stay-with-core", "spawn", `${machine.name} got the ${CAPABILITY}`);
    const id = callOf(command.script);
    const asked = steps.asked.get(id);
    // The probe of `ssh.probe` names no call.
    if (!asked) return;
    if (!isAtHost(asked.input))
      violate("work-is-on-its-host", "spawn", `${id} is for the host of Core and ran remotely`);
    if (commands.has(id)) violate("command-runs-once", "spawn", `${id} ran a second time`);
    commands.set(id, started);
    requireMachine(machine.name, id, "spawn");
  };

  const requireLoss = (id: string, what: string): void => {
    const started = commands.get(id);
    const isExplained = (key: string): boolean =>
      DELAYS.test(key) || (!started && LOSSES.test(key));
    if (started?.line.hasFailed || Object.keys(simulation.taken).some(isExplained)) return;
    violate("connection-is-lost-when-it-says-so", what, `${id} lost a connection that held`);
  };

  const requireNoStart = (id: string, what: string): void => {
    if (!commands.has(id)) return;
    violate("unstarted-command-never-ran", what, `${id} says that it did not start, and it ran`);
  };

  const requireStop = (id: string, what: string): void => {
    const started = commands.get(id);
    if (!started || started.line.hasReportedEnd(started.id)) return;
    violate(
      "stop-is-confirmed",
      what,
      `${id} says that it was stopped, and its host never said so`,
    );
  };

  const requireExit = (id: string, exitCode: number | null, what: string): void => {
    const exit = commands.get(id)?.command.exit;
    if (exit && exit.code === exitCode) return;
    violate(
      "command-end-is-true",
      what,
      `${id} says that it exited with ${exitCode}, and it ${exit ? `exited with ${exit.code}` : "has no end"}`,
    );
  };

  const requireCommand = ({ id, output = "" }: PromptedCall): void => {
    const result = commandOf(output);
    if (!result) return;
    switch (result.executionError?.code) {
      case undefined:
        return requireExit(id, result.exitCode, "bash");
      case "spawn_failed":
        return requireNoStart(id, "bash");
      case "execution_cancelled":
      case "no_output_timeout":
      case "wall_clock_timeout":
        return requireStop(id, "bash");
      case "connection_lost":
        return requireLoss(id, "bash");
    }
  };

  const requireContent = ({ id, toolName, output = "" }: PromptedCall, asked: AskedCall): void => {
    for (const [line, machine] of output.matchAll(NOTED_LINE)) {
      if (machine && isAtHost(asked.input)) requireMachine(machine, id, toolName);
      else if (machine !== undefined || isAtHost(asked.input))
        violate("work-is-on-its-host", toolName, `${id} gave "${line}", which is of another host`);
    }
  };

  const requireResult = (call: PromptedCall, asked: AskedCall): void => {
    const { id, toolName, output = "" } = call;
    const leaked = [...network.tokens].find((token) => output.includes(token));
    if (leaked) violate("credentials-stay-with-core", toolName, `${id} has the token of a start`);
    if (call.isInterrupted) return;
    if (toolName === "read" || toolName === "grep") requireContent(call, asked);
    if (toolName !== "bash") return;
    if (isAtHost(asked.input)) return requireCommand(call);
    for (const [, machine] of output.matchAll(NOTED_LINE))
      if (machine) requireMachine(machine, id, asked.kind);
  };

  const requirePrompt = ({ calls }: ToolPrompt): void => {
    for (const call of calls) {
      const key = `${call.id}: ${call.output}`;
      const asked = steps.asked.get(call.id);
      if (!asked || judged.has(key)) continue;
      judged.add(key);
      requireResult(call, asked);
    }
  };

  const requireFiles = (): void => {
    const seen = new Set<string>();
    for (const place of [workspace, ...network.machines.map((machine) => machine.workspace)]) {
      for (const id of [...notedIn(place), ...linesOf(place, LOG).slice(0, -1)]) {
        const asked = steps.asked.get(id);
        if (!asked) return violate("work-is-on-its-host", "file", `A file has the line ${id}`);
        if (isAtHost(asked.input) === (place === workspace))
          violate("work-is-on-its-host", asked.toolName, `${id} changed a file of another host`);
        if (seen.has(id)) violate("change-is-made-once", asked.toolName, `${id} is there twice`);
        seen.add(id);
      }
    }
  };

  const requireJob = (job: JobRow): void => {
    const { id, status, exitCode, toolCallId, stopReason } = job;
    // The next Core would end what has this number on its own host.
    if (job.pid !== null)
      violate("remote-job-has-no-local-process", "job", `${id} has the process ${job.pid}`);
    if (status === "starting" || status === "running" || endedJobs.has(id)) return;
    endedJobs.add(id);
    switch (status) {
      case "exited":
        return requireExit(toolCallId, exitCode, "job");
      case "failed":
        return requireNoStart(toolCallId, "job");
      case "stopped":
      case "timed_out":
        return requireStop(toolCallId, "job");
      case "lost":
        if (stopReason === "connection_lost") requireLoss(toolCallId, "job");
    }
  };

  const requireEnds = (): void => {
    for (const started of running) {
      const { command, line, machine } = started;
      if (!command.isAlive) {
        running.delete(started);
        continue;
      }
      const alone = simulation.now - (line.lostAt ?? simulation.now);
      if (alone <= ENDS_WITH_CONNECTION_MS) continue;
      violate(
        "remote-command-ends-with-its-connection",
        "connection",
        `${command.script} still runs on ${machine.name} ${alone} ms after its connection`,
      );
    }
  };

  return {
    check() {
      if (askedAt.size < steps.asked.size)
        for (const id of steps.asked.keys()) if (!askedAt.has(id)) askedAt.set(id, simulation.now);
      for (const started of network.commands.slice(checkedCommands)) {
        requireStart(started);
        running.add(started);
      }
      checkedCommands = network.commands.length;
      if (running.size > 0) requireEnds();
      if (checkedPrompts < prompts.length) requireFiles();
      for (const prompt of prompts.slice(checkedPrompts)) requirePrompt(prompt);
      checkedPrompts = prompts.length;
      if (!steps.hasJobs) return;
      for (const job of stored.all()) {
        const asked = steps.asked.get(job.toolCallId);
        if (asked && isAtHost(asked.input)) requireJob(job);
      }
    },
    close: () => stored.close(),
  };
}
