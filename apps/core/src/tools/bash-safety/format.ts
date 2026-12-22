import { redactLiteralSecrets } from "../bash-literal-redactor";

export { redactLiteralSecrets } from "../bash-literal-redactor";

type RedactFn = (text: string) => string;

export interface FormatBlockedMessageInput {
  reason: string;
  hint?: string;
  command?: string;
  segment?: string;
  maxLen?: number;
  redact?: RedactFn;
}

export function formatBlockedMessage(input: FormatBlockedMessageInput): string {
  const { reason, hint, command, segment } = input;
  const maxLen = input.maxLen ?? 200;
  const redact = input.redact ?? ((t: string) => t);

  let message = `BLOCKED by Bash Safety\n\nReason: ${reason}`;

  if (command) {
    const safeCommand = redact(command);
    message += `\n\nCommand: ${excerpt(safeCommand, maxLen)}`;
  }

  if (segment && segment !== command) {
    const safeSegment = redact(segment);
    message += `\n\nSegment: ${excerpt(safeSegment, maxLen)}`;
  }

  if (hint) {
    message += `\n\nHint: ${hint}`;
  }

  return message;
}

function excerpt(text: string, maxLen: number): string {
  return text.length > maxLen ? `${text.slice(0, maxLen)}...` : text;
}

export function redactSecrets(text: string, literalSecrets: readonly string[] = []): string {
  let result = redactLiteralSecrets(text, literalSecrets);

  result = result.replace(
    /(?<![?&])\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASS|KEY|CREDENTIALS)[A-Z0-9_]*)=([^\s]+)/gi,
    "$1=<redacted>",
  );

  result = result.replace(/(authorization[^\S\r\n]*:[^\S\r\n]*)[^'"\r\n]+/gi, "$1<redacted>");
  // A header value can continue on lines indented deeper than the header's own line.
  result = result.replace(
    /^([^\S\r\n]*)(?=\S)(.*authorization[^\S\r\n]*:[^\S\r\n]*)(?:<redacted>)?(?:\r?\n\1[^\S\r\n]+[^\s'"][^'"\r\n]*)+/gim,
    "$1$2<redacted>",
  );

  result = result.replace(/(https?:\/\/)([^\s/:@]+):([^\s@]+)@/gi, "$1<redacted>:<redacted>@");

  result = result.replace(
    /([?&](?:code|state|[a-z0-9_.%+-]*(?:token|secret|password|pass|key|credentials|verifier)[a-z0-9_.%+-]*)=)([^&#\s"']*)/gi,
    "$1<redacted>",
  );

  result = result.replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "<redacted>");
  result = result.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "<redacted>");

  return result;
}
