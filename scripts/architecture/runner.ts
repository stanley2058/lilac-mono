import path from "node:path";

import { buildAnalyzer } from "./build.ts";
import type { ArchitectureManifest } from "./manifest.ts";
import {
  APPROVED_EXCEPTION_ADAPTER_CATALOG,
  architectureManifest,
  assertArchitectureManifestIntegrity,
} from "./manifest.ts";
import type { ArchitectureDiagnostic } from "./model.ts";
import {
  type AnalysisOptions,
  analyzeRepository,
  FINDINGS_CACHE,
  type SyntaxFinding,
  type SyntaxOutcome,
  type WorkspaceAnalysis,
  type WorkspaceOutcome,
} from "./native.ts";
import { validateWorkspaceInventory } from "./workspace-inventory.ts";

export function planWorkspaceAnalyses(
  repositoryRoot: string,
  manifest: ArchitectureManifest,
): readonly WorkspaceAnalysis[] {
  const { workspaces } = manifest;
  const shared = {
    packageRoots: workspaces.map((workspace) => ({
      packageName: workspace.packageName,
      root: path.resolve(repositoryRoot, workspace.root),
    })),
    eventDeliveryApiPackages: [
      ...new Set([
        ...workspaces
          .filter((workspace) => workspace.eventDeliveryApis.length > 0)
          .map((workspace) => workspace.packageName),
        ...workspaces.flatMap((workspace) =>
          workspace.eventDeliveryConsumers.map((registration) => registration.apiPackage),
        ),
      ]),
    ],
    persistence: {
      persistedCodecs: workspaces.flatMap(({ packageName, persistedCodecs }) =>
        persistedCodecs.map(({ identity }) => ({ packageName, identity })),
      ),
      sqliteTransactionAdapters: workspaces.flatMap(({ packageName, sqliteTransactionAdapters }) =>
        sqliteTransactionAdapters.map(({ identity }) => ({ packageName, identity })),
      ),
      scanAllProductionModules: true,
    },
    approvedExceptionAdapters:
      manifest.approvedExceptionAdapters ?? APPROVED_EXCEPTION_ADAPTER_CATALOG,
    signalHosts: workspaces.flatMap(({ packageName, exceptionAdapters }) =>
      exceptionAdapters
        .filter(({ direction }) => direction === "signal-host")
        .map(({ identity }) => ({ packageName, identity })),
    ),
  };
  return workspaces.map((workspace) => ({ workspace, ...shared }));
}

function formatDiagnostic(diagnostic: ArchitectureDiagnostic): string {
  const location = diagnostic.location
    ? `${diagnostic.workspace}/${diagnostic.location.file}:${diagnostic.location.line}:${diagnostic.location.column}`
    : diagnostic.workspace;
  return `${location} ${diagnostic.severity} ${diagnostic.rule}: ${diagnostic.message} ${diagnostic.suggestion} [${diagnostic.fingerprint}]`;
}

export function formatSyntaxFinding(finding: SyntaxFinding): string {
  const { file, line, column, rule, symbol, kind, message } = finding;
  return `${file}:${line}:${column} error ${rule} [${symbol}/${kind}] ${message}`;
}

/** Fails if a workspace could not be judged or the scan could not finish. */
export function reportOutcomes(
  manifest: ArchitectureManifest,
  outcomes: readonly WorkspaceOutcome[],
  syntax: SyntaxOutcome,
  write: (line: string) => void,
): boolean {
  const findings = outcomes.flatMap((outcome) => ("findings" in outcome ? outcome.findings : []));
  const syntaxFindings = "findings" in syntax ? syntax.findings : [];
  for (const finding of findings) write(formatDiagnostic(finding));
  for (const finding of syntaxFindings) write(formatSyntaxFinding(finding));
  const failures = outcomes.flatMap((outcome, index) =>
    "error" in outcome
      ? [`Architecture analysis of ${manifest.workspaces[index]?.name} failed: ${outcome.error}`]
      : [],
  );
  if ("error" in syntax) failures.push(`The syntax scan failed: ${syntax.error}`);
  if (failures.length > 0) throw new Error(failures.join("\n"));
  return findings.length + syntaxFindings.length > 0;
}

/** Whether the manifest's workspaces break a rule. */
export async function checkArchitecture(
  repositoryRoot: string,
  manifest: ArchitectureManifest,
  write: (line: string) => void,
  options: Pick<AnalysisOptions, "cacheFile"> = {},
): Promise<boolean> {
  assertArchitectureManifestIntegrity(manifest);
  buildAnalyzer();
  const { outcomes, syntax } = await analyzeRepository(
    repositoryRoot,
    planWorkspaceAnalyses(repositoryRoot, manifest),
    { workspaces: manifest.workspaces },
    options,
  );
  return reportOutcomes(manifest, outcomes, syntax, write);
}

async function main(): Promise<void> {
  const repositoryRoot = path.resolve(import.meta.dir, "../..");
  const [command = "check", ...options] = Bun.argv.slice(2);
  if (command !== "check") {
    throw new Error(
      `Unknown architecture command '${command}'. The permanent gate supports only 'check'; inventory and baseline generation were removed after migration.`,
    );
  }
  if (options.length > 0) throw new Error(`Unknown architecture option '${options[0]}'.`);
  await validateWorkspaceInventory(repositoryRoot);
  const hasFindings = await checkArchitecture(
    repositoryRoot,
    architectureManifest,
    (line) => console.error(line),
    { cacheFile: FINDINGS_CACHE },
  );
  if (hasFindings) process.exitCode = 1;
}

if (import.meta.main) await main();
