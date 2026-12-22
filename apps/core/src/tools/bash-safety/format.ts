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

type AuthorizationHeader = { readonly prefix: string; readonly indent: string };

function redactAuthorizationHeaders(text: string): string {
  if (!/authorization/i.test(text)) return text;

  let header: AuthorizationHeader | null = null;
  const linesAndBreaks = text.split(/(\r\n|[\r\n\u2028\u2029])/);
  for (let index = 0; index < linesAndBreaks.length; index += 2) {
    const line = linesAndBreaks[index] ?? "";
    if (header && continuesAuthorizationHeader(line, header)) {
      linesAndBreaks[index] = line.replace(/[^\s'"][^'"]*/, "<redacted>");
      if (/['"]/.test(line)) header = null;
      continue;
    }

    const redacted = line.replace(/(authorization\s*:\s*)[^'"]+/gi, "$1<redacted>");
    linesAndBreaks[index] = redacted;
    header = /authorization\s*:[^'"]*$/i.test(redacted) ? authorizationHeader(line) : null;
  }
  return linesAndBreaks.join("");
}

function authorizationHeader(line: string): AuthorizationHeader {
  const prefix = /^[^\w'"]*/.exec(line)?.[0] ?? "";
  return { prefix, indent: prefix.replace(/\S/g, " ") };
}

/** A wrapped value is indented deeper than its header, after the `> ` that `curl -v` puts on both. */
function continuesAuthorizationHeader(line: string, header: AuthorizationHeader): boolean {
  const indent = /^\s*/.exec(line)?.[0] ?? "";
  if (!header.indent.startsWith(indent)) return true;
  return line.startsWith(header.prefix) && /\s/.test(line.charAt(header.prefix.length));
}

export function redactSecrets(text: string, literalSecrets: readonly string[] = []): string {
  let result = redactLiteralSecrets(text, literalSecrets);

  result = result.replace(
    /(?<![?&])\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASS|KEY|CREDENTIALS)[A-Z0-9_]*)=([^\s]+)/gi,
    "$1=<redacted>",
  );

  result = redactAuthorizationHeaders(result);

  result = result.replace(/(https?:\/\/)([^\s/:@]+):([^\s@]+)@/gi, "$1<redacted>:<redacted>@");

  result = result.replace(
    /([?&](?:code|state|[a-z0-9_.%+-]*(?:token|secret|password|pass|key|credentials|verifier)[a-z0-9_.%+-]*)=)([^&#\s"']*)/gi,
    "$1<redacted>",
  );

  result = result.replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "<redacted>");
  result = result.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "<redacted>");

  return result;
}
