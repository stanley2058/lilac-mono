import { writeFileAtomic, type AtomicFileWriteFailed } from "@stanley2058/lilac-utils/atomic-file";
import { captureError } from "@stanley2058/lilac-utils/error-capture";
import { readFile } from "node:fs/promises";
import path from "node:path";

import type {
  OAuthAuthorizationServerInformation,
  OAuthClientInformation,
  OAuthTokens,
} from "@ai-sdk/mcp";
import { isPanic } from "@stanley2058/lilac-utils";
import { Result, TaggedError, type Result as ResultType } from "better-result";
import { z } from "zod";

import { rethrowPanic } from "@stanley2058/lilac-utils/mcp-error-format";
import { mcpServerIdSchema } from "./config";

const MCP_OAUTH_CREDENTIAL_VERSION = 1 as const;

const oauthTokensSchema: z.ZodType<OAuthTokens> = z.strictObject({
  access_token: z.string(),
  id_token: z.string().optional(),
  token_type: z.string(),
  expires_in: z.number().optional(),
  scope: z.string().optional(),
  refresh_token: z.string().optional(),
  issuer: z.url().optional(),
  authorization_server: z.url().optional(),
  token_endpoint: z.url().optional(),
});

export type McpOAuthClientInformation = OAuthClientInformation & {
  readonly redirect_uris?: string[];
};

const oauthClientInformationSchema: z.ZodType<McpOAuthClientInformation> = z.object({
  client_id: z.string(),
  client_secret: z.string().optional(),
  client_id_issued_at: z.number().optional(),
  client_secret_expires_at: z.number().optional(),
  issuer: z.url().optional(),
  authorization_server: z.url().optional(),
  token_endpoint: z.url().optional(),
  redirect_uris: z.array(z.string()).optional(),
});

const authorizationServerInformationSchema: z.ZodType<OAuthAuthorizationServerInformation> =
  z.strictObject({
    issuer: z.url().optional(),
    authorizationServerUrl: z.url(),
    tokenEndpoint: z.url(),
  });

const mcpOAuthCredentialSchema = z.strictObject({
  version: z.literal(MCP_OAUTH_CREDENTIAL_VERSION),
  serverUrl: z.url(),
  tokens: oauthTokensSchema.optional(),
  clientInformation: oauthClientInformationSchema.optional(),
  authorizationServerInformation: authorizationServerInformationSchema.optional(),
});

const fileErrorSchema = z.object({ code: z.string() });
const updateQueues = new Map<string, Promise<void>>();

export type McpOAuthCredential = z.infer<typeof mcpOAuthCredentialSchema>;

export class McpOAuthCredentialError extends TaggedError("McpOAuthCredentialError")<{
  readonly credentialPath: string;
  readonly operation: "resolve" | "read" | "write" | "update" | "cleanup";
  readonly cause?: unknown;
  readonly message: string;
}> {}

export class McpOAuthCredentialWriteAndCleanupError extends TaggedError(
  "McpOAuthCredentialWriteAndCleanupError",
)<{
  readonly credentialPath: string;
  readonly primary: McpOAuthCredentialError | McpOAuthCredentialWriteAndCleanupError;
  readonly cleanup: McpOAuthCredentialError;
  readonly message: string;
}> {}

export type McpOAuthCredentialWriteError =
  | McpOAuthCredentialError
  | McpOAuthCredentialWriteAndCleanupError;

function credentialError(
  credentialPath: string,
  operation: McpOAuthCredentialError["operation"],
  cause?: unknown,
): McpOAuthCredentialError {
  return new McpOAuthCredentialError({
    credentialPath,
    operation,
    cause,
    message: `Failed to ${operation} MCP OAuth credentials at ${credentialPath}`,
  });
}

function credentialWriteError(
  credentialPath: string,
  { writeError, cleanupErrors }: AtomicFileWriteFailed,
): McpOAuthCredentialWriteError {
  const primary = writeError
    ? credentialError(credentialPath, "write", writeError)
    : credentialError(credentialPath, "cleanup", cleanupErrors[0]);
  const laterErrors = writeError ? cleanupErrors : cleanupErrors.slice(1);
  return laterErrors.reduce<McpOAuthCredentialWriteError>((failure, cause) => {
    const cleanup = credentialError(credentialPath, "cleanup", cause);
    return new McpOAuthCredentialWriteAndCleanupError({
      credentialPath,
      primary: failure,
      cleanup,
      message: `${failure.message}; cleanup also failed: ${cleanup.message}`,
    });
  }, primary);
}

export function resolveMcpOAuthCredentialPathResult(options: {
  readonly dataDir: string;
  readonly serverId: string;
}): ResultType<string, McpOAuthCredentialError> {
  const serverId = mcpServerIdSchema.safeParse(options.serverId);
  if (!serverId.success) {
    return Result.err(
      credentialError(path.join(options.dataDir, "secret", "mcp-oauth"), "resolve"),
    );
  }
  return Result.ok(path.join(options.dataDir, "secret", "mcp-oauth", `${serverId.data}.json`));
}

export function resolveMcpOAuthCredentialPath(options: {
  readonly dataDir: string;
  readonly serverId: string;
}): string {
  return resolveMcpOAuthCredentialPathResult(options).match({
    ok: (value) => () => value,
    err: (error) => () => {
      throw error;
    },
  })();
}

