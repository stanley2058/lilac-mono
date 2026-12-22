import path from "node:path";

import { ANALYZER_BINARY, ANALYZER_TARGET } from "./build.ts";
import type {
  ApprovedExceptionAdapter,
  BlobStorageArchitecturePolicy,
  SymbolIdentity,
  WorkspaceArchitecture,
} from "./manifest.ts";
import { BLOB_STORAGE_ARCHITECTURE_POLICY, PERSISTED_CODEC_FIXTURE_CASES } from "./manifest.ts";
import { ARCHITECTURE_RULES, type ArchitectureDiagnostic } from "./model.ts";
import {
  CORE_FATAL_SIGNAL_IDENTITIES,
  CORE_REVIEWED_PANIC_IDENTITIES,
  PRECISE_EXCEPTION_IDENTITIES,
} from "./precise-exception-identities.ts";
import {
  CANONICAL_RECORD_GUARDS,
  PRODUCTION_FILE_EXCLUSIONS,
  TEST_FILES,
} from "./source-policy.ts";

export const FINDINGS_CACHE = path.join(ANALYZER_TARGET, "findings.json");

export interface WorkspacePackageRoot {
  readonly packageName: string;
  readonly root: string;
}

interface PackageIdentity {
  readonly packageName: string;
  readonly identity: SymbolIdentity;
}

export interface ActivePersistenceInfrastructure {
  readonly persistedCodecs: readonly PackageIdentity[];
  readonly sqliteTransactionAdapters: readonly PackageIdentity[];
  readonly scanAllProductionModules: boolean;
}

export interface WorkspaceAnalysis {
  readonly workspace: WorkspaceArchitecture;
  readonly packageRoots: readonly WorkspacePackageRoot[];
  readonly eventDeliveryApiPackages: readonly string[];
  readonly persistence: ActivePersistenceInfrastructure;
  readonly approvedExceptionAdapters: readonly ApprovedExceptionAdapter[];
}

export type WorkspaceOutcome =
  | { readonly findings: readonly ArchitectureDiagnostic[] }
  | { readonly error: string };

export interface SyntaxFinding {
  readonly rule: string;
  readonly kind: string;
  readonly symbol: string;
  readonly message: string;
  /** Relative to the repository. */
  readonly file: string;
  readonly line: number;
  readonly column: number;
}

export interface SyntaxScan {
  readonly workspaces: readonly WorkspaceArchitecture[];
  readonly blobStorage?: BlobStorageArchitecturePolicy;
}

export type SyntaxOutcome =
  | { readonly findings: readonly SyntaxFinding[] }
  | { readonly error: string };

interface AnalyzerResponse {
  readonly outcomes: readonly WorkspaceOutcome[];
  readonly syntax: SyntaxOutcome | null;
}

type CoreIdentity = readonly [module: string, exportName: string, ...details: unknown[]];

export interface AnalysisOptions {
  /** Checkers per workspace, in place of the number that suits its size. */
  readonly checkers?: number;
  readonly cacheFile?: string;
  readonly coreSignalIdentities?: readonly CoreIdentity[];
  readonly coreReviewedPanicIdentities?: readonly CoreIdentity[];
  readonly coreFatalSignalIdentities?: readonly CoreIdentity[];
}

/** Answers in the order of the workspaces. Uses the analyzer as built. */
export async function analyzeWorkspaces(
  repositoryRoot: string,
  analyses: readonly WorkspaceAnalysis[],
  options: AnalysisOptions = {},
): Promise<readonly WorkspaceOutcome[]> {
  const analyzer = Bun.spawn({
    cmd: [ANALYZER_BINARY],
    stdin: encodeRequest(repositoryRoot, analyses, options),
    stdout: "pipe",
    stderr: "inherit",
  });
  const [output, exitCode] = await Promise.all([
    new Response(analyzer.stdout).text(),
    analyzer.exited,
  ]);
  if (exitCode !== 0) throw analyzerStopped(analyzer);
  return decodeResponse(output, analyses.length).outcomes;
}

