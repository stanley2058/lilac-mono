import path from "node:path";
import type { ToolSet } from "ai";
import { jsonSchema, tool } from "ai";
import type { Domain } from "../engine/decisions";
import type { Generation, Simulation } from "../engine/simulation";
import type { Production } from "../production";
import {
  loadRemoteRunner,
  SimulatedProcesses,
  type ChildProcess,
  type Program,
  type RemoteRunner,
} from "./child-processes";
import type { ExtendCore } from "./core-extension";
import {
  deliveryOf,
  type Act,
  type Call,
  type ModelCall,
  type ModelExtension,
  type Prompt,
  type SimulatedModel,
  type UsualAct,
} from "./language-model";

export const JOB_DB = "background-jobs.db";
const START = "start_job";
const SKIP = "skip_reply";
const WAKE = /^Background job update:\n(?:- job-\d+ .*\n)+/u;
const JOB_NAME = /\bjob-\d+\b/gu;
/** Less than the pieces of a program that writes much, so that a log is cut. */
const MAX_LOG_BYTES = 6_000;
/** More than an event shows of the end of the output. */
const MUCH = 5_000;
const FLOOD = 40_000;
const FOR_EVER = 0;
/** An await job holds its request, so one that never ends has a limit. */
const AWAIT_LIMIT_MS = 60_000;

type JobProduction = {
  readonly service: typeof import("@stanley2058/lilac-execution/jobs/job-service");
  readonly store: typeof import("@stanley2058/lilac-execution/jobs/job-store");
  readonly tool: typeof import("@stanley2058/lilac-execution/job");
  readonly skip: typeof import("@stanley2058/lilac-surface-discord/skip-reply");
  readonly runner: RemoteRunner;
};
type JobService = InstanceType<JobProduction["service"]["JobService"]>;

/** A command that the model wanted in the background. */
export type SimulatedJob = {
  readonly name: string;
  readonly mode: "await" | "service";
  readonly toolCallId: string;
  /** The message whose request started it. */
  readonly message: string;
  readonly deliveryId: string;
  jobId: string | undefined;
};

/** What a prompt says of a job that has ended. */
export type JobNews = {
  readonly call: ModelCall;
  readonly name: string;
  readonly jobId: string;
  readonly status: string;
  readonly exitCode: number | null;
  readonly outputTail: string;
  readonly recovery?: string;
  /** The model has not answered since it is there. */
  readonly isFresh: boolean;
  /** Somebody has written after it, so the history has it: Core adds what is new at the end. */
  readonly isHistory: boolean;
};

type StoredEvent = Omit<JobNews, "call" | "name" | "isFresh" | "isHistory"> & {
  readonly label: string;
};

export async function loadJobs(production: Production): Promise<JobProduction> {
  const core = path.join(production.root, "apps/core");
  const dependency = (name: string) => import(Bun.resolveSync(`@stanley2058/lilac-${name}`, core));
  return {
    service: await dependency("execution/jobs/job-service"),
    store: await dependency("execution/jobs/job-store"),
    tool: await dependency("execution/job"),
    skip: await dependency("surface-discord/skip-reply"),
    runner: await loadRemoteRunner(production),
  };
}

function inOneChannel(message: string, other: string): boolean {
  return message.split("/")[0] === other.split("/")[0];
}

function isAlive({ endedAt }: ChildProcess): boolean {
  return endedAt === undefined;
}

export function eventsIn(text: string): readonly StoredEvent[] {
  if (!text.startsWith('{"type":"tool_output","tool":"job"')) return [];
  return [JSON.parse(text) as StoredEvent];
}

/** Whether a person or a wake has written the message, and not Core to report something. */
function isWritten({ role, content }: Prompt[number]): boolean {
  if (role !== "user") return false;
  const [first] = content;
  return first?.type !== "text" || !first.text.startsWith("<LILAC_GENERATED:");
}

/** Background jobs: the service of production, and a model that starts, stops and hears of them. */
export class SimulatedJobs implements ModelExtension, Disposable {
  /** By name. */
  readonly jobs = new Map<string, SimulatedJob>();
  readonly news: JobNews[] = [];
  /** The calls that have ended their run with `skip_reply`. */
  readonly skips = new Set<ModelCall>();
  /** The jobs that the model has ended itself, by ID. The result of its tool says so. */
  readonly stopped = new Set<string>();
  readonly processes: SimulatedProcesses;
  readonly #programs = new Map<string, Program>();
  readonly #services = new WeakMap<Generation, JobService>();

