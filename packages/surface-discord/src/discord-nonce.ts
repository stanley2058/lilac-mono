import { createHash } from "node:crypto";

const MAX_NONCE_CHARS = 25;

/** Discord returns the first message for a repeated nonce, so what names a message must give the same one each time. */
export function discordNonceOf(name: string): string {
  // The output repeats the key of a recorded message as it is, and has to get the same message.
  if (name.length <= MAX_NONCE_CHARS) return name;
  return createHash("sha256").update(name).digest("base64url").slice(0, MAX_NONCE_CHARS);
}
