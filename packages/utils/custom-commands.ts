import { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import type { ToolContent } from "ai";
import { Result, TaggedError, type Result as ResultType } from "better-result";
import { z } from "zod";

import {
  captureResultOutcome,
  errorCode,
  opaqueErrorCause,
  opaqueErrorMessage,
  settlePromiseResult,
  settleSyncResult,
} from "./runtime-utils";
import { formatTaggedErrorForLog } from "./tagged-error-log";

export const CUSTOM_COMMAND_TEXT_PREFIX = "lilac:";
export const CUSTOM_COMMAND_TOOL_NAME = "custom_command";
export const CUSTOM_COMMAND_PROMPT_ARG_KEY = "prompt";

const COMMAND_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const COMMAND_ARG_KEY_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const customCommandArgSchema = z.object({
  key: z
    .string()
    .trim()
    .min(1)
    .max(32)
    .regex(COMMAND_ARG_KEY_RE, "arg key must be lowercase letters/numbers with hyphen separators"),
  type: z.enum(["string", "number", "boolean"]),
  description: z.string().trim().min(1).max(100).optional(),
  required: z.boolean().optional().default(false),
  choices: z.array(z.string().trim().min(1).max(100)).optional(),
});

export const customCommandDefSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .regex(COMMAND_NAME_RE, "name must be lowercase letters/numbers with hyphen separators"),
    description: z.string().trim().min(1).max(100),
    args: z.array(customCommandArgSchema).max(24).default([]),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < value.args.length; i += 1) {
      const key = value.args[i]?.key;
      if (!key) continue;
      if (key === CUSTOM_COMMAND_PROMPT_ARG_KEY) {
        ctx.addIssue({
          code: "custom",
          path: ["args", i, "key"],
          message: `'${CUSTOM_COMMAND_PROMPT_ARG_KEY}' is reserved for transcript prompts`,
        });
      }
      if (!seen.has(key)) {
        seen.add(key);
      } else {
        ctx.addIssue({
          code: "custom",
          path: ["args", i, "key"],
          message: `duplicate arg key '${key}'`,
        });
      }

      const choices = value.args[i]?.choices;
      if (!choices) continue;
      if (value.args[i]?.type !== "string") {
        ctx.addIssue({
          code: "custom",
          path: ["args", i, "choices"],
          message: "choices are only supported for string args",
        });
      }

      const seenChoices = new Set<string>();
      for (let choiceIndex = 0; choiceIndex < choices.length; choiceIndex += 1) {
        const choice = choices[choiceIndex];
        if (!choice) continue;
        if (!seenChoices.has(choice)) {
          seenChoices.add(choice);
          continue;
        }

        ctx.addIssue({
          code: "custom",
          path: ["args", i, "choices", choiceIndex],
          message: `duplicate choice '${choice}'`,
        });
      }
    }
  });

export type CustomCommandArgDef = z.infer<typeof customCommandArgSchema>;
export type CustomCommandDef = z.infer<typeof customCommandDefSchema>;
export type CustomCommandResult = Extract<ToolContent[number], { type: "tool-result" }>["output"];

export type CustomCommandContext = {
  cwd: string;
  dataDir: string;
  commandDir: string;
  commandName: string;
  requestId: string;
  sessionId: string;
  abortSignal?: AbortSignal;
  reportActivity?: () => void;
};

export type DiscoveredCustomCommand = {
  def: CustomCommandDef;
  dir: string;
  defPath: string;
  entrypointPath: string;
};

export type InvalidCustomCommand = {
  dir: string;
  defPath?: string;
  reason: string;
};

export type CustomCommandDiscovery =
  | {
      type: "command";
      command: DiscoveredCustomCommand;
    }
  | {
      type: "invalid";
      invalid: InvalidCustomCommand;
    };

export class CustomCommandDirectoryReadError extends TaggedError(
  "CustomCommandDirectoryReadError",
)<{
  readonly directoryPath: string;
  readonly cause: unknown;
  readonly message: string;
}> {}

export class CustomCommandDefinitionInvalid extends TaggedError("CustomCommandDefinitionInvalid")<{
  readonly defPath: string;
  readonly cause: unknown;
  readonly message: string;
}> {}

export type CustomCommandDiscoveryError = CustomCommandDirectoryReadError;

export type CustomCommandDiscoveryDependencies = {
  readonly access: (filePath: string) => Promise<void>;
  readonly readText: (filePath: string) => Promise<string>;
  readonly readDirectory: (directoryPath: string) => Promise<Dirent[]>;
};

const DEFAULT_DISCOVERY_DEPENDENCIES: CustomCommandDiscoveryDependencies = {
  access: (filePath) => fs.access(filePath),
  readText: (filePath) => fs.readFile(filePath, "utf8"),
  readDirectory: (directoryPath) => fs.readdir(directoryPath, { withFileTypes: true }),
};

async function pathExists(
  filePath: string,
  dependencies: CustomCommandDiscoveryDependencies,
): Promise<boolean> {
  const settlement = await settlePromiseResult(() => dependencies.access(filePath));
  if (settlement.kind === "panic") throw settlement.panic;
  return settlement.kind === "value";
}

