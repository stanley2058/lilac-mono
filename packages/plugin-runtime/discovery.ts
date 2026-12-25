import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { Result, type Result as ResultType } from "better-result";
import { z } from "zod";

import { ToolPluginDiscoveryError } from "./errors";
import {
  isPluginPanic,
  opaquePluginExceptionMessage,
  safePluginExceptionCause,
} from "./capabilities";

export type DiscoveredExternalToolPlugin = {
  type: "plugin";
  pluginId: string;
  pluginDir: string;
  packageJsonPath: string;
  entrypointPath: string;
  packageJsonMtimeMs: number;
  entrypointMtimeMs: number;
};

export type InvalidExternalToolPlugin = {
  type: "invalid";
  pluginId: string;
  pluginDir: string;
  packageJsonPath?: string;
  reason: string;
  packageJsonMtimeMs?: number;
};

export type ExternalToolPluginDiscovery = DiscoveredExternalToolPlugin | InvalidExternalToolPlugin;

const packageJsonSchema = z.object({
  lilac: z.object({
    plugin: z.string().trim().min(1),
  }),
});

export type PluginPackageJson = z.output<typeof packageJsonSchema>;

const errorCodeSchema = z.object({ code: z.string() });

export function opaquePluginDiscoveryExceptionMessage(cause: unknown): string {
  return opaquePluginExceptionMessage(cause);
}

export function decodePluginFilesystemErrorCode(value: unknown): string | undefined {
  return Result.try({
    try: () => errorCodeSchema.safeParse(value),
    catch: () => undefined,
  }).match({
    ok: (parsed) => (parsed.success ? parsed.data.code : undefined),
    err: () => undefined,
  });
}

function isMissingPluginPathCode(code: string | undefined): boolean {
  return code === "ENOENT" || code === "ENOTDIR";
}

function updateFreshnessHash(
  hash: ReturnType<typeof createHash>,
  value: string | number | null,
): void {
  const text = value === null ? "" : String(value);
  hash.update(String(Buffer.byteLength(text, "utf8")));
  hash.update(":");
  hash.update(text);
}

async function captureFileOperation<T>(params: {
  operation: "read_plugins" | "fingerprint_plugins";
  filePath: string;
  run: () => Promise<T>;
}): Promise<ResultType<T, ToolPluginDiscoveryError>> {
  const captured = await Result.tryPromise({
    try: params.run,
    catch: (cause) => ({ restoreCause: () => cause }),
  });
  if (captured.isErr()) {
    const cause = captured.error.restoreCause();
    if (isPluginPanic(cause)) throw cause;
    return Result.err(
      new ToolPluginDiscoveryError({
        operation: params.operation,
        path: params.filePath,
        code: decodePluginFilesystemErrorCode(cause),
        cause: safePluginExceptionCause(cause),
        message: `Failed to ${params.operation.replaceAll("_", " ")} at ${params.filePath}: ${opaquePluginDiscoveryExceptionMessage(cause)}`,
      }),
    );
  }
  return Result.ok(captured.value);
}

async function statMtimeMs(filePath: string): Promise<number> {
  const stat = await fs.stat(filePath);
  return stat.mtimeMs;
}

async function hashFile(filePath: string): Promise<string> {
  const raw = await fs.readFile(filePath);
  return Bun.hash(raw).toString(16);
}

/** An invalid plugin directory has to stay a failed status, so its unreadable manifest hashes to null. */
async function hashInvalidPluginPackageJson(filePath: string | undefined): Promise<string | null> {
  if (filePath === undefined) return null;
  const hashed = await captureFileOperation({
    operation: "fingerprint_plugins",
    filePath,
    run: () => hashFile(filePath),
  });
  return hashed.unwrapOr(null);
}

type DirectoryFingerprintEntry =
  | {
      readonly type: "dir";
      readonly path: string;
      readonly entries: readonly DirectoryFingerprintEntry[];
    }
  | {
      readonly type: "file";
      readonly path: string;
      readonly mtimeMs: number;
      readonly hash: string;
    }
  | { readonly type: "symlink"; readonly path: string; readonly target: string };

