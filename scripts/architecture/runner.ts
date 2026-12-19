import { availableParallelism } from "node:os";
import path from "node:path";

import {
  analyzeWorkspace,
  type FilePartition,
  mergeFindings,
  planPartitions,
  type ResultBoundaryIndex,
} from "./analyzer.ts";
import { Compiler } from "./compiler.ts";
import type { ArchitectureManifest, WorkspaceArchitecture } from "./manifest.ts";
import { architectureManifest, assertArchitectureManifestIntegrity } from "./manifest.ts";
import type { ArchitectureDiagnostic } from "./model.ts";
import {
  createWorkspaceProgram,
  openWorkspaceProgram,
  validateWorkspaceProgram,
  type WorkspaceProgram,
} from "./program.ts";
import { validateWorkspaceInventory } from "./workspace-inventory.ts";
import {
  ARCHITECTURE_FINDINGS_EXIT_CODE,
  ARCHITECTURE_WORKSPACE_FIXTURE_ENV,
  type PartitionInstruction,
  partitionOption,
  type PartitionReport,
} from "./workspace-runner-protocol.ts";
import {
  SourceDigests,
  sourcesChangedSince,
  type WorkspaceAnalysisCacheInputs,
  WorkspaceAnalysisCache,
  workspaceAnalysisCacheKey,
} from "./workspace-analysis-cache.ts";

export { ARCHITECTURE_FINDINGS_EXIT_CODE } from "./workspace-runner-protocol.ts";

export type ProgramFactory = (
  repositoryRoot: string,
  workspace: ArchitectureManifest["workspaces"][number],
) => WorkspaceProgram;

export type ArchitectureAnalysisContext = WorkspaceAnalysisCacheInputs;

export interface WorkspaceProcessResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type WorkspaceProcessRunner = (
  repositoryRoot: string,
  workspaceRoot: string,
) => Promise<WorkspaceProcessResult>;

export interface WorkspaceProcessOptions {
  readonly workers?: number;
  readonly writeStdout?: (output: string) => void;
  readonly writeStderr?: (output: string) => void;
}

const MAX_WORKSPACE_OUTPUT_BYTES = 8 * 1024 * 1024;

/** Below this size, checking shared types again costs more than sharing the files saves. */
const MINIMUM_PARTITION_BYTES = 1024 * 1024;
const MAX_DEFAULT_WORKERS = 10;

export function createArchitectureAnalysisContext(
  repositoryRoot: string,
  manifest: ArchitectureManifest,
): ArchitectureAnalysisContext {
  const packageRoots = manifest.workspaces.map((workspace) => ({
    packageName: workspace.packageName,
    root: path.resolve(repositoryRoot, workspace.root),
  }));
  const activeEventDeliveryApiPackages = new Set([
    ...manifest.workspaces
      .filter((workspace) => workspace.eventDeliveryApis.length > 0)
      .map((workspace) => workspace.packageName),
    ...manifest.workspaces.flatMap((workspace) =>
      workspace.eventDeliveryConsumers.map((registration) => registration.apiPackage),
    ),
  ]);
  const activePersistenceInfrastructure = {
    persistedCodecs: manifest.workspaces.flatMap((workspace) =>
      workspace.persistedCodecs.map(({ identity }) => ({
        packageName: workspace.packageName,
        identity,
      })),
    ),
    sqliteTransactionAdapters: manifest.workspaces.flatMap((workspace) =>
      workspace.sqliteTransactionAdapters.map(({ identity }) => ({
        packageName: workspace.packageName,
        identity,
      })),
    ),
    scanAllProductionModules: true,
  };
  return {
    packageRoots,
    activeEventDeliveryApiPackages,
    activePersistenceInfrastructure,
    approvedExceptionAdapters: manifest.approvedExceptionAdapters,
  };
}

export function analyzeArchitectureWorkspace(
  repositoryRoot: string,
  workspace: WorkspaceArchitecture,
  context: ArchitectureAnalysisContext,
  programFactory: ProgramFactory = createWorkspaceProgram,
  cache?: WorkspaceAnalysisCache,
): readonly ArchitectureDiagnostic[] {
  const startedAt = Date.now();
  const workspaceProgram = programFactory(repositoryRoot, workspace);
  const cacheKey = cache
    ? workspaceAnalysisCacheKey(repositoryRoot, workspace, workspaceProgram.program, context)
    : undefined;
  const cached = cacheKey && cache?.read(cacheKey);
  if (cached) return cached;
  const diagnostics = analyzeWorkspace(
    workspace,
    workspaceProgram.root,
    workspaceProgram.program,
    context.packageRoots,
    context.activeEventDeliveryApiPackages,
    context.activePersistenceInfrastructure,
    context.approvedExceptionAdapters,
  );
  if (cacheKey && !sourcesChangedSince(workspaceProgram.program, startedAt)) {
    cache?.write(cacheKey, diagnostics);
  }
  return diagnostics;
}