  constructor(
    private readonly simulation: Simulation,
    private readonly model: SimulatedModel,
    private readonly production: JobProduction,
    Result: Production["Result"],
    /** Whether two messages belong to one conversation, so that a job of one can be stopped for the other. */
    private readonly areTogether: (message: string, other: string) => boolean = inOneChannel,
  ) {
    this.processes = new SimulatedProcesses(
      simulation,
      production.runner,
      Result,
      ({ script }) =>
        this.#programs.get(script ?? "") ?? simulation.defect(`Nobody knows the program ${script}`),
    );
    model.extension = this;
  }

  [Symbol.dispose](): void {
    this.processes[Symbol.dispose]();
  }

  processesOf(name: string): readonly ChildProcess[] {
    return this.processes.all.filter(({ program }) => program.name === name);
  }

  readonly extendCore: ExtendCore = ({
    generation,
    pipeline,
    requests,
    directory,
    fatal,
    closing,
  }) => {
    const { SqliteJobStore } = this.production.store;
    const { JobService } = this.production.service;
    const store = new SqliteJobStore({ dbPath: path.join(directory, JOB_DB) });
    pipeline.jobs = new JobService({
      store,
      logDir: path.join(directory, "background-jobs"),
      reportPanic: fatal,
      unfinishedRequestIds: () => requests.listUnfinishedRequestIds(),
      maxOutputBytes: MAX_LOG_BYTES,
    });
    pipeline.jobs.reconcileAfterRestart();
    this.#services.set(generation, pipeline.jobs);
    return { releases: { "jobStore.close": closing(store) } };
  };

  act(call: ModelCall, prompt: Prompt, usual: UsualAct): Act {
    const answeredAt = prompt.findLastIndex(({ role }) => role === "assistant");
    const writtenAt = prompt.findLastIndex(isWritten);
    const fresh = new Set<string>();
    let wake: string | undefined;
    for (const [index, message] of prompt.entries()) {
      if (message.role !== "user") continue;
      const isFresh = index > answeredAt;
      const isHistory = index < writtenAt;
      for (const part of message.content) {
        if (part.type !== "text") continue;
        if (isFresh) wake ??= WAKE.exec(part.text)?.[0];
        for (const event of eventsIn(part.text)) {
          this.news.push({ call, name: event.label, isFresh, isHistory, ...event });
          if (isFresh) fresh.add(event.label);
        }
      }
    }
    if (fresh.size > 0) call.generation.note(`tells the model of ${[...fresh].join(" ")}`);
    if (!("answer" in usual)) return this.#use(call, usual);
    const isAsked = call.inputs.some((name) => !call.answered.has(name));
    if (wake !== undefined && !isAsked) return this.#hear(call, wake);
    return fresh.size > 0 ? { answer: `${usual.answer} after ${[...fresh].join(" ")}` } : usual;
  }