function updateDirectoryFreshnessHash(
  hash: ReturnType<typeof createHash>,
  entries: readonly DirectoryFingerprintEntry[],
): void {
  for (const entry of entries) {
    updateFreshnessHash(hash, entry.type);
    updateFreshnessHash(hash, entry.path);
    if (entry.type === "dir") updateDirectoryFreshnessHash(hash, entry.entries);
    else if (entry.type === "file") {
      updateFreshnessHash(hash, entry.mtimeMs);
      updateFreshnessHash(hash, entry.hash);
    } else updateFreshnessHash(hash, entry.target);
  }
}

async function buildDirectoryFingerprint(
  rootDir: string,
  currentDir = rootDir,
): Promise<readonly DirectoryFingerprintEntry[]> {
  const dirents = await fs.readdir(currentDir, { withFileTypes: true });
  const out: DirectoryFingerprintEntry[] = [];

  for (const dirent of [...dirents].sort((a, b) => a.name.localeCompare(b.name))) {
    if (dirent.name.includes(".lilac-")) continue;

    const entryPath = path.join(currentDir, dirent.name);
    const relativePath = path.relative(rootDir, entryPath);

    if (dirent.isDirectory()) {
      out.push({
        type: "dir",
        path: relativePath,
        entries: await buildDirectoryFingerprint(rootDir, entryPath),
      });
      continue;
    }

    if (dirent.isFile()) {
      out.push({
        type: "file",
        path: relativePath,
        mtimeMs: await statMtimeMs(entryPath),
        hash: await hashFile(entryPath),
      });
      continue;
    }

    if (dirent.isSymbolicLink()) {
      out.push({
        type: "symlink",
        path: relativePath,
        target: await fs.readlink(entryPath),
      });
    }
  }

  return out;
}

export function decodePluginPackageJsonText(raw: string): ResultType<PluginPackageJson, string> {
  const decoded = Result.try({
    try: () => JSON.parse(raw) as unknown,
    catch: (cause) => ({ cause }),
  });
  if (decoded.isErr()) {
    const { cause } = decoded.error;
    if (isPluginPanic(cause)) throw cause;
    return Result.err(
      `Failed to parse package.json: ${opaquePluginDiscoveryExceptionMessage(cause)}`,
    );
  }
  const parsed = packageJsonSchema.safeParse(decoded.value);
  if (parsed.success) return Result.ok(parsed.data);
  return Result.err(`Invalid package.json: ${parsed.error.message}`);
}

export function resolveExternalPluginsDir(dataDir: string): string {
  return path.join(dataDir, "plugins");
}

