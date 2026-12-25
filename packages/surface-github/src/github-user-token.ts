import { adaptToolResultToHost } from "@stanley2058/lilac-utils/tool-result-adapters";
import path from "node:path";
import fs from "node:fs/promises";
import { Result, TaggedError, type Result as ResultType } from "better-result";
import { z } from "zod";

import { captureSecretFs, ensureSecretDir, writePrivateFile } from "./github-secret-file";

const githubUserTokenSecretSchema = z.object({
  type: z.literal("github_user_token"),
  token: z.string().min(1),
  /** Used for gh (GH_HOST) and/or to derive apiBaseUrl. */
  host: z.string().min(1).optional(),
  /** Optional; used for GHES. Example: https://github.example.com/api/v3 */
  apiBaseUrl: z.url().optional(),
  /** Cached from the onboarding test/configure flow. */
  login: z.string().min(1).optional(),
});

export type GithubUserTokenSecret = z.infer<typeof githubUserTokenSecretSchema>;

export class GithubUserTokenSecretReadError extends TaggedError("GithubUserTokenSecretReadError")<{
  readonly secretPath: string;
  readonly cause: unknown;
  readonly message: string;
}> {}

export function decodeGithubUserTokenSecret(
  secretPath: string,
  value: unknown,
): ResultType<GithubUserTokenSecret, GithubUserTokenSecretReadError> {
  const decoded = githubUserTokenSecretSchema.safeParse(value);
  if (decoded.success) return Result.ok(decoded.data);
  return Result.err(
    new GithubUserTokenSecretReadError({
      secretPath,
      cause: decoded.error,
      message: `Invalid GitHub user token secret at ${secretPath}`,
    }),
  );
}

export function resolveGithubUserTokenSecretPath(dataDir: string): string {
  return path.join(dataDir, "secret", "github-user-token.json");
}

export async function readGithubUserTokenSecretResult(
  dataDir: string,
): Promise<ResultType<GithubUserTokenSecret | null, GithubUserTokenSecretReadError>> {
  const jsonPath = resolveGithubUserTokenSecretPath(dataDir);
  const file = Bun.file(jsonPath);
  const loaded = await captureSecretFs(
    async (): Promise<unknown | null> => {
      if (!(await file.exists())) return null;
      return JSON.parse(await file.text()) as unknown;
    },
    (cause) =>
      new GithubUserTokenSecretReadError({
        secretPath: jsonPath,
        cause,
        message: `Invalid GitHub user token secret at ${jsonPath}`,
      }),
  );
  return loaded.andThen((value) =>
    value === null ? Result.ok(null) : decodeGithubUserTokenSecret(jsonPath, value),
  );
}

export async function readGithubUserTokenSecret(
  dataDir: string,
): Promise<GithubUserTokenSecret | null> {
  return adaptToolResultToHost(await readGithubUserTokenSecretResult(dataDir));
}

export async function writeGithubUserTokenSecret(params: {
  dataDir: string;
  token: string;
  host?: string;
  apiBaseUrl?: string;
  login?: string;
}): Promise<{ jsonPath: string; overwritten: boolean }> {
  await ensureSecretDir(params.dataDir);
  const jsonPath = resolveGithubUserTokenSecretPath(params.dataDir);
  const existed = await Bun.file(jsonPath).exists();

  const secret = adaptToolResultToHost(
    decodeGithubUserTokenSecret(jsonPath, {
      type: "github_user_token",
      token: params.token.trim(),
      host: params.host,
      apiBaseUrl: params.apiBaseUrl,
      login: params.login,
    }),
  );
  await writePrivateFile(jsonPath, serializeGithubUserTokenSecret(secret));

  return { jsonPath, overwritten: existed };
}

function serializeGithubUserTokenSecret(secret: GithubUserTokenSecret): string {
  return JSON.stringify(secret, null, 2);
}

export async function clearGithubUserTokenSecret(dataDir: string): Promise<void> {
  const jsonPath = resolveGithubUserTokenSecretPath(dataDir);
  await captureSecretFs(
    () => fs.rm(jsonPath, { force: true }),
    (cause) => cause,
  );
}