/** Judges the workspaces and scans for the syntax rules. */
export async function analyzeRepository(
  repositoryRoot: string,
  analyses: readonly WorkspaceAnalysis[],
  scan: SyntaxScan,
  options: AnalysisOptions = {},
): Promise<{ readonly outcomes: readonly WorkspaceOutcome[]; readonly syntax: SyntaxOutcome }> {
  const request = encodeRequest(repositoryRoot, analyses, options, scan);
  const { outcomes, syntax } = await readResponse(startAnalyzer(request), analyses.length);
  if (!syntax) throw new Error("The architecture analyzer did not scan for the syntax rules.");
  return { outcomes, syntax };
}

function startAnalyzer(request: Buffer) {
  return Bun.spawn({ cmd: [ANALYZER_BINARY], stdin: request, stdout: "pipe", stderr: "pipe" });
}

/** Does not wait while the analyzer saves its findings and exits. */
async function readResponse(
  analyzer: ReturnType<typeof startAnalyzer>,
  expected: number,
): Promise<AnalyzerResponse> {
  const [output, errors] = await Promise.all([
    new Response(analyzer.stdout).text(),
    new Response(analyzer.stderr).text(),
  ]);
  if (errors) process.stderr.write(errors);
  if (!output) {
    await analyzer.exited;
    throw analyzerStopped(analyzer);
  }
  // The output is complete. The process saves its findings and frees its memory.
  analyzer.unref();
  return decodeResponse(output, expected);
}

function analyzerStopped({
  exitCode,
  signalCode,
}: {
  readonly exitCode: number | null;
  readonly signalCode?: string | number | null;
}): Error {
  return new Error(
    `The architecture analyzer stopped with ${signalCode ?? `exit code ${exitCode}`}.`,
  );
}

function encodeRequest(
  repositoryRoot: string,
  analyses: readonly WorkspaceAnalysis[],
  options: AnalysisOptions,
  scan?: SyntaxScan,
): Buffer {
  const productionFileExclusions = PRODUCTION_FILE_EXCLUSIONS.map(({ pattern }) => pattern);
  const request = {
    repositoryRoot,
    checkers: options.checkers,
    cacheFile: options.cacheFile,
    policy: {
      architectureRules: ARCHITECTURE_RULES,
      productionFileExclusions,
      persistedCodecFixtureCases: PERSISTED_CODEC_FIXTURE_CASES,
      coreSignalIdentities: identityPairs(
        options.coreSignalIdentities ?? PRECISE_EXCEPTION_IDENTITIES["apps/core"],
      ),
      coreReviewedPanicIdentities: identityPairs(
        options.coreReviewedPanicIdentities ?? CORE_REVIEWED_PANIC_IDENTITIES,
      ),
      coreFatalSignalIdentities: identityPairs(
        options.coreFatalSignalIdentities ?? CORE_FATAL_SIGNAL_IDENTITIES,
      ),
    },
    analyses,
    syntax: scan && {
      workspaces: scan.workspaces,
      blobStorage: scan.blobStorage ?? BLOB_STORAGE_ARCHITECTURE_POLICY,
      canonicalRecordGuards: CANONICAL_RECORD_GUARDS,
      productionFileExclusions,
      testFiles: TEST_FILES,
    },
  };
  return Buffer.from(JSON.stringify(request));
}

/** Output that a crash cut short does not parse. */
function decodeResponse(output: string, expected: number): AnalyzerResponse {
  const response: AnalyzerResponse = JSON.parse(output);
  const judged = response.outcomes.length;
  if (judged !== expected) {
    throw new Error(`The architecture analyzer judged ${judged} of ${expected} workspaces.`);
  }
  return response;
}

function identityPairs(
  identities: readonly CoreIdentity[],
): readonly (readonly [module: string, exportName: string])[] {
  return identities.map(([module, exportName]) => [module, exportName]);
}