export function analyzeArchitecture(
  repositoryRoot: string,
  manifest: ArchitectureManifest = architectureManifest,
  programFactory: ProgramFactory = createWorkspaceProgram,
): readonly ArchitectureDiagnostic[] {
  assertArchitectureManifestIntegrity(manifest);
  const context = createArchitectureAnalysisContext(repositoryRoot, manifest);
  const diagnostics: ArchitectureDiagnostic[] = [];
  for (const workspace of manifest.workspaces) {
    diagnostics.push(
      ...analyzeArchitectureWorkspace(repositoryRoot, workspace, context, programFactory),
    );
  }
  return diagnostics;
}

function formatDiagnostic(diagnostic: ArchitectureDiagnostic): string {
  const location = diagnostic.location
    ? `${diagnostic.workspace}/${diagnostic.location.file}:${diagnostic.location.line}:${diagnostic.location.column}`
    : diagnostic.workspace;
  return `${location} ${diagnostic.severity} ${diagnostic.rule}: ${diagnostic.message} ${diagnostic.suggestion} [${diagnostic.fingerprint}]`;
}

export function printDiagnostic(diagnostic: ArchitectureDiagnostic): void {
  console[diagnostic.severity === "error" ? "error" : "warn"](formatDiagnostic(diagnostic));
}

async function readWorkspaceOutput(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const output: string[] = [];
  let capturedBytes = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const remaining = MAX_WORKSPACE_OUTPUT_BYTES - capturedBytes;
    if (remaining <= 0) {
      truncated = true;
      continue;
    }
    const captured = value.byteLength <= remaining ? value : value.subarray(0, remaining);
    output.push(decoder.decode(captured, { stream: true }));
    capturedBytes += captured.byteLength;
    if (captured.byteLength < value.byteLength) truncated = true;
  }
  output.push(decoder.decode());
  if (truncated) output.push("\n[architecture workspace output truncated]\n");
  return output.join("");
}

/** Lets a fixed number of processes compute at once. A process that waits holds no slot. */
class ProcessSlots {
  #free: number;
  readonly #waiting: (() => void)[] = [];

  constructor(count: number) {
    this.#free = count;
  }

  run<Value>(work: () => Promise<Value>): Promise<Value> {
    return this.#run(work, (start) => this.#waiting.push(start));
  }

  /** Runs ahead of new work, so that started processes finish and release their memory. */
  resume<Value>(work: () => Promise<Value>): Promise<Value> {
    return this.#run(work, (start) => this.#waiting.unshift(start));
  }

  async #run<Value>(work: () => Promise<Value>, wait: (start: () => void) => void): Promise<Value> {
    if (this.#free > 0) this.#free -= 1;
    else await new Promise<void>(wait);
    try {
      return await work();
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#free += 1;
    }
  }
}

class PartitionFailure extends Error {
  readonly result: WorkspaceProcessResult;

  constructor(result: WorkspaceProcessResult) {
    super(`Architecture partition failed with exit code ${result.exitCode}.`);
    this.result = result;
  }
}

/** One process that judges a run of a workspace's files, in the two steps of the protocol. */
class PartitionProcess {
  readonly #subprocess: Bun.Subprocess<"ignore", "pipe", "pipe">;
  readonly #failure: Promise<never>;
  #report = Promise.withResolvers<PartitionReport>();

