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

/** A header whose value reaches the end of its line, so the next line can continue it. */
type OpenAuthorizationHeader = { readonly line: string; readonly quoted: boolean };

function redactAuthorizationHeaders(text: string): string {
  if (!/authorization/i.test(text)) return text;

  const linesAndBreaks = text.split(/(\r\n|[\r\n\u2028\u2029])/);
  let header: OpenAuthorizationHeader | null = null;
  for (let index = 0; index < linesAndBreaks.length; index += 2) {
    const line = linesAndBreaks[index] ?? "";
    const continued = header && continuesAuthorizationHeader(line, header) ? header : null;
    const wrapped = continued ? (/^[^'"]*/.exec(line)?.[0] ?? "") : "";
    const rest = line.slice(wrapped.length);
    const redacted = rest.replace(/(authorization\s*:\s*)[^'"]+/gi, "$1<redacted>");
    linesAndBreaks[index] = wrapped.replace(/\S.*/, "<redacted>") + redacted;
    if (continued && rest === "") continue;

    header = openAuthorizationHeader(redacted, continued?.line ?? line);
  }
  return linesAndBreaks.join("");
}

function openAuthorizationHeader(text: string, line: string): OpenAuthorizationHeader | null {
  const opened = /(['"]?)(?:proxy-|x-)?authorization\s*:[^'"]*$/i.exec(text);
  return opened ? { line, quoted: opened[1] !== "" } : null;
}

/**
 * A wrapped value is indented deeper than its header's line, or stays inside the header's quotes.
 * Both lines can start with the same marker, such as `> `, or with different line numbers or diff signs.
 */
function continuesAuthorizationHeader(line: string, header: OpenAuthorizationHeader): boolean {
  if (header.quoted && /^\s/.test(line)) return true;

  let column = 0;
  while (column < line.length && isSameMarker(line.charAt(column), header.line.charAt(column))) {
    column += 1;
  }
  const startsHeaderText =
    !/[a-z]$/i.test(header.line.slice(0, column)) && !/[<>|*]/.test(header.line.charAt(column));
  return startsHeaderText && /\s/.test(line.charAt(column));
}

function isSameMarker(left: string, right: string): boolean {
  return left === right || (/[\s\d:+-]/.test(left) && /[\s\d:+-]/.test(right));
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
