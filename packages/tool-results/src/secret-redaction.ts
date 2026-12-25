import { redactAuthorizationHeaders } from "./authorization-redactor";
import { redactLiteralSecrets, REDACTION_PLACEHOLDER } from "./literal-redactor";

export { redactLiteralSecrets } from "./literal-redactor";

const SENSITIVE_PREVIEW_KEY =
  /^(?:authorization|access|refresh|code|pkceverifier|pem|keypath)$|(?:apikey|token|secret|password|passphrase|privatekey|privatekeypem|cookie|credentials?)$/;

/** Whether a log preview must mask the value stored under this object key. */
export function isSensitivePreviewKey(key: string): boolean {
  return SENSITIVE_PREVIEW_KEY.test(key.toLowerCase().replaceAll(/[-_]/g, ""));
}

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

/** What stands between `=` and a value, as in `KEY="a"`, `KEY=\"a\"`, or `key=b'a'`. */
export const SECRET_VALUE_OPENING = String.raw`[\\$=(\[{bfru"']*`;
export const SECRET_VALUE_BODY = String.raw`[^\s"'&]*`;
/** In a URL, `#` starts the fragment, which is not a part of the value. */
export const SECRET_QUERY_VALUE_BODY = String.raw`[^\s"'&#]*`;
const SECRET_QUERY_NAME = String.raw`[?&](?=(?:code|state)=|[a-z0-9_.%+-]*(?:token|secret|pass|key|credentials|verifier))[a-z0-9_.%+-]+=`;

/** Parts of a name that is no JSX prop, as in `API_KEY={a}`. */
export const NON_PROP_NAME_PART = "(?:_|TOKEN|SECRET|PASS|CREDENTIALS)";
/** `key={id}` or `onKeyDown={...}` in JSX. Only a string in the braces can be a secret, as in `apiKey={"a"}`. */
const PROP_OPENING = String.raw`(?<=\b(?-i:[a-z])[A-Z0-9_]*=)(?<!${NON_PROP_NAME_PART}[A-Z0-9_]*=)\{`;
const SECRET_ASSIGNMENT = new RegExp(
  String.raw`(?<![?&])\b([A-Z0-9_]+=(?<=(?:TOKEN|SECRET|PASS|KEY|CREDENTIALS)[A-Z0-9_]*=)` +
    String.raw`(?:${PROP_OPENING}(?=["'\\])|(?!${PROP_OPENING})))(?=\S)` +
    SECRET_VALUE_OPENING +
    SECRET_VALUE_BODY,
  "giu",
);
/** A `#` outside the query of a URL, as in the form body `user=a&password=b#c`. */
const HASH_IN_VALUE = String.raw`#(?<!://[^\s"'?#]*\?[^\s"'#]*#)`;
const SECRET_QUERY_PARAMETER = new RegExp(
  `(${SECRET_QUERY_NAME})${SECRET_VALUE_OPENING}${SECRET_QUERY_VALUE_BODY}` +
    `(?:${HASH_IN_VALUE}${SECRET_QUERY_VALUE_BODY})*`,
  "gi",
);

/** The text after the line numbers of a diff hunk, which repeats a line of the file. */
const HUNK_HEADING = /(?<!@)(@@+ [-+,\d ]+ @@+ )(.+)$/gm;
/** Git cuts a heading at 80 bytes, `diff -p` at 40, and the diff of a merge at 39. */
const HEADING_LIMITS: readonly number[] = [40, 80];
/** A cut inside a character shortens the heading by up to this much. Some cuts leave U+FFFD for the character. */
const LONGEST_CHARACTER_BYTES = 4;
/** Not a port, as in `http://localhost:3000'` or `http://localhost:${port}`. */
const CUT_URL_PASSWORD = /(https?:\/\/)[^\s/:@[]+:(?!\d{1,5}['`);,]*$|\$\{)[^\s/?#"@]+$/i;

/** A masked secret hides the original length, so its heading counts as cut. */
function mayBeCut(heading: string): boolean {
  if (heading.includes(REDACTION_PLACEHOLDER)) return true;
  const bytes = Buffer.byteLength(heading.replace(/\uFFFD+$/, ""));
  return HEADING_LIMITS.some((limit) => bytes <= limit && bytes >= limit - LONGEST_CHARACTER_BYTES);
}

function redactCutHeading(match: string, lineNumbers: string, heading: string): string {
  if (!mayBeCut(heading)) return match;
  return lineNumbers + heading.replace(CUT_URL_PASSWORD, "$1<redacted>:<redacted>");
}

export function redactSecrets(
  text: string,
  literalSecrets: readonly string[] = [],
  redactHeaders: (text: string) => string = redactAuthorizationHeaders,
): string {
  let result = redactLiteralSecrets(text, literalSecrets);

  // Each expression reads a run of characters once, however often a part of it repeats in the run.
  result = result.replace(SECRET_ASSIGNMENT, "$1<redacted>");

  result = redactHeaders(result);

  result = result.replace(
    /(https?:\/\/)[^\s/:@]+:[^\s@]+(@?)/gi,
    (match: string, scheme: string, at: string) => (at ? `${scheme}<redacted>:<redacted>@` : match),
  );

  result = result.replace(HUNK_HEADING, redactCutHeading);

  result = result.replace(SECRET_QUERY_PARAMETER, "$1<redacted>");

  return result.replace(
    /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{8,}|sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{8,})\b/g,
    "<redacted>",
  );
}
