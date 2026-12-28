import {
  RunnerConnection,
  RunnerFailure,
  spawnTransport,
  type RunnerTransport,
} from "@stanley2058/lilac-remote-runner";
import type { Result as ResultType } from "better-result";

import {
  invalidateRemoteRunner,
  isMissingRunner,
  resolveRemoteRunner,
} from "./remote-runner-deploy";
import { buildSshArgs, buildSshChildEnv } from "./ssh-command";
import { requireConfiguredSshHostResult } from "./ssh-config";
import { describeSshFailure } from "./ssh-failure";

/** The runner gives up after 30 seconds of silence, and Core after three missed answers. */
const PING_INTERVAL_MS = 10 * 1000;
const IDLE_CLOSE_MS = 10 * 60 * 1000;
const END_GRACE_MS = 2 * 1000;
/** Any other exit code comes from the host. */
const SSH_FAILURE_EXIT_CODE = 255;

const connections = new Map<string, RunnerConnection>();

/** The runner on a configured SSH host. Every caller shares its connection. */
export function sshRunner(host: string): RunnerConnection {
  const existing = connections.get(host);
  if (existing) return existing;
  let config: string | undefined;
  let connectedConfig: string | undefined;
  const connection = new RunnerConnection({
    name: host,
    connect: () => {
      connectedConfig = config;
      return connectSsh(host);
    },
    authorize: async () => {
      const configured = await requireConfiguredSshHostResult(host);
      return configured
        .map((text) => {
          config = text;
          if (connectedConfig === undefined || connectedConfig === text) return;
          // The alias can name another machine now.
          connectedConfig = undefined;
          invalidateRemoteRunner(host);
          connection.retire();
        })
        .mapError(
          (error) =>
            new RunnerFailure({ phase: "connect", code: "ESSHCONFIG", message: error.message }),
        );
    },
    pingIntervalMs: PING_INTERVAL_MS,
    idleCloseMs: IDLE_CLOSE_MS,
  });
  connections.set(host, connection);
  return connection;
}

/** Ends the session and forgets what is installed on the host. */
export async function resetSshRunner(host: string): Promise<void> {
  const connection = connections.get(host);
  connections.delete(host);
  await connection?.close();
  invalidateRemoteRunner(host);
}

async function connectSsh(host: string): Promise<ResultType<RunnerTransport, RunnerFailure>> {
  const deployed = await resolveRemoteRunner(host);
  return deployed.map((command) => {
    const token = crypto.randomUUID();
    return spawnTransport({
      command: "ssh",
      args: buildSshArgs(host, [...command, token]),
      env: buildSshChildEnv(),
      endGraceMs: END_GRACE_MS,
      explainEnd: ({ exitCode, opened, stderr }) => {
        if (isMissingRunner(stderr, token)) {
          invalidateRemoteRunner(host);
          return { message: `The runner on ${host} was deleted`, retryable: true };
        }
        const { code, message, retryable } = describeSshFailure(host, { exitCode, stderr });
        if (!opened) {
          // The host can have a damaged runner, so the next attempt looks at it again.
          if (exitCode !== SSH_FAILURE_EXIT_CODE) invalidateRemoteRunner(host);
          return { code, message, retryable };
        }
        const detail = stderr.trim();
        return { message: `The connection to ${host} ended${detail ? `: ${detail}` : ""}` };
      },
    });
  });
}