  constructor(repositoryRoot: string, workspaceRoot: string, option: string) {
    this.#subprocess = Bun.spawn({
      cmd: [
        process.execPath,
        path.join(import.meta.dir, "workspace-runner.ts"),
        workspaceRoot,
        option,
      ],
      cwd: repositoryRoot,
      env: Object.fromEntries(
        Object.entries(process.env).filter(([name]) => name !== ARCHITECTURE_WORKSPACE_FIXTURE_ENV),
      ),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      ipc: (report: PartitionReport) => this.#report.resolve(report),
    });
    this.#failure = this.#exit();
    // A failure counts only while a step waits for a report.
    this.#failure.catch(() => {});
  }

  async boundaries(): Promise<ResultBoundaryIndex> {
    const report = await this.#nextReport();
    if (report.kind !== "boundaries") throw new Error("Architecture partition skipped a step.");
    return report.boundaries;
  }

  async findings(boundaries: ResultBoundaryIndex): Promise<readonly ArchitectureDiagnostic[]> {
    this.#subprocess.send({ boundaries } satisfies PartitionInstruction);
    const report = await this.#nextReport();
    if (report.kind !== "findings") throw new Error("Architecture partition repeated a step.");
    return report.findings;
  }

  stop(): void {
    this.#subprocess.kill();
  }

  async #nextReport(): Promise<PartitionReport> {
    const report = await Promise.race([this.#report.promise, this.#failure]);
    this.#report = Promise.withResolvers<PartitionReport>();
    return report;
  }

  async #exit(): Promise<never> {
    const [exitCode, stdout, stderr] = await Promise.all([
      this.#subprocess.exited,
      readWorkspaceOutput(this.#subprocess.stdout),
      readWorkspaceOutput(this.#subprocess.stderr),
    ]);
    throw new PartitionFailure({ exitCode: exitCode || 1, stdout, stderr });
  }
}

async function analyzeInPartitions(
  repositoryRoot: string,
  workspaceRoot: string,
  plan: readonly FilePartition[],
  slots: ProcessSlots,
): Promise<readonly ArchitectureDiagnostic[]> {
  const partitions: PartitionProcess[] = [];
  let finished = false;
  try {
    const indexes = await Promise.all(
      plan.map((files, index) =>
        slots.run(async () => {
          if (finished) throw new Error("Architecture analysis stopped before this partition.");
          const partition = new PartitionProcess(
            repositoryRoot,
            workspaceRoot,
            partitionOption(files),
          );
          partitions[index] = partition;
          return partition.boundaries();
        }),
      ),
    );
    const boundaries: ResultBoundaryIndex = {
      catchMappers: indexes.flatMap((index) => index.catchMappers),
      matchHandlers: indexes.flatMap((index) => index.matchHandlers),
      classifierCalls: indexes.flatMap((index) => index.classifierCalls),
    };
    const findings = await Promise.all(
      partitions.map((partition) => slots.resume(() => partition.findings(boundaries))),
    );
    return mergeFindings(findings.flat());
  } finally {
    finished = true;
    for (const partition of partitions) partition?.stop();
  }
}

/** Answers unchanged workspaces from the cache and analyzes the others in partition processes. */
function createWorkspaceProcessRunner(
  compiler: Compiler,
  manifest: ArchitectureManifest,
  workers: number,
): WorkspaceProcessRunner {
  const slots = new ProcessSlots(workers);
  const digests = new SourceDigests();
  const startedAt = Date.now();
  let context: ArchitectureAnalysisContext | undefined;
  let cache: WorkspaceAnalysisCache | undefined;

  return async (repositoryRoot, workspaceRoot) => {
    const workspace = manifest.workspaces.find(({ root }) => root === workspaceRoot);
    if (!workspace) throw new Error(`Unknown architecture workspace '${workspaceRoot}'.`);
    context ??= createArchitectureAnalysisContext(repositoryRoot, manifest);
    cache ??= new WorkspaceAnalysisCache(repositoryRoot);
    const loaded = openWorkspaceProgram(repositoryRoot, workspace, compiler);
    const { program } = loaded;
    const cacheKey = workspaceAnalysisCacheKey(
      repositoryRoot,
      workspace,
      program,
      context,
      digests,
    );
    const cached = cache.read(cacheKey);
    if (cached) {
      validateWorkspaceProgram(workspace, loaded);
      return findingsResult(cached);
    }
    const plan = planPartitions(program, loaded.root, workers, MINIMUM_PARTITION_BYTES);
    try {
      const findings = await analyzeInPartitions(repositoryRoot, workspaceRoot, plan, slots);
      if (!sourcesChangedSince(program, startedAt)) cache.write(cacheKey, findings);
      return findingsResult(findings);
    } catch (error) {
      if (error instanceof PartitionFailure) return error.result;
      throw error;
    }
  };
}

function findingsResult(findings: readonly ArchitectureDiagnostic[]): WorkspaceProcessResult {
  return {
    exitCode: findings.length > 0 ? ARCHITECTURE_FINDINGS_EXIT_CODE : 0,
    stdout: "",
    stderr: findings.map((finding) => `${formatDiagnostic(finding)}\n`).join(""),
  };
}

export async function analyzeArchitectureInWorkspaceProcesses(
  repositoryRoot: string,
  manifest: ArchitectureManifest = architectureManifest,
  processRunner: WorkspaceProcessRunner,
  options: WorkspaceProcessOptions = {},
): Promise<boolean> {
  assertArchitectureManifestIntegrity(manifest);
  const workers = options.workers ?? 1;
  if (!Number.isSafeInteger(workers) || workers < 1) {
    throw new Error(`Architecture worker count must be a positive integer; received ${workers}.`);
  }
  const writeStdout = options.writeStdout ?? ((output: string) => process.stdout.write(output));
  const writeStderr = options.writeStderr ?? ((output: string) => process.stderr.write(output));
  type Completion = { readonly result: WorkspaceProcessResult } | { readonly error: unknown };
  const completions: (Completion | undefined)[] = [];
  let nextWorkspace = 0;
  let nextOutput = 0;
  let stopScheduling = false;
  let hasFindings = false;
  let failure: { readonly message: string; readonly cause?: unknown } | undefined;

  const emitCompletedOutput = (): void => {
    for (;;) {
      const completion = completions[nextOutput];
      if (!completion) return;
      const workspace = manifest.workspaces[nextOutput];
      if (!workspace) return;
      if ("result" in completion) {
        if (completion.result.stdout) writeStdout(completion.result.stdout);
        if (completion.result.stderr) writeStderr(completion.result.stderr);
        if (completion.result.exitCode === ARCHITECTURE_FINDINGS_EXIT_CODE) {
          hasFindings = true;
        } else if (completion.result.exitCode !== 0 && !failure) {
          failure = {
            message: `Architecture analysis subprocess for ${workspace.name} failed with exit code ${completion.result.exitCode}.`,
          };
        }
      } else if (!failure) {
        failure = {
          message: `Architecture analysis subprocess for ${workspace.name} failed to complete.`,
          cause: completion.error,
        };
      }
      nextOutput += 1;
    }
  };

  const runWorker = async (): Promise<void> => {
    for (;;) {
      if (stopScheduling) return;
      const index = nextWorkspace;
      const workspace = manifest.workspaces[index];
      if (!workspace) return;
      nextWorkspace += 1;
      try {
        const result = await processRunner(repositoryRoot, workspace.root);
        completions[index] = { result };
        if (result.exitCode !== 0 && result.exitCode !== ARCHITECTURE_FINDINGS_EXIT_CODE) {
          stopScheduling = true;
        }
      } catch (error) {
        completions[index] = { error };
        stopScheduling = true;
      }
      emitCompletedOutput();
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(workers, manifest.workspaces.length) }, () => runWorker()),
  );
  emitCompletedOutput();
  if (failure) {
    throw new Error(
      failure.message,
      failure.cause === undefined ? undefined : { cause: failure.cause },
    );
  }
  return hasFindings;
}

