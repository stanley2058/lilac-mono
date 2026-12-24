import { sshExecBash } from "@stanley2058/lilac-execution/ssh/ssh-exec";
import { z } from "zod";
import path from "node:path";
import { Result, TaggedError, type Result as ResultType } from "better-result";
import {
  serverToolFailure,
  type ServerToolFailure,
  type ServerToolResult,
} from "@stanley2058/lilac-plugin-runtime";
import {
  defineServerTool,
  type ServerTool,
  type ServerToolCallOptions,
} from "@stanley2058/lilac-surface-contracts/server-tool";

import {
  readConfiguredSshHosts,
  requireConfiguredSshHostResult,
} from "@stanley2058/lilac-execution/ssh/ssh-config";

const DEFAULT_SSH_TIMEOUT_MS = 10 * 60 * 1000;
export const MAX_SSH_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const MAX_OUTPUT_CHARS = 200_000;

function sshFailure(kind: ServerToolFailure["kind"], message: string): ServerToolFailure {
  return serverToolFailure({
    kind,
    code: `ssh_${kind}`,
    message,
    retryable: kind === "unavailable" || kind === "timeout",
  });
}

async function requireSshHost(host: string): Promise<ResultType<void, ServerToolFailure>> {
  return (await requireConfiguredSshHostResult(host)).mapError((error) =>
    sshFailure(error._tag === "SshConfigReadError" ? "unavailable" : "not_found", error.message),
  );
}

const sshProbeOutputSchema = z.strictObject({
  ok: z.literal(true),
  system: z.strictObject({
    uname: z.strictObject({ s: z.string(), m: z.string(), r: z.string() }),
    osRelease: z.strictObject({ id: z.string(), versionId: z.string() }),
    user: z.string(),
    home: z.string(),
    shell: z.string(),
    pwd: z.string(),
  }),
  cwd: z.strictObject({ attempted: z.string(), used: z.string() }),
  git: z.strictObject({
    isRepo: z.boolean(),
    topLevel: z.string(),
    head: z.string(),
    branch: z.string(),
    statusPorcelain: z.string(),
  }),
  expectedTools: z.array(z.string()),
  tools: z.record(
    z.string(),
    z.strictObject({ present: z.boolean(), path: z.string(), version: z.string() }),
  ),
});

export type SshProbeOutput = z.output<typeof sshProbeOutputSchema>;

export class SshProbeOutputInvalid extends TaggedError("SshProbeOutputInvalid")<{
  readonly message: string;
}> {}

export function decodeSshProbeOutput(
  text: string,
): ResultType<SshProbeOutput, SshProbeOutputInvalid> {
  const parsedResult = Result.try({
    try: (): unknown => JSON.parse(text),
    catch: () => new SshProbeOutputInvalid({ message: "SSH probe returned invalid JSON" }),
  });
  const parsedOutcome = parsedResult.match<
    | { readonly kind: "success"; readonly parsed: unknown }
    | { readonly kind: "failure"; readonly error: SshProbeOutputInvalid }
  >({
    ok: (parsed) => ({ kind: "success", parsed }),
    err: (error) => ({ kind: "failure", error }),
  });
  if (parsedOutcome.kind === "failure") return Result.err(parsedOutcome.error);
  const { parsed } = parsedOutcome;
  const decoded = sshProbeOutputSchema.safeParse(parsed);
  if (decoded.success) return Result.ok(decoded.data);
  return Result.err(
    new SshProbeOutputInvalid({ message: "SSH probe returned an invalid response contract" }),
  );
}

const emptyInputSchema = z.object({});

const probeInputSchema = z.object({
  host: z
    .string()
    .min(1)
    .describe(
      "Configured SSH host alias from ssh.hosts (discovered from LILAC_SSH_CONFIG_PATH or ~/.ssh/config by default; arbitrary user@host destinations are rejected).",
    ),
  cwd: z
    .string()
    .optional()
    .describe(
      "Optional remote working directory to probe (used for git context). Defaults to the remote home/default directory.",
    ),
  timeoutMs: z.coerce
    .number()
    .int()
    .positive()
    .max(MAX_SSH_TIMEOUT_MS)
    .optional()
    .describe("Timeout in ms (default: 600000 / 10m, max: 86400000 / 24h)."),
});

