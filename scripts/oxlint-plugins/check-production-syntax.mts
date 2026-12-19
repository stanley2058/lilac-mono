import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { architectureManifest, type ArchitectureManifest } from "../architecture/manifest.ts";
import { validateWorkspaceInventory } from "../architecture/workspace-inventory.ts";
import {
  findBlobStorageSeamViolations,
  findBlobStorageSeamViolationsInSourceFile,
  findDirectSqliteTransactionViolations,
  findDirectSqliteTransactionViolationsInSourceFile,
  findElseAfterTerminalViolations,
  findElseAfterTerminalViolationsInSourceFile,
  findExceptionFlowViolations,
  findExceptionFlowViolationsInSourceFile,
  findInlineAsyncResultCallbackViolations,
  findInlineAsyncResultCallbackViolationsInSourceFile,
  findLocalRecordGuardViolations,
  findPresentationDecoderImportViolations,
  findPresentationDecoderImportViolationsInSourceFile,
  findPreferSwitchTrueChainViolations,
  findPreferSwitchTrueChainViolationsInSourceFile,
  findRedundantBranchViolations,
  findRedundantBranchViolationsInSourceFile,
  findStoreInlineDecodingViolations,
  findStoreInlineDecodingViolationsInSourceFile,
} from "./production-syntax.mts";
import {
  lintedFiles,
  lintWithPlugin,
  pluginRuleSelector,
  readOxlintConfig,
} from "./run-oxlint.mts";
import { ACTIVE_SYNTAX_RULES, type ActiveSyntaxRule, SYNTACTIC_POLICY } from "./syntax-policy.mts";
import {
  createProductionFileExclusionMatcher,
  normalizeFilePath,
  parseSyntaxSource,
  type SyntacticFinding,
} from "./syntax-rule-utils.mts";
import { findTestWaitViolations } from "./test-waits.mts";

export interface SyntaxFinding {
  readonly workspace: string;
  readonly module: string;
  readonly symbol: string;
  readonly kind: string;
  readonly digest: string;
  readonly rule: ActiveSyntaxRule;
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

const ACTIVE_EXTENSION = /\.(?:[cm]?[jt]sx?)$/u;
const REPOSITORY_ROOT = join(import.meta.dir, "../..");

/** What each rule of the Oxlint plugin looks for. */
export const PLUGIN_RULE_FINDERS: Readonly<
  Record<string, (sourceText: string, filePath: string) => readonly unknown[]>
> = {
  "lilac/blob-storage-seam": findBlobStorageSeamViolations,
  "lilac/no-direct-sqlite-transaction": findDirectSqliteTransactionViolations,
  "lilac/no-else-after-terminal": findElseAfterTerminalViolations,
  "lilac/no-exception-flow": findExceptionFlowViolations,
  "lilac/no-fixed-test-wait": findTestWaitViolations,
  "lilac/no-inline-async-result-callback": findInlineAsyncResultCallbackViolations,
  "lilac/no-local-is-record": findLocalRecordGuardViolations,
  "lilac/no-presentation-decoder-import": findPresentationDecoderImportViolations,
  "lilac/no-redundant-branch": findRedundantBranchViolations,
  "lilac/no-store-inline-decoding": findStoreInlineDecodingViolations,
  "lilac/prefer-switch-true-chain": findPreferSwitchTrueChainViolations,
};

const isExcludedFromStandaloneScan = createProductionFileExclusionMatcher(
  SYNTACTIC_POLICY.productionExclusions,
);

interface ProductionFile {
  readonly filePath: string;
  readonly physicalPath: string;
}

async function productionFiles(
  physicalDirectory: string,
  logicalDirectory: string,
): Promise<ProductionFile[]> {
  const entries = await readdir(physicalDirectory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const physicalPath = join(physicalDirectory, entry.name);
      const filePath = normalizeFilePath(join(logicalDirectory, entry.name));
      if (isExcludedFromStandaloneScan(filePath)) return [];
      if (entry.isDirectory()) return productionFiles(physicalPath, filePath);
      return entry.isFile() && ACTIVE_EXTENSION.test(filePath) ? [{ filePath, physicalPath }] : [];
    }),
  );
  return nested.flat();
}

function toSyntaxFindings<Kind extends string>(
  rule: ActiveSyntaxRule,
  findings: readonly SyntacticFinding<Kind>[],
): SyntaxFinding[] {
  return findings.map((finding) => ({ ...finding, rule }));
}

type ScannedFile = ProductionFile & { readonly scope: "workspace" | "scripts" };

async function scannedFiles(
  manifest: ArchitectureManifest,
  rootDirectory: string,
): Promise<ScannedFile[]> {
  const roots = [
    ...manifest.workspaces.map(({ root }) => ({ root, scope: "workspace" as const })),
    ...(existsSync(join(rootDirectory, "scripts"))
      ? [{ root: "scripts", scope: "scripts" as const }]
      : []),
  ];
  const files = await Promise.all(
    roots.map(async ({ root, scope }) =>
      (await productionFiles(join(rootDirectory, root), root))
        .sort((left, right) => left.filePath.localeCompare(right.filePath))
        .map((file) => ({ ...file, scope })),
    ),
  );
  return files.flat();
}

