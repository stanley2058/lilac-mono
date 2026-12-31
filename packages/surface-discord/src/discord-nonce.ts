import { createHash } from "node:crypto";

const MAX_NONCE_CHARS = 25;

/** Discord returns the first message for a repeated nonce, so what names a message must give the same one each time. */
export function discordNonceOf(name: string): string {
  return createHash("sha256").update(name).digest("base64url").slice(0, MAX_NONCE_CHARS);
}
