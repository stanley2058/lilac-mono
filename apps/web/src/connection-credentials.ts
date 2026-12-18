import { establishWebSession } from "./http";

type CredentialSource = () => Promise<string | null>;

let source: CredentialSource | undefined;
let required: () => Promise<boolean> = async () => false;
let waiting: ((source: CredentialSource | undefined) => void) | undefined;

// The session cookie authenticates every request. Only a rejected one needs the provider, so a
// connection never depends on the provider SDK or service while its Lilac session is valid.
export function requireConnectionCredentials(value: () => Promise<boolean>): void {
  required = value;
}

export function registerConnectionCredentials(operation: CredentialSource): () => void {
  source = operation;
  waiting?.(operation);
  waiting = undefined;
  return () => {
    if (source === operation) source = undefined;
  };
}

async function credentialSource(): Promise<CredentialSource | undefined> {
  if (source) return source;
  // A slow provider outlasts the connection deadline, and only the latest attempt is still live.
  waiting?.(undefined);
  return new Promise((resolve) => {
    waiting = resolve;
  });
}

/** Replaces a rejected session. Throws when the outcome is unknown, so the connection retries. */
export async function prepareWebConnection(request = { fresh: false }): Promise<void> {
  if (!request.fresh || !(await required())) return;
  if (await establishWebSession()) return;
  const token = await (await credentialSource())?.();
  if (token) await establishWebSession(token);
}