function scanFile(
  sourceText: string,
  { filePath, scope }: ScannedFile,
  manifest: ArchitectureManifest,
): SyntaxFinding[] {
  const sourceFile = parseSyntaxSource(sourceText, filePath);
  const blobStorageFindings = toSyntaxFindings(
    "lilac/blob-storage-seam",
    findBlobStorageSeamViolationsInSourceFile(sourceFile, filePath, manifest),
  );
  if (scope === "scripts") return blobStorageFindings;
  return [
    ...blobStorageFindings,
    ...toSyntaxFindings(
      "lilac/no-else-after-terminal",
      findElseAfterTerminalViolationsInSourceFile(sourceFile, filePath),
    ),
    ...toSyntaxFindings(
      "lilac/no-exception-flow",
      findExceptionFlowViolationsInSourceFile(sourceFile, filePath, manifest),
    ),
    ...toSyntaxFindings(
      "lilac/no-inline-async-result-callback",
      findInlineAsyncResultCallbackViolationsInSourceFile(sourceFile, filePath),
    ),
    ...toSyntaxFindings(
      "lilac/no-presentation-decoder-import",
      findPresentationDecoderImportViolationsInSourceFile(sourceFile, filePath, manifest),
    ),
    ...toSyntaxFindings(
      "lilac/no-redundant-branch",
      findRedundantBranchViolationsInSourceFile(sourceFile, filePath),
    ),
    ...toSyntaxFindings(
      "lilac/no-store-inline-decoding",
      findStoreInlineDecodingViolationsInSourceFile(sourceFile, filePath, manifest),
    ),
    ...toSyntaxFindings(
      "lilac/no-direct-sqlite-transaction",
      findDirectSqliteTransactionViolationsInSourceFile(sourceFile, filePath, manifest),
    ),
    ...toSyntaxFindings(
      "lilac/prefer-switch-true-chain",
      findPreferSwitchTrueChainViolationsInSourceFile(sourceFile, filePath),
    ),
  ];
}

export async function scanSyntaxFindings(
  manifest: ArchitectureManifest = architectureManifest,
  rootDirectory = REPOSITORY_ROOT,
): Promise<SyntaxFinding[]> {
  const findings: SyntaxFinding[] = [];
  for (const file of await scannedFiles(manifest, rootDirectory)) {
    findings.push(...scanFile(await readFile(file.physicalPath, "utf8"), file, manifest));
  }
  return findings;
}

function breaksPluginRule(sourceText: string, filePath: string, rules: readonly string[]): boolean {
  return rules.some((rule) => {
    const find = PLUGIN_RULE_FINDERS[rule];
    if (!find) throw new Error(`${rule} has no entry in PLUGIN_RULE_FINDERS`);
    return find(sourceText, filePath).length > 0;
  });
}

const isActiveSyntaxRule = (rule: string): boolean =>
  ACTIVE_SYNTAX_RULES.some((active) => active === rule);

/**
 * Finds what `scanSyntaxFindings` does, and the files that break a plugin rule `.oxlintrc.json` turns on
 * for them, in one parse per file. Disable comments still apply to the latter.
 */
export async function scanRepository(
  manifest: ArchitectureManifest = architectureManifest,
  rootDirectory = REPOSITORY_ROOT,
): Promise<{ readonly findings: SyntaxFinding[]; readonly pluginFiles: string[] }> {
  const [production, linted, config] = await Promise.all([
    scannedFiles(manifest, rootDirectory),
    lintedFiles(rootDirectory),
    readOxlintConfig(rootDirectory),
  ]);
  const selectRules = pluginRuleSelector(config);
  const pluginRules = new Map(linted.map((file) => [normalizeFilePath(file), selectRules(file)]));
  const findings: SyntaxFinding[] = [];
  const pluginFiles: string[] = [];
  for (const file of production) {
    const sourceText = await readFile(file.physicalPath, "utf8");
    const fileFindings = scanFile(sourceText, file, manifest);
    findings.push(...fileFindings);
    const rules = pluginRules.get(file.filePath) ?? [];
    pluginRules.delete(file.filePath);
    // The scan of a workspace file covers the active rules already.
    const unchecked =
      file.scope === "workspace" ? rules.filter((rule) => !isActiveSyntaxRule(rule)) : rules;
    if (
      fileFindings.some(({ rule }) => rules.includes(rule)) ||
      breaksPluginRule(sourceText, file.filePath, unchecked)
    ) {
      pluginFiles.push(file.filePath);
    }
  }
  for (const [filePath, rules] of pluginRules) {
    if (rules.length === 0) continue;
    const sourceText = await readFile(join(rootDirectory, filePath), "utf8");
    if (breaksPluginRule(sourceText, filePath, rules)) pluginFiles.push(filePath);
  }
  return { findings, pluginFiles };
}

export function formatSyntaxDiagnostic(finding: SyntaxFinding): string {
  const location = `${finding.workspace}/${finding.module}:${finding.line}:${finding.column}`;
  return `${location} error ${finding.rule} [${finding.symbol}/${finding.kind}] ${finding.message} [digest=${finding.digest}]`;
}

async function main(): Promise<void> {
  await validateWorkspaceInventory(REPOSITORY_ROOT);
  const { findings, pluginFiles } = await scanRepository();
  for (const finding of findings) console.error(formatSyntaxDiagnostic(finding));
  console.log(`syntax gate: ${findings.length} errors`);
  if (findings.length > 0) process.exitCode = 1;
  if (pluginFiles.length === 0) return;
  const { output, exitCode } = await lintWithPlugin(REPOSITORY_ROOT, pluginFiles);
  console.log(`Oxlint plugin:\n${output}`);
  if (exitCode !== 0) process.exitCode = 1;
}

if (import.meta.main) await main();
