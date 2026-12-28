import { tool } from "ai";
import { z } from "zod";
import { createLogger, formatTaggedErrorForLog } from "@stanley2058/lilac-utils";
import { applyPatchInputSchema } from "@stanley2058/lilac-coding-tools/schemas";
import { Result, type Result as ResultType } from "better-result";

import { parseSshCwdTarget } from "../ssh/ssh-cwd";
import {
  ApplyPatchAccessDenied,
  ApplyPatchOperationError,
  applyPatch,
  parsePatch,
  type PatchHunk,
  type ApplyPatchError,
} from "@stanley2058/lilac-coding-tools/apply-patch";
import { remoteApplyPatch } from "./remote-apply-patch";

const REMOTE_DENY_RELATIVE_DIRS = [".ssh", ".aws", ".gnupg"] as const;

function normalizeRelativePatchPath(p: string): string {
  let s = p.trim();
  while (s.startsWith("./")) s = s.slice(2);
  return s;
}

function isDeniedRemotePatchPath(remoteCwd: string, patchPath: string): boolean {
  // The remote denylist is intended to protect home-scoped secrets.
  // We only enforce a simple relative-path restriction when the remote cwd is ~.
  if (remoteCwd !== "~") return false;
  const s = normalizeRelativePatchPath(patchPath);
  for (const dir of REMOTE_DENY_RELATIVE_DIRS) {
    if (s === dir) return true;
    if (s.startsWith(`${dir}/`)) return true;
  }
  return false;
}

function deniedRemoteHunkPath(remoteCwd: string, hunk: PatchHunk): string | undefined {
  if (isDeniedRemotePatchPath(remoteCwd, hunk.path)) return hunk.path;
  if (
    hunk.type === "update" &&
    hunk.movePath &&
    isDeniedRemotePatchPath(remoteCwd, hunk.movePath)
  ) {
    return hunk.movePath;
  }
  return undefined;
}

const outputSchema = z.object({
  status: z.enum(["completed", "failed"]),
  output: z.string().optional(),
});

type PatchInput = z.infer<typeof applyPatchInputSchema>;

type ToolContext = {
  requestId: string;
  sessionId: string;
  requestClient: string;
};

const toolContextSchema = z.object({
  requestId: z.string().optional(),
  sessionId: z.string().optional(),
  requestClient: z.string().optional(),
});

function decodeOptionalToolContext(context: unknown): Partial<ToolContext> | undefined {
  const decoded = toolContextSchema.safeParse(context);
  return decoded.success ? decoded.data : undefined;
}

async function executeApplyPatchResult(params: {
  readonly input: PatchInput;
  readonly hunks: readonly PatchHunk[];
  readonly defaultCwd: string;
  readonly denyPaths?: readonly string[];
  readonly abortSignal?: AbortSignal;
}): Promise<ResultType<string, ApplyPatchError>> {
  const cwd = params.input.cwd ?? params.defaultCwd;
  const cwdTarget = parseSshCwdTarget(cwd);
  if (cwdTarget.kind === "ssh") {
    if (!params.input.dangerouslyAllow) {
      for (const hunk of params.hunks) {
        const deniedPath = deniedRemoteHunkPath(cwdTarget.cwd, hunk);
        if (deniedPath) {
          return Result.err(
            new ApplyPatchAccessDenied({
              message: `Access denied: '${deniedPath}' is blocked for patch when cwd=${cwdTarget.cwd}`,
            }),
          );
        }
      }
    }

    const remote = await remoteApplyPatch({
      host: cwdTarget.host,
      cwd: cwdTarget.cwd,
      patchText: params.input.patchText,
      dangerouslyAllow: params.input.dangerouslyAllow,
      signal: params.abortSignal,
    });
    return remote.mapError(
      (error) =>
        new ApplyPatchOperationError({
          operation: "applying the remote patch",
          cause: error,
          message: error.message,
        }),
    );
  }

  return await applyPatch({
    baseDir: cwd,
    patchText: params.input.patchText,
    denyPaths: params.input.dangerouslyAllow === true ? undefined : params.denyPaths,
    signal: params.abortSignal,
  });
}

export function localApplyPatchTool(
  defaultCwd: string,
  options?: { denyPaths?: readonly string[] },
) {
  const logger = createLogger({
    module: "tool:apply_patch",
  });

  return {
    apply_patch: tool({
      description:
        "Apply a multi-file '*** Begin Patch' patch (Add/Update/Delete File, optional Move to:, @@ hunks). Validates all hunks before writing; mid-apply errors list changed files. Use bash for non-UTF-8.",
      inputSchema: applyPatchInputSchema,
      outputSchema,
      execute: async (
        input: PatchInput,
        { context, abortSignal }: { context?: unknown; abortSignal?: AbortSignal },
      ) => {
        const ctx = decodeOptionalToolContext(context);
        const cwd = input.cwd ?? defaultCwd;
        const parsed = await parsePatch(input.patchText);
        const hunks = parsed.match({ ok: (value) => value, err: () => [] });
        logger.info("apply_patch start", {
          requestId: ctx?.requestId,
          sessionId: ctx?.sessionId,
          requestClient: ctx?.requestClient,
          cwd,
          dangerouslyAllow: input.dangerouslyAllow === true,
          hunkCount: hunks.length,
          added: hunks.filter((hunk) => hunk.type === "add").length,
          deleted: hunks.filter((hunk) => hunk.type === "delete").length,
          updated: hunks.filter((hunk) => hunk.type === "update").length,
          paths: hunks.map((hunk) => hunk.path).slice(0, 20),
          pathsTruncated: hunks.length > 20,
        });

        const applied = await parsed.andThenAsync((parsedHunks) =>
          executeApplyPatchResult({
            input,
            hunks: parsedHunks,
            defaultCwd,
            denyPaths: options?.denyPaths,
            abortSignal,
          }),
        );
        if (applied.isErr()) {
          logger.error("apply_patch failed", {
            requestId: ctx?.requestId,
            sessionId: ctx?.sessionId,
            ok: false,
            ...formatTaggedErrorForLog(applied.error),
          });
          return { status: "failed" as const, output: applied.error.message };
        }
        const outputLines = applied.value.split("\n");
        const changedLines = outputLines
          .slice(1)
          .map((line) => line.trim())
          .filter(Boolean);
        logger.info("apply_patch done", {
          requestId: ctx?.requestId,
          sessionId: ctx?.sessionId,
          ok: true,
          changedCount: changedLines.length,
          changed: changedLines.slice(0, 20),
          changedTruncated: changedLines.length > 20,
        });
        return { status: "completed" as const, output: applied.value };
      },
    }),
  };
}
