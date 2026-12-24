import { readdir } from "node:fs/promises";
import path from "node:path";

import type { ArchitectureManifest } from "./manifest.ts";
import { architectureManifest } from "./manifest.ts";

const WORKSPACE_SCOPES = ["apps", "packages"] as const;
const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

export interface WorkspaceInventoryComparison {
  readonly duplicateManifestRoots: readonly string[];
  readonly missingManifestRoots: readonly string[];
  readonly unmanifestedRoots: readonly string[];
}

export function compareWorkspaceInventory(
  discoveredRoots: readonly string[],
  manifestRoots: readonly string[],
): WorkspaceInventoryComparison {
  const discovered = new Set(discoveredRoots);
  const manifest = new Set(manifestRoots);
  const seen = new Set<string>();
  const duplicateManifestRoots = manifestRoots.filter((root) => {
    if (seen.has(root)) return true;
    seen.add(root);
    return false;
  });

  return {
    duplicateManifestRoots: [...new Set(duplicateManifestRoots)].sort(),
    missingManifestRoots: [...manifest].filter((root) => !discovered.has(root)).sort(),
    unmanifestedRoots: [...discovered].filter((root) => !manifest.has(root)).sort(),
  };
}

export async function discoverWorkspaceRoots(repositoryRoot: string): Promise<readonly string[]> {
  const roots = await Promise.all(
    WORKSPACE_SCOPES.map(async (scope) => {
      const entries = await readdir(path.join(repositoryRoot, scope), { withFileTypes: true });
      const candidates = entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => `${scope}/${entry.name}`);
      const packageRoots = await Promise.all(
        candidates.map(async (root) =>
          (await Bun.file(path.join(repositoryRoot, root, "package.json")).exists())
            ? root
            : undefined,
        ),
      );
      return packageRoots.filter((root): root is string => root !== undefined);
    }),
  );
  return roots.flat().sort();
}

export function assertWorkspaceInventoryMatches(
  discoveredRoots: readonly string[],
  manifestRoots: readonly string[],
): void {
  const comparison = compareWorkspaceInventory(discoveredRoots, manifestRoots);
  const problems: string[] = [];
  if (comparison.unmanifestedRoots.length) {
    problems.push(
      `Unmanifested Bun workspaces: ${comparison.unmanifestedRoots.join(", ")}. Add them to scripts/architecture/manifest.ts before scanning.`,
    );
  }
  if (comparison.missingManifestRoots.length) {
    problems.push(
      `Manifest roots without an apps/* or packages/* package.json workspace: ${comparison.missingManifestRoots.join(", ")}. Remove or correct the stale manifest entries.`,
    );
  }
  if (comparison.duplicateManifestRoots.length) {
    problems.push(
      `Duplicate architecture manifest roots: ${comparison.duplicateManifestRoots.join(", ")}. Keep exactly one entry per workspace.`,
    );
  }
  if (problems.length) {
    throw new Error(`Architecture workspace inventory mismatch.\n${problems.join("\n")}`);
  }
}

export interface WorkspaceDependencies {
  readonly name: string;
  readonly dependencies: readonly string[];
}

/** A path of package names that ends where it starts. */
export function findWorkspaceCycle(
  workspaces: readonly WorkspaceDependencies[],
): readonly string[] | undefined {
  const dependenciesOf = new Map(workspaces.map(({ name, dependencies }) => [name, dependencies]));
  const acyclic = new Set<string>();
  function visit(name: string, path: readonly string[]): readonly string[] | undefined {
    if (acyclic.has(name)) return undefined;
    const start = path.indexOf(name);
    if (start !== -1) return [...path.slice(start), name];
    for (const dependency of dependenciesOf.get(name) ?? []) {
      const cycle = visit(dependency, [...path, name]);
      if (cycle) return cycle;
    }
    acyclic.add(name);
    return undefined;
  }
  for (const { name } of workspaces) {
    const cycle = visit(name, []);
    if (cycle) return cycle;
  }
  return undefined;
}

async function readWorkspaceDependencies(manifestFile: string): Promise<WorkspaceDependencies> {
  const manifest = await Bun.file(manifestFile).json();
  const dependencies = DEPENDENCY_FIELDS.flatMap((field) => Object.keys(manifest[field] ?? {}));
  return { name: manifest.name, dependencies };
}

async function assertNoWorkspaceCycle(
  repositoryRoot: string,
  roots: readonly string[],
): Promise<void> {
  const workspaces = await Promise.all(
    roots.map((root) => readWorkspaceDependencies(path.join(repositoryRoot, root, "package.json"))),
  );
  const cycle = findWorkspaceCycle(workspaces);
  if (!cycle) return;
  throw new Error(
    `Workspace dependency cycle: ${cycle.join(" -> ")}. Remove one of these dependencies, or move the shared code to a package that both import.`,
  );
}

export async function validateWorkspaceInventory(
  repositoryRoot: string,
  manifest: ArchitectureManifest = architectureManifest,
): Promise<void> {
  const discoveredRoots = await discoverWorkspaceRoots(repositoryRoot);
  assertWorkspaceInventoryMatches(
    discoveredRoots,
    manifest.workspaces.map((workspace) => workspace.root),
  );
  await assertNoWorkspaceCycle(repositoryRoot, discoveredRoots);
}