export function parseArchitectureWorkerCount(
  options: readonly string[],
  defaultWorkers = 1,
): number {
  let workers = defaultWorkers;
  let supplied = false;
  for (const option of options) {
    const match = /^--workers=(.*)$/u.exec(option);
    if (!match) throw new Error(`Unknown architecture option '${option}'.`);
    if (supplied) throw new Error("Architecture option '--workers' may be supplied only once.");
    const value = Number(match[1]);
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error(
        `Architecture worker count must be a positive integer; received '${match[1]}'.`,
      );
    }
    workers = value;
    supplied = true;
  }
  return workers;
}

async function main(): Promise<void> {
  const repositoryRoot = path.resolve(import.meta.dir, "../..");
  const command = Bun.argv[2] ?? "check";
  if (command !== "check") {
    throw new Error(
      `Unknown architecture command '${command}'. The permanent gate supports only 'check'; inventory and baseline generation were removed after migration.`,
    );
  }
  const workers = parseArchitectureWorkerCount(
    Bun.argv.slice(3),
    Math.min(Math.ceil(availableParallelism() / 2), MAX_DEFAULT_WORKERS),
  );
  await validateWorkspaceInventory(repositoryRoot);
  const compiler = new Compiler(repositoryRoot);
  try {
    const hasFindings = await analyzeArchitectureInWorkspaceProcesses(
      repositoryRoot,
      architectureManifest,
      createWorkspaceProcessRunner(compiler, architectureManifest, workers),
      { workers },
    );
    if (hasFindings) process.exitCode = 1;
  } finally {
    compiler.close();
  }
}

if (import.meta.main) await main();