export async function discoverExternalToolPlugins(params: {
  dataDir: string;
}): Promise<ResultType<readonly ExternalToolPluginDiscovery[], ToolPluginDiscoveryError>> {
  const pluginsDir = resolveExternalPluginsDir(params.dataDir);
  const readPlugins = await captureFileOperation<Dirent[]>({
    operation: "read_plugins",
    filePath: pluginsDir,
    run: () => fs.readdir(pluginsDir, { withFileTypes: true }),
  });
  if (readPlugins.isErr()) {
    if (isMissingPluginPathCode(readPlugins.error.code)) {
      return Result.ok([]);
    }
    return Result.err(readPlugins.error);
  }
  const pluginDirents = readPlugins.value;

  const entries: ExternalToolPluginDiscovery[] = [];
  for (const dirent of [...pluginDirents].sort((a, b) => a.name.localeCompare(b.name))) {
    if (!dirent.isDirectory()) continue;

    const pluginId = dirent.name;
    const pluginDir = path.join(pluginsDir, pluginId);
    const packageJsonPath = path.join(pluginDir, "package.json");
    const packageStat = await captureFileOperation({
      operation: "fingerprint_plugins",
      filePath: packageJsonPath,
      run: () => statMtimeMs(packageJsonPath),
    });
    if (packageStat.isErr()) {
      entries.push({
        type: "invalid",
        pluginId,
        pluginDir,
        packageJsonPath,
        reason: isMissingPluginPathCode(packageStat.error.code)
          ? "missing package.json"
          : packageStat.error.message,
      });
      continue;
    }
    const packageMtime = packageStat.value;

    const packageText = await captureFileOperation({
      operation: "fingerprint_plugins",
      filePath: packageJsonPath,
      run: () => fs.readFile(packageJsonPath, "utf8"),
    });
    if (packageText.isErr()) {
      entries.push({
        type: "invalid",
        pluginId,
        pluginDir,
        packageJsonPath,
        packageJsonMtimeMs: packageMtime,
        reason: packageText.error.message,
      });
      continue;
    }
    const packageJson = decodePluginPackageJsonText(packageText.value);
    if (packageJson.isErr()) {
      entries.push({
        type: "invalid",
        pluginId,
        pluginDir,
        packageJsonPath,
        packageJsonMtimeMs: packageMtime,
        reason: packageJson.error,
      });
      continue;
    }

    const entrypointPath = path.resolve(pluginDir, packageJson.value.lilac.plugin);
    const entrypointStat = await captureFileOperation({
      operation: "fingerprint_plugins",
      filePath: entrypointPath,
      run: () => statMtimeMs(entrypointPath),
    });
    if (entrypointStat.isErr()) {
      entries.push({
        type: "invalid",
        pluginId,
        pluginDir,
        packageJsonPath,
        packageJsonMtimeMs: packageMtime,
        reason: `plugin entrypoint missing or unreadable: ${entrypointStat.error.message}`,
      });
      continue;
    }
    const entrypointMtime = entrypointStat.value;

    entries.push({
      type: "plugin",
      pluginId,
      pluginDir,
      packageJsonPath,
      entrypointPath,
      packageJsonMtimeMs: packageMtime,
      entrypointMtimeMs: entrypointMtime,
    });
  }

  return Result.ok(entries);
}

export async function buildExternalToolPluginFreshnessKey(params: {
  dataDir: string;
  configPath?: string;
}): Promise<ResultType<string, ToolPluginDiscoveryError>> {
  const discovered = await discoverExternalToolPlugins({ dataDir: params.dataDir });
  if (discovered.isErr()) return Result.err(discovered.error);
  const discoveredEntries = discovered.value;

  let configMtimeMs: number | null = null;
  if (params.configPath) {
    const configStat = await captureFileOperation({
      operation: "fingerprint_plugins",
      filePath: params.configPath,
      run: () => statMtimeMs(params.configPath!),
    });
    if (configStat.isErr()) {
      if (!isMissingPluginPathCode(configStat.error.code)) {
        return Result.err(configStat.error);
      }
    } else {
      configMtimeMs = configStat.value;
    }
  }

  const fingerprint = await captureFileOperation({
    operation: "fingerprint_plugins",
    filePath: resolveExternalPluginsDir(params.dataDir),
    run: async () => {
      const discoveredFingerprints = [];
      for (const entry of discoveredEntries) {
        if (entry.type === "plugin") {
          discoveredFingerprints.push({
            type: entry.type,
            pluginId: entry.pluginId,
            pluginDir: entry.pluginDir,
            fingerprint: await buildDirectoryFingerprint(entry.pluginDir),
          });
          continue;
        }
        discoveredFingerprints.push({
          type: entry.type,
          pluginId: entry.pluginId,
          packageJsonMtimeMs: entry.packageJsonMtimeMs ?? null,
          packageJsonHash: await hashInvalidPluginPackageJson(entry.packageJsonPath),
        });
      }

      return { configMtimeMs, discovered: discoveredFingerprints };
    },
  });
  if (fingerprint.isErr()) return Result.err(fingerprint.error);
  const hash = createHash("sha256");
  updateFreshnessHash(hash, fingerprint.value.configMtimeMs);
  for (const entry of fingerprint.value.discovered) {
    updateFreshnessHash(hash, entry.type);
    updateFreshnessHash(hash, entry.pluginId);
    if (entry.type === "plugin") {
      updateFreshnessHash(hash, entry.pluginDir);
      updateDirectoryFreshnessHash(hash, entry.fingerprint);
    } else {
      updateFreshnessHash(hash, entry.packageJsonMtimeMs);
      updateFreshnessHash(hash, entry.packageJsonHash);
    }
  }
  return Result.ok(hash.digest("hex"));
}