type ProbeInput = z.infer<typeof probeInputSchema>;

let cachedProbeScript: string | null = null;
async function loadProbeScript(): Promise<string> {
  if (cachedProbeScript) return cachedProbeScript;
  const p = path.join(import.meta.dir, "ssh-probe.sh");
  cachedProbeScript = await Bun.file(p).text();
  return cachedProbeScript;
}

export class SSH implements ServerTool {
  id = "ssh";
  private readonly tool: ServerTool;

  constructor() {
    const catalog = async () => {
      const { hosts, readError } = await readConfiguredSshHosts();
      return { hidden: hosts.length === 0 && readError === undefined };
    };

    this.tool = defineServerTool({
      id: this.id,
      callables: ({ callable }) => ({
        "ssh.hosts": callable({
          name: "SSH Hosts",
          description:
            "List configured SSH host aliases discovered from LILAC_SSH_CONFIG_PATH (default ~/.ssh/config). Use remote bash or filesystem tools with '<host>:<path>' to run commands or edit files on them.",
          inputSchema: emptyInputSchema,
          validation: "zod",
          catalog,
          run: async () => {
            const { configPath, hosts, exists, readError } = await readConfiguredSshHosts();
            return Result.ok({
              configPath,
              exists,
              hosts,
              readError,
            });
          },
        }),
        "ssh.probe": callable({
          name: "SSH Probe",
          description:
            "Probe a configured SSH host alias for OS/user info, git context, and installed developer tools.",
          inputSchema: probeInputSchema,
          validation: "zod",
          primaryPositional: "host",
          catalog,
          run: (input, opts) => this.callProbe(input, opts?.signal),
        }),
      }),
    });
  }

  async init(): Promise<void> {
    await this.tool.init();
  }

  async destroy(): Promise<void> {
    await this.tool.destroy();
  }

  async list() {
    return await this.tool.list();
  }

  async call(
    callableId: string,
    input: Record<string, unknown>,
    opts?: ServerToolCallOptions,
  ): Promise<ServerToolResult> {
    return await this.tool.call(callableId, input, opts);
  }

  private async callProbe(
    input: ProbeInput,
    signal: AbortSignal | undefined,
  ): Promise<ServerToolResult> {
    const required = await requireSshHost(input.host);
    const failure = required.match({ ok: () => undefined, err: (error) => error });
    if (failure) return Result.err(failure);
    const script = (await loadProbeScript()).replace(
      'CWD=""',
      `CWD=$(printf '%s' '${Buffer.from(input.cwd ?? "").toString("base64")}' | base64 -d)`,
    );
    const result = await sshExecBash({
      host: input.host,
      cmd: script,
      timeoutMs: input.timeoutMs ?? DEFAULT_SSH_TIMEOUT_MS,
      signal,
      maxOutputChars: MAX_OUTPUT_CHARS,
    });
    if (result.timedOut) return Result.err(sshFailure("timeout", "SSH probe timed out"));
    if (result.aborted) return Result.err(sshFailure("cancelled", "SSH probe was cancelled"));
    if (result.errors?.stdoutRead || result.errors?.stderrRead || result.errors?.exitRead)
      return Result.ok({ ok: false, errors: result.errors, parseError: undefined });
    if (result.exitCode !== 0)
      return Result.err(sshFailure("unavailable", result.stderr || "SSH probe failed"));
    return decodeSshProbeOutput(result.stdout.trim())
      .mapError((error) => sshFailure("unavailable", error.message))
      .map((probe) => ({
        ok: true,
        probe: { ...probe, cwd: { ...probe.cwd, attempted: input.cwd ?? "" } },
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        timedOut: false,
        target: { host: input.host, cwd: input.cwd, strictHostKeyChecking: true, batchMode: true },
        stderr: result.stderr,
        truncated: result.capped,
        errors: {},
      }));
  }
}
