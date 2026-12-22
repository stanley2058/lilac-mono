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

/** What a tool prints before each line: `file:12:` or `file-` from grep, or `12<tab>` from `cat -n`. */
type LineSource = { readonly file: string; readonly separator: RegExp };

type TextLayout = { readonly marker: string; readonly diffSign: string; readonly indent: string };

/** A header whose value reaches the end of its line, so the next line can continue it. */
type OpenAuthorizationHeader = {
  readonly textBefore: string;
  readonly quoted: boolean;
  readonly source: LineSource;
  readonly layout: TextLayout;
};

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

    header = openAuthorizationHeader(redacted, line, continued);
  }
  return linesAndBreaks.join("");
}

function openAuthorizationHeader(
  text: string,
  line: string,
  continued: OpenAuthorizationHeader | null,
): OpenAuthorizationHeader | null {
  const opened = /^(.*?)(['"]?)(?:proxy-|x-)?authorization\s*:[^'"]*$/i.exec(text);
  if (!opened) return null;
  const [, before = "", quote = ""] = opened;
  if (continued) return { ...continued, quoted: quote !== "" };
  const source = lineSource(line);
  return {
    textBefore: before + quote,
    quoted: quote !== "",
    source,
    layout: textLayout(withoutSource(line, source) ?? line),
  };
}

/** A wrapped value is indented deeper than its header's line, or stays inside the header's quotes. */
function continuesAuthorizationHeader(line: string, header: OpenAuthorizationHeader): boolean {
  const startsIndented = /^\s/.test(line);
  if (header.quoted && startsIndented) return true;
  const { textBefore } = header;
  if (line.startsWith(textBefore) && /\s/.test(line.charAt(textBefore.length))) return true;

  const text = withoutSource(line, header.source);
  if (text === null) return startsIndented;
  const { marker, diffSign, indent } = header.layout;
  const next = textLayout(text);
  if (next.marker !== marker) return false;
  // A removed header does not continue in an added line, but an unchanged one continues in both.
  const isDiff = diffSign !== "" || indent.startsWith(" ");
  if (next.diffSign && (!isDiff || (diffSign && next.diffSign !== diffSign))) return false;
  return !indent.startsWith(next.indent);
}

function lineSource(headerLine: string): LineSource {
  const numberedFile = /^(\S*)[:-]\d+[:-]/.exec(headerLine);
  if (numberedFile) return { file: numberedFile[1] ?? "", separator: /^[:-]\d+[:-]/ };
  const number = /^\d+[:-]|^\s*\d+\t/;
  if (number.test(headerLine)) return { file: "", separator: number };
  const file = /^(?!\W*(?:proxy-|x-)?authorization\s*:)([^\s:]+):/i.exec(headerLine);
  return file ? { file: file[1] ?? "", separator: /^[:-]/ } : { file: "", separator: /^/ };
}

function withoutSource(line: string, source: LineSource): string | null {
  if (!line.startsWith(source.file)) return null;
  const text = line.slice(source.file.length);
  const separator = source.separator.exec(text);
  return separator ? text.slice(separator[0].length) : null;
}

/** The marker is the `> ` or `| ` that `curl -v` and quoted text repeat on every line. */
function textLayout(text: string): TextLayout {
  const [, marker = "", diffSign = "", space = ""] = /^([<>|*]?)([+-]?)(\s*)/.exec(text) ?? [];
  return { marker, diffSign, indent: diffSign ? ` ${space}` : space };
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
