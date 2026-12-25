import { captureError } from "@stanley2058/lilac-utils/error-capture";
import * as fs from "node:fs/promises";
import path from "node:path";

import { Result, TaggedError, type Result as ResultType } from "better-result";
import { z } from "zod";

import {
  createEmptyMcpConfig,
  MCP_CONFIG_FILE_NAME,
  type UniversalMcpConfig,
} from "./config-types";
import { parseMcpConfigYaml } from "./config";
import { opaqueErrorMessage, rethrowPanic } from "@stanley2058/lilac-utils/mcp-error-format";

const errorCodeSchema = z.object({ code: z.string() });
const mutationQueues = new Map<string, Promise<void>>();

export class McpConfigError extends TaggedError("McpConfigError")<{
  readonly configPath: string;
  readonly issues: readonly string[];
  readonly cause?: unknown;
  readonly message: string;
}> {
  constructor(options: {
    readonly configPath: string;
    readonly issues: readonly string[];
    readonly cause?: unknown;
  }) {
    super({
      ...options,
      message: `Invalid MCP configuration at ${options.configPath}:\n${options.issues
        .map((issue) => `  - ${issue}`)
        .join("\n")}`,
    });
  }
}

export type McpConfigFileSnapshot = {
  readonly configPath: string;
  readonly exists: boolean;
  readonly config: UniversalMcpConfig;
};

export type McpConfigFileResult = ResultType<McpConfigFileSnapshot, McpConfigError>;

function isMissingFileError(error: unknown): boolean {
  const parsed = errorCodeSchema.safeParse(error);
  return parsed.success && (parsed.data.code === "ENOENT" || parsed.data.code === "ENOTDIR");
}

export function withMcpConfigMutationLock<T, E>(
  configPath: string,
  operation: () => Promise<ResultType<T, E>>,
): Promise<ResultType<T, E>> {
  const previous = mutationQueues.get(configPath) ?? Promise.resolve();
  const result = previous.then(operation);
  const observed = Result.tryPromise({
    try: () => result,
    catch: () => new Error("MCP configuration mutation queue operation rejected"),
  });
  const settled = observed.then(() => undefined);
  mutationQueues.set(configPath, settled);

  return result.finally(() => {
    if (mutationQueues.get(configPath) === settled) mutationQueues.delete(configPath);
  });
}

export function resolveMcpConfigPath(options: { dataDir: string }): string {
  return path.join(options.dataDir, MCP_CONFIG_FILE_NAME);
}

export async function readMcpConfigFile(configPath: string): Promise<McpConfigFileResult> {
  let source!: string;
  {
    const readConfig = await Result.tryPromise({
      try: async () => {
        source = await fs.readFile(configPath, "utf8");

        return { status: "fallthrough" } as const;
      },
      catch: captureError,
    });
    if (readConfig.isErr()) {
      const cause = readConfig.error.cause;
      rethrowPanic(cause);
      if (isMissingFileError(cause)) {
        return Result.ok({ configPath, exists: false, config: createEmptyMcpConfig() });
      }
      return Result.err(
        new McpConfigError({
          configPath,
          issues: [`<root>: failed to read file: ${opaqueErrorMessage(cause)}`],
          cause,
        }),
      );
    }
  }

  const parsed = parseMcpConfigYaml(source);
  if (!parsed.ok) return Result.err(new McpConfigError({ configPath, issues: parsed.issues }));
  return Result.ok({ configPath, exists: true, config: parsed.config });
}