  /** Nobody but Core has written. The model can tell its user, or keep silent. */
  #hear(call: ModelCall, wake: string): Act {
    const number = this.model.calls.length;
    const names = [...wake.matchAll(JOB_NAME)].map(([name]) => name).join(" ");
    if (this.simulation.choose(`uses:wake/${number}`, ["answer", SKIP]) === "answer")
      return { answer: `heard of ${names}` };
    this.skips.add(call);
    return { toolCallId: `skip/${number}`, toolName: SKIP, input: { reason: `knows ${names}` } };
  }

  /** What the model does for a step in place of the tool that has an effect. */
  #use(call: ModelCall, usual: Call): Act {
    const { simulation } = this;
    const { toolCallId } = usual;
    const wanted = simulation.choose(`uses:${toolCallId}`, ["effect", "await", "service", "stop"]);
    if (wanted === "effect") return usual;
    const message = toolCallId.slice(0, toolCallId.indexOf("/tool-"));
    if (wanted === "stop") {
      const job = [...this.jobs.values()].findLast(
        ({ message: other, jobId, name }) =>
          jobId && this.areTogether(message, other) && this.processesOf(name).some(isAlive),
      );
      if (!job) return usual;
      return { toolCallId, toolName: "job", input: { action: "stop", jobId: job.jobId } };
    }
    const mode = wanted === "await" ? "await" : "service";
    const name = `job-${this.jobs.size + 1}`;
    this.jobs.set(name, {
      name,
      mode,
      toolCallId,
      message,
      deliveryId: call.deliveryId,
      jobId: undefined,
    });
    const program = this.#chooseProgram(name);
    this.#programs.set(name, program);
    const isLimited = mode === "await" && program.ms === undefined;
    return {
      toolCallId,
      toolName: START,
      input: { name, mode, ...(isLimited ? { timeoutMs: AWAIT_LIMIT_MS } : {}) },
    };
  }

  #chooseProgram(name: string): Program {
    const choose = (what: string, domain: Domain) =>
      this.simulation.choose(`job:${what}(${name})`, domain);
    // These end most of a job, so they have a rate of their own.
    const fails = (what: string, domain: Domain) =>
      this.simulation.choose(`mishap:${what}(${name})`, domain);
    const ms = Number(choose("runs", [200, 5_000, 40_000, 150_000, FOR_EVER]));
    const starts = fails("starts", [0, 40, 3_000, "never"]);
    const written = Number(choose("writes", [0, MUCH, FLOOD]));
    const outlives = choose("outlives", [0, 400, "for ever"]);
    const line = `${name} works\n`;
    return {
      name,
      startsAfter: starts === "never" ? starts : Number(starts),
      ms: ms === FOR_EVER ? undefined : ms,
      exitCode: Number(choose("exit", [0, 3])),
      output: [
        `${name} begins\n`,
        ...(written > 0 ? [line.repeat(Math.ceil(written / line.length))] : []),
        `${name} is through\n`,
      ],
      heedsSigterm: choose("sigterm", ["heeded", "ignored"]) === "heeded",
      outlivesCore: outlives === "for ever" ? outlives : Number(outlives),
      runnerLostAfter: fails("runner", ["stays", "lost"]) === "lost" ? 1_000 : undefined,
    };
  }

  tools(generation: Generation): ToolSet {
    const service =
      this.#services.get(generation) ?? generation.unsupported("a runner without its jobs");
    const control = this.production.tool.createJobTool({ service });
    const { execute: controlJob } = control;
    return {
      [START]: tool({
        description: "Runs a command in the background",
        inputSchema: jsonSchema<{ name: string; mode: "await" | "service"; timeoutMs?: number }>({
          type: "object",
          properties: {
            name: { type: "string" },
            mode: { enum: ["await", "service"] },
            timeoutMs: { type: "number" },
          },
          required: ["name", "mode"],
        }),
        execute: async (input, { toolCallId, context }) => {
          this.#record(generation, toolCallId, context);
          const started = await service.start(this.#launch(input, toolCallId, context));
          const done = `${toolCallId} is done`;
          if (started.isErr()) return { done, failed: started.error.message };
          const { jobId, label } = started.value;
          this.jobs.get(input.name)!.jobId = jobId;
          return { done, jobId, label };
        },
      }),
      job: tool({
        description: "Stops a job",
        inputSchema: control.inputSchema,
        execute: async (input, options) => {
          this.#record(generation, options.toolCallId, options.context);
          this.stopped.add(String(Reflect.get(input as object, "jobId")));
          const result: unknown = await controlJob!(input, options);
          return { done: `${options.toolCallId} is done`, result };
        },
      }),
      [SKIP]: this.production.skip.skipReplyTool,
    };
  }

  #record(generation: Generation, toolCallId: string, context: unknown): void {
    this.model.tools.push({
      step: toolCallId.slice(0, toolCallId.lastIndexOf("/")),
      toolCallId,
      deliveryId: deliveryOf(context),
      generation,
      startedAt: this.simulation.now,
    });
  }

  /** As the bash tool starts a command, with the name of a program for its script. */
  #launch(
    { name, mode, timeoutMs }: { name: string; mode: "await" | "service"; timeoutMs?: number },
    toolCallId: string,
    context: unknown,
  ): Parameters<JobService["start"]>[0] {
    const request = this.production.tool.jobRequestContextSchema.parse(context);
    const cwd = process.cwd();
    return {
      owner: {
        requestId: request.requestId,
        requestDeliveryId: request.requestDeliveryId ?? null,
        sessionId: request.sessionId,
        platform: request.requestClient,
        userId: request.currentTurnUserId ?? null,
        originMessageId: request.currentTurnMessageRef?.messageId ?? null,
        runProfile: "primary",
      },
      toolCallId,
      mode,
      label: name,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      launch: {
        kind: "process",
        target: { kind: "local" },
        spec: {
          args: ["bash", "--noprofile", "--norc"],
          script: name,
          cwd,
          env: {},
          inheritEnv: false,
          killTree: true,
        },
        cwd,
        literalSecrets: [],
        redactedCommand: name,
      },
    };
  }
}
