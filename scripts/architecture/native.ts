import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import type {
  ApprovedExceptionAdapter,
  SymbolIdentity,
  WorkspaceArchitecture,
} from "./manifest.ts";
import { PERSISTED_CODEC_FIXTURE_CASES } from "./manifest.ts";
import { ARCHITECTURE_RULES, type ArchitectureDiagnostic } from "./model.ts";
import {
  CORE_FATAL_SIGNAL_IDENTITIES,
  CORE_REVIEWED_PANIC_IDENTITIES,
  PRECISE_EXCEPTION_IDENTITIES,
} from "./precise-exception-identities.ts";
import { PRODUCTION_FILE_EXCLUSIONS } from "./source-policy.ts";

const CRATE = path.join(import.meta.dir, "native");
const TARGET = path.join(CRATE, "target");
const BINARY = path.join(TARGET, "release/lilac-architecture");
const BUILT_FROM = `${BINARY}.built-from`;
// Bun matches nothing when one brace group holds both plain names and a path with `**`.
const CRATE_SOURCES = ["*.{toml,lock}", "src/**/*.rs"];
/** Findings of the last `check`. */
export const FINDINGS_CACHE = path.join(TARGET, "findings.json");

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

/** One workspace to judge, with the facts about other workspaces that its rules need. */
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

type CoreIdentity = readonly [module: string, exportName: string, ...details: unknown[]];

export interface AnalysisOptions {
  /** Checkers per workspace, in place of the number that suits its size. */
  readonly checkers?: number;
  /** Where the analyzer keeps findings, to reuse those whose inputs have not changed. */
  readonly cacheFile?: string;
  readonly coreSignalIdentities?: readonly CoreIdentity[];
  readonly coreReviewedPanicIdentities?: readonly CoreIdentity[];
  readonly coreFatalSignalIdentities?: readonly CoreIdentity[];
}

/** Builds the analyzer unless the binary on disk came from the current sources. */
export function buildAnalyzer(): void {
  const sources = sourcesDigest();
  if (readIfPresent(BUILT_FROM) === buildRecord(sources)) return;
  if (!Bun.which("cargo")) {
    throw new Error(
      "The architecture lint needs 'cargo' on PATH. Install Rust with rustup; scripts/architecture/native/rust-toolchain.toml selects the version.",
    );
  }
  const build = Bun.spawnSync({
    cmd: ["cargo", "build", "--release", "--locked", "--quiet", "--target-dir", TARGET],
    // The toolchain file applies to commands that run in its directory.
    cwd: CRATE,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (build.exitCode !== 0) throw new Error("The architecture analyzer did not build.");
  // A source that changed during the build no longer has the digest taken before it.
  writeFileSync(BUILT_FROM, buildRecord(sources));
}

export function sourcesDigest(crate = CRATE): string {
  const files = CRATE_SOURCES.flatMap((pattern) => [...new Bun.Glob(pattern).scanSync(crate)]);
  const hash = new Bun.CryptoHasher("sha256");
  for (const file of files.toSorted()) {
    hash
      .update(`${file}\0`)
      .update(readFileSync(path.join(crate, file)))
      .update("\0");
  }
  return hash.digest("hex");
}

/** Names the sources and the binary, so that a replaced binary does not pass for their build. */
function buildRecord(sources: string): string {
  const binary = statSync(BINARY, { bigint: true, throwIfNoEntry: false });
  return `${sources} ${binary?.ino}:${binary?.mtimeNs}:${binary?.size}`;
}

function readIfPresent(file: string): string | undefined {
  return existsSync(file) ? readFileSync(file, "utf8") : undefined;
}

/** Judges the workspaces in one process and answers in their order. Uses the analyzer as built. */
export async function analyzeWorkspaces(
  repositoryRoot: string,
  analyses: readonly WorkspaceAnalysis[],
  options: AnalysisOptions = {},
): Promise<readonly WorkspaceOutcome[]> {
  const analyzer = Bun.spawn({
    cmd: [BINARY],
    stdin: encodeRequest(repositoryRoot, analyses, options),
    stdout: "pipe",
    stderr: "inherit",
  });
  const [output, exitCode] = await Promise.all([
    new Response(analyzer.stdout).text(),
    analyzer.exited,
  ]);
  if (exitCode !== 0) throw analyzerStopped(analyzer);
  return decodeOutcomes(output, analyses.length);
}

/** Like `analyzeWorkspaces`, but does not wait while the analyzer saves its findings and exits. */
export async function analyzeWorkspacesUntilOutput(
  repositoryRoot: string,
  analyses: readonly WorkspaceAnalysis[],
  options: AnalysisOptions = {},
): Promise<readonly WorkspaceOutcome[]> {
  const request = encodeRequest(repositoryRoot, analyses, options);
  return readOutcomes(startAnalyzer(request), analyses.length);
}

function startAnalyzer(request: Buffer) {
  return Bun.spawn({ cmd: [BINARY], stdin: request, stdout: "pipe", stderr: "pipe" });
}

async function readOutcomes(
  analyzer: ReturnType<typeof startAnalyzer>,
  expected: number,
): Promise<readonly WorkspaceOutcome[]> {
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
  return decodeOutcomes(output, expected);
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
): Buffer {
  const request = {
    repositoryRoot,
    checkers: options.checkers,
    cacheFile: options.cacheFile,
    policy: {
      architectureRules: ARCHITECTURE_RULES,
      productionFileExclusions: PRODUCTION_FILE_EXCLUSIONS.map(({ pattern }) => pattern),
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
  };
  return Buffer.from(JSON.stringify(request));
}

/** Output that a crash cut short does not parse. */
function decodeOutcomes(output: string, expected: number): readonly WorkspaceOutcome[] {
  const outcomes: readonly WorkspaceOutcome[] = JSON.parse(output);
  if (outcomes.length !== expected) {
    throw new Error(
      `The architecture analyzer judged ${outcomes.length} of ${expected} workspaces.`,
    );
  }
  return outcomes;
}

function identityPairs(
  identities: readonly CoreIdentity[],
): readonly (readonly [module: string, exportName: string])[] {
  return identities.map(([module, exportName]) => [module, exportName]);
}