export async function readMcpOAuthCredentialFileResult(options: {
  readonly dataDir: string;
  readonly serverId: string;
}): Promise<ResultType<McpOAuthCredential | undefined, McpOAuthCredentialError>> {
  const resolvedPath = resolveMcpOAuthCredentialPathResult(options);
  return resolvedPath.match({
    err: (error) => async () => Result.err(error),
    ok: (credentialPath) => async () => {
      let source: string;
      {
        const readCredential = await Result.tryPromise({
          try: async () => {
            source = await readFile(credentialPath, "utf8");

            return { status: "fallthrough" } as const;
          },
          catch: captureError,
        });
        if (readCredential.isErr()) {
          const cause = readCredential.error.cause;
          if (isPanic(cause)) throw cause;
          const parsed = fileErrorSchema.safeParse(cause);
          if (parsed.success && (parsed.data.code === "ENOENT" || parsed.data.code === "ENOTDIR")) {
            return Result.ok(undefined);
          }
          return Result.err(credentialError(credentialPath, "read", cause));
        }
      }

      {
        const captured = Result.try({
          try: () => {
            return Result.ok(mcpOAuthCredentialSchema.parse(JSON.parse(source)));
          },
          catch: captureError,
        });

        if (captured.isErr()) {
          const cause = captured.error.cause;
          if (isPanic(cause)) throw cause;
          return Result.err(credentialError(credentialPath, "read", cause));
        }
        return captured.value;
      }
    },
  })();
}

export async function readMcpOAuthCredentialFile(options: {
  readonly dataDir: string;
  readonly serverId: string;
}): Promise<McpOAuthCredential | undefined> {
  const read = await readMcpOAuthCredentialFileResult(options);
  return read.match({
    ok: (value) => () => value,
    err: (error) => () => {
      throw error;
    },
  })();
}

export async function writeMcpOAuthCredentialFileAtomicResult(options: {
  readonly dataDir: string;
  readonly serverId: string;
  readonly credential: McpOAuthCredential;
}): Promise<ResultType<void, McpOAuthCredentialWriteError>> {
  const resolvedPath = resolveMcpOAuthCredentialPathResult(options);
  return resolvedPath.match({
    err: (error) => async () => Result.err(error),
    ok: (credentialPath) => async () => {
      const decoded = mcpOAuthCredentialSchema.safeParse(options.credential);
      if (!decoded.success) return Result.err(credentialError(credentialPath, "write"));
      const written = await writeFileAtomic(
        credentialPath,
        `${JSON.stringify(decoded.data, null, 2)}\n`,
        { mode: 0o600, ignoreUmask: true, privateDirectory: true },
      );
      return written.mapError((failure) => credentialWriteError(credentialPath, failure));
    },
  })();
}

export async function writeMcpOAuthCredentialFileAtomic(options: {
  readonly dataDir: string;
  readonly serverId: string;
  readonly credential: McpOAuthCredential;
}): Promise<void> {
  const written = await writeMcpOAuthCredentialFileAtomicResult(options);
  written.match({
    ok: () => () => undefined,
    err: (error) => () => {
      throw error;
    },
  })();
}

export function updateMcpOAuthCredentialFileResult(options: {
  readonly dataDir: string;
  readonly serverId: string;
  readonly serverUrl: string;
  readonly update: (credential: McpOAuthCredential) => McpOAuthCredential | undefined;
}): Promise<ResultType<void, McpOAuthCredentialWriteError>> {
  const resolvedPath = resolveMcpOAuthCredentialPathResult(options);
  return resolvedPath.match({
    err: (error) => async () => Result.err(error),
    ok: (credentialPath) => async () => {
      const previous = updateQueues.get(credentialPath) ?? Promise.resolve();
      const result = previous.then(async () => {
        const read = await readMcpOAuthCredentialFileResult(options);
        if (read.isErr()) return Result.err(read.error);
        const existing = read.value;
        const credential =
          existing?.serverUrl === options.serverUrl
            ? existing
            : {
                version: MCP_OAUTH_CREDENTIAL_VERSION,
                serverUrl: options.serverUrl,
              };
        const updated = Result.try({
          try: () => options.update(credential),
          catch: captureError,
        });
        if (updated.isErr()) {
          rethrowPanic(updated.error.cause);
          return Result.err(credentialError(credentialPath, "update", updated.error.cause));
        }
        if (!updated.value) return Result.ok(undefined);
        return writeMcpOAuthCredentialFileAtomicResult({
          ...options,
          credential: updated.value,
        });
      });
      const settled = settleUpdate().then(() => undefined);
      updateQueues.set(credentialPath, settled);

      return result.finally(() => {
        if (updateQueues.get(credentialPath) === settled) updateQueues.delete(credentialPath);
      });

      async function settleUpdate(): Promise<void> {
        await Result.tryPromise({
          try: async () => {
            await result;
          },
          catch: () => undefined,
        });
      }
    },
  })();
}

export async function updateMcpOAuthCredentialFile(options: {
  readonly dataDir: string;
  readonly serverId: string;
  readonly serverUrl: string;
  readonly update: (credential: McpOAuthCredential) => McpOAuthCredential | undefined;
}): Promise<void> {
  const updated = await updateMcpOAuthCredentialFileResult(options);
  updated.match({
    ok: () => () => undefined,
    err: (error) => () => {
      throw error;
    },
  })();
}