export async function readCustomCommandDefinition(params: {
  defPath: string;
  readText?: CustomCommandDiscoveryDependencies["readText"];
}): Promise<ResultType<CustomCommandDef, CustomCommandDefinitionInvalid>> {
  const invalid = (cause: unknown, fallback: string) =>
    Result.err(
      new CustomCommandDefinitionInvalid({
        defPath: params.defPath,
        cause,
        message: opaqueErrorMessage(cause, fallback),
      }),
    );

  const read = await settlePromiseResult(() =>
    (params.readText ?? DEFAULT_DISCOVERY_DEPENDENCIES.readText)(params.defPath),
  );
  if (read.kind === "panic") throw read.panic;
  if (read.kind === "failure") {
    const fallback = "Opaque custom-command definition read failure";
    return invalid(opaqueErrorCause(read.restoreCause(), fallback), fallback);
  }

  const parsed = settleSyncResult(() => customCommandDefSchema.safeParse(JSON.parse(read.value)));
  if (parsed.kind === "panic") throw parsed.panic;
  if (parsed.kind === "failure") {
    const fallback = "Opaque custom-command definition JSON failure";
    return invalid(opaqueErrorCause(parsed.restoreCause(), fallback), fallback);
  }
  if (parsed.value.success) return Result.ok(parsed.value.data);
  return invalid(parsed.value.error, "Invalid custom-command definition");
}

async function resolveEntrypoint(
  dir: string,
  dependencies: CustomCommandDiscoveryDependencies,
): Promise<string | null> {
  const candidates = [path.join(dir, "index.ts"), path.join(dir, "index.js")];
  for (const filePath of candidates) {
    if (await pathExists(filePath, dependencies)) return filePath;
  }
  return null;
}

export function resolveCustomCommandsDir(dataDir: string): string {
  return path.join(dataDir, "cmds");
}

export function buildCustomCommandTextName(name: string): string {
  return `${CUSTOM_COMMAND_TEXT_PREFIX}${name}`;
}

function loadAi(): Pick<typeof import("ai"), "toolModelMessageSchema"> {
  const mod: typeof import("ai") = require("ai");
  return mod;
}

export function decodeCustomCommandResult(value: unknown): CustomCommandResult | null {
  const { toolModelMessageSchema } = loadAi();
  const resultSchema = z.custom<CustomCommandResult>(
    (output) =>
      toolModelMessageSchema.safeParse({
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "", toolName: CUSTOM_COMMAND_TOOL_NAME, output },
        ],
      }).success,
  );
  const decoded = settleSyncResult(() => resultSchema.safeParse(value));
  if (decoded.kind === "panic") throw decoded.panic;
  return decoded.kind === "value" && decoded.value.success ? decoded.value.data : null;
}

export async function discoverCustomCommands(params: {
  dataDir: string;
  dependencies?: Partial<CustomCommandDiscoveryDependencies>;
}): Promise<ResultType<CustomCommandDiscovery[], CustomCommandDiscoveryError>> {
  const root = resolveCustomCommandsDir(params.dataDir);
  const dependencies: CustomCommandDiscoveryDependencies = {
    access: params.dependencies?.access ?? DEFAULT_DISCOVERY_DEPENDENCIES.access,
    readText: params.dependencies?.readText ?? DEFAULT_DISCOVERY_DEPENDENCIES.readText,
    readDirectory:
      params.dependencies?.readDirectory ?? DEFAULT_DISCOVERY_DEPENDENCIES.readDirectory,
  };

  const directoryOutcome = await settlePromiseResult(() => dependencies.readDirectory(root));
  if (directoryOutcome.kind === "panic") throw directoryOutcome.panic;
  if (directoryOutcome.kind === "failure") {
    const cause = opaqueErrorCause(
      directoryOutcome.restoreCause(),
      "Opaque custom-command discovery failure",
    );
    if (errorCode(cause) === "ENOENT") return Result.ok([]);
    return Result.err(
      new CustomCommandDirectoryReadError({
        directoryPath: root,
        cause,
        message: opaqueErrorMessage(cause, "Opaque custom-command discovery failure"),
      }),
    );
  }
  const dirents = directoryOutcome.value;

  const out: CustomCommandDiscovery[] = [];
  for (const dirent of [...dirents].sort((a, b) => a.name.localeCompare(b.name))) {
    if (!dirent.isDirectory()) continue;

    const dir = path.join(root, dirent.name);
    const defPath = path.join(dir, "def.json");

    if (!(await pathExists(defPath, dependencies))) {
      out.push({
        type: "invalid",
        invalid: {
          dir,
          reason: "missing def.json",
        },
      });
      continue;
    }

    const entrypointPath = await resolveEntrypoint(dir, dependencies);
    if (!entrypointPath) {
      out.push({
        type: "invalid",
        invalid: {
          dir,
          defPath,
          reason: "missing index.ts or index.js",
        },
      });
      continue;
    }

    const definition = await readCustomCommandDefinition({
      defPath,
      readText: dependencies.readText,
    });
    const definitionOutcome = captureResultOutcome(definition);
    if (definitionOutcome.ok) {
      out.push({
        type: "command",
        command: { def: definitionOutcome.value, dir, defPath, entrypointPath },
      });
    } else {
      out.push({
        type: "invalid",
        invalid: {
          dir,
          defPath,
          reason: `invalid def.json: ${formatTaggedErrorForLog(definitionOutcome.error).errorMessage}`,
        },
      });
    }
  }

  return Result.ok(out);
}
