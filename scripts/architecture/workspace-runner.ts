import path from "node:path";

import { analyzeWorkspace, type FilePartition, indexResultBoundaries } from "./analyzer.ts";
import { Compiler } from "./compiler.ts";
import type { ArchitectureManifest, WorkspaceArchitecture } from "./manifest.ts";
import { architectureManifest } from "./manifest.ts";
import { openWorkspaceProgram, validateWorkspaceProgram } from "./program.ts";
import {
  type ArchitectureAnalysisContext,
  analyzeArchitectureWorkspace,
  createArchitectureAnalysisContext,
  printDiagnostic,
} from "./runner.ts";
import {
  ARCHITECTURE_FINDINGS_EXIT_CODE,
  ARCHITECTURE_WORKSPACE_FIXTURE_ENV,
  ARCHITECTURE_WORKSPACE_FIXTURE_VALUE,
  parsePartitionOption,
  type PartitionInstruction,
  type PartitionReport,
} from "./workspace-runner-protocol.ts";
import { WorkspaceAnalysisCache } from "./workspace-analysis-cache.ts";

async function selectedManifest(): Promise<ArchitectureManifest> {
  const fixture = process.env[ARCHITECTURE_WORKSPACE_FIXTURE_ENV];
  if (fixture === undefined) return architectureManifest;
  if (fixture !== ARCHITECTURE_WORKSPACE_FIXTURE_VALUE) {
    throw new Error(`Unsupported architecture workspace fixture '${fixture}'.`);
  }
  const fixtureModule = await import("./fixtures/workspace-runner/manifest.ts");
  return fixtureModule.workspaceRunnerFixtureManifest;
}

/** Resolves once the report is written, since a large one is lost if the process exits earlier. */
function send(report: PartitionReport): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!process.send) throw new Error("An architecture partition needs a parent process.");
    process.send(report, undefined, undefined, (error) => (error ? reject(error) : resolve()));
  });
}

async function analyzePartition(
  repositoryRoot: string,
  workspace: WorkspaceArchitecture,
  context: ArchitectureAnalysisContext,
  partition: FilePartition,
): Promise<void> {
  const instruction = new Promise<PartitionInstruction>((resolve) => {
    process.once("message", resolve);
  });
  const compiler = new Compiler(repositoryRoot);
  try {
    const loaded = openWorkspaceProgram(repositoryRoot, workspace, compiler);
    // Every partition sees the same program, so one of them vouches for it.
    if (partition.start === 0) validateWorkspaceProgram(workspace, loaded);
    await send({
      kind: "boundaries",
      boundaries: indexResultBoundaries(
        workspace,
        loaded.root,
        loaded.program,
        context.packageRoots,
        partition,
      ),
    });
    const { boundaries } = await instruction;
    await send({
      kind: "findings",
      findings: analyzeWorkspace(
        workspace,
        loaded.root,
        loaded.program,
        context.packageRoots,
        context.activeEventDeliveryApiPackages,
        context.activePersistenceInfrastructure,
        context.approvedExceptionAdapters,
        partition,
        boundaries,
      ),
    });
  } finally {
    compiler.close();
    process.disconnect?.();
  }
}

async function main(): Promise<void> {
  const repositoryRoot = path.resolve(import.meta.dir, "../..");
  const workspaceRoot = Bun.argv[2];
  const manifest = await selectedManifest();
  const workspace = manifest.workspaces.find((candidate) => candidate.root === workspaceRoot);
  if (!workspace) {
    throw new Error(`Unknown architecture workspace '${workspaceRoot ?? "<missing>"}'.`);
  }

  const context = createArchitectureAnalysisContext(repositoryRoot, manifest);
  const partition = Bun.argv[3];
  if (partition !== undefined) {
    await analyzePartition(repositoryRoot, workspace, context, parsePartitionOption(partition));
    return;
  }
  const cache = new WorkspaceAnalysisCache(repositoryRoot);
  const findings = analyzeArchitectureWorkspace(
    repositoryRoot,
    workspace,
    context,
    undefined,
    cache,
  );
  for (const diagnostic of findings) printDiagnostic(diagnostic);
  if (findings.length > 0) process.exitCode = ARCHITECTURE_FINDINGS_EXIT_CODE;
}

if (import.meta.main) await main();
