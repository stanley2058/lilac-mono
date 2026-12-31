export type StatementInfo = {
  /** `begin` takes the lock for writing. A `change` lasts on its own unless a transaction is open. */
  readonly kind: "begin" | "commit" | "rollback" | "change" | "other";
  /** What it does and to which table, for the keys of decisions and for traces. */
  readonly label: string;
  /** What it makes unless it is there, which is most often the case. */
  readonly creates?: string;
  /** Set by the statement that changes how long a locked database is waited for. */
  readonly busyTimeoutMs?: number;
};

const COMMENTS = /--[^\n]*|\/\*[\s\S]*?\*\//gu;
const CHANGES = /^(?:INSERT|REPLACE|UPDATE|DELETE|CREATE|DROP|ALTER|VACUUM|WITH)\b/iu;
const CHANGE_OF_COMMON_TABLE = /\b(?:INSERT|REPLACE|UPDATE|DELETE)\b/iu;
const CHANGING_PRAGMA = /^PRAGMA\s+user_version\s*=/iu;
const BUSY_TIMEOUT = /^PRAGMA\s+busy_timeout\s*=\s*(\d+)/iu;
const CREATES = /^CREATE\s[\s\w]*?\bIF\s+NOT\s+EXISTS\s+["'`[]?(\w+)/iu;
const TABLE =
  /\b(?:INTO|UPDATE(?:\s+OR\s+\w+)?|FROM|TABLE|INDEX|TRIGGER|VIEW|PRAGMA)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?["'`[]?(\w+)/iu;
/** What ends a statement, or hides a semicolon that does not. */
const TOKENS =
  /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|\bBEGIN\b|\bCASE\b|\bEND\b|;/giu;

const TRIGGER = /^\s*CREATE\s+(?:TEMP\w*\s+)?TRIGGER\b/iu;

const known = new Map<string, StatementInfo>();
/** Statements that production builds from values would otherwise fill the memory of a long campaign. */
const KNOWN_LIMIT = 5_000;

export function describeStatement(sql: string): StatementInfo {
  const found = known.get(sql);
  if (found) return found;
  if (known.size >= KNOWN_LIMIT) known.clear();
  const described = describe(sql.replace(COMMENTS, " ").trim());
  known.set(sql, described);
  return described;
}

function describe(sql: string): StatementInfo {
  const verb = /^\w*/u.exec(sql)![0].toUpperCase();
  const label = `${verb} ${TABLE.exec(sql)?.[1] ?? ""}`.trim();
  const busyTimeout = BUSY_TIMEOUT.exec(sql)?.[1];
  switch (true) {
    case /^BEGIN\s+(?:IMMEDIATE|EXCLUSIVE)/iu.test(sql):
      return { kind: "begin", label };
    case verb === "COMMIT" || verb === "END":
      return { kind: "commit", label };
    case verb === "ROLLBACK":
      return { kind: "rollback", label };
    case busyTimeout !== undefined:
      return { kind: "other", label, busyTimeoutMs: Number(busyTimeout) };
    case verb === "WITH" && !CHANGE_OF_COMMON_TABLE.test(sql):
      return { kind: "other", label };
    case CHANGES.test(sql) || CHANGING_PRAGMA.test(sql):
      return { kind: "change", label, creates: CREATES.exec(sql)?.[1] };
    default:
      return { kind: "other", label };
  }
}

/** The statements of a script, because each one outside a transaction commits on its own. */
export function splitStatements(script: string): readonly string[] {
  if (!script.slice(0, script.trimEnd().length - 1).includes(";")) return [script];
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  for (const { 0: token, index } of script.matchAll(TOKENS)) {
    const isTrigger = TRIGGER.test(script.slice(start, index).replace(COMMENTS, " "));
    switch (token.toUpperCase()) {
      case "BEGIN":
      case "CASE":
        if (isTrigger) depth += 1;
        break;
      case "END":
        if (isTrigger) depth -= 1;
        break;
      case ";":
        if (depth > 0) break;
        parts.push(script.slice(start, index));
        start = index + 1;
    }
  }
  parts.push(script.slice(start));
  return parts.filter((part) => part.replace(COMMENTS, " ").trim() !== "");
}
