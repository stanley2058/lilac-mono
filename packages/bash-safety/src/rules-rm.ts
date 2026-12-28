import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, normalize, resolve } from "node:path";

import { Panic, Result, TaggedError, type Result as ResultType } from "better-result";

import { extractPositionals } from "./rules-filesystem";
import { bashSafetyViolation, type BashSafetyViolation } from "./types";

const REASON_RM_RF =
  "recursive rm outside cwd is blocked. Use explicit paths within the current directory, or delete manually.";
const REASON_RM_RF_ROOT_HOME =
  "recursive rm targeting root or home directory is extremely dangerous and always blocked.";
const HINT_LITERAL_CHILD_DELETE =
  "Select the intended parent as cwd and remove a literal child path within it.";
const HINT_ROOT_HOME_DELETE =
  "Target a specific child path inside the selected cwd; root and home cannot be removed.";
const ROOT_OR_HOME_TARGET_RE = /^(?:\/\*?|(?:~|\$HOME|\$\{HOME\})(?:\/\*?)?)$/u;

export interface AnalyzeRmOptions {
  cwd?: string;
  originalCwd?: string;
  paranoid?: boolean;
  allowTmpdirVar?: boolean;
  tmpdirOverridden?: boolean;
  remoteHome?: string;
}

interface RmContext {
  readonly anchoredCwd: string | null;
  readonly resolvedCwd: string | null;
  readonly paranoid: boolean;
  readonly trustTmpdirVar: boolean;
  readonly remoteHome: string | undefined;
}

class RmPathResolutionFailed extends TaggedError("RmPathResolutionFailed")<{
  readonly cause: unknown;
  readonly message: string;
}> {}

interface ResolvedRmPaths {
  readonly cwd: string;
  readonly target: string;
}

function resolveRmPaths(
  cwd: string,
  target: string,
): ResultType<ResolvedRmPaths, RmPathResolutionFailed> {
  const captured = Result.try({
    try: () => ({ cwd: realpathSync(cwd), target: realpathSync(resolve(cwd, target)) }),
    catch: (cause) => ({ cause }),
  });
  if (captured.isErr()) {
    if (Panic.is(captured.error.cause)) throw captured.error.cause;
    return Result.err(
      new RmPathResolutionFailed({
        cause: captured.error.cause,
        message: "rm target paths could not be resolved",
      }),
    );
  }
  return Result.ok(captured.value);
}

/** Expects a command that already has a recursive flag. */
export function analyzeRm(
  tokens: readonly string[],
  options: AnalyzeRmOptions = {},
): BashSafetyViolation | null {
  const {
    cwd,
    originalCwd,
    paranoid = false,
    allowTmpdirVar = true,
    tmpdirOverridden = false,
    remoteHome,
  } = options;
  const ctx: RmContext = {
    anchoredCwd: originalCwd ?? cwd ?? null,
    resolvedCwd: cwd ?? null,
    paranoid,
    trustTmpdirVar: allowTmpdirVar && !tmpdirOverridden,
    remoteHome,
  };

  for (const target of extractPositionals(tokens)) {
    const violation = analyzeRmTarget(target, ctx);
    if (violation) return violation;
  }
  return null;
}

function analyzeRmTarget(
  target: string,
  { anchoredCwd, resolvedCwd, paranoid, trustTmpdirVar, remoteHome }: RmContext,
): BashSafetyViolation | null {
  if (ROOT_OR_HOME_TARGET_RE.test(target.trim())) return rootOrHomeViolation();
  // A remote command starts in the home directory by default, so only the removal of all of it is blocked.
  if (remoteHome && resolvedCwd && isEverythingIn(remoteHome, resolve(resolvedCwd, target)))
    return rootOrHomeViolation();
  if (anchoredCwd && isCwdSelfTarget(target, anchoredCwd, resolvedCwd)) return cwdSelfViolation();
  if (isTempTarget(target, trustTmpdirVar)) return null;
  if (!resolvedCwd && !target.startsWith("/")) {
    const isCwdOrParent = ["*", ".", "./", "..", "./*", "../*"].includes(target);
    return isCwdOrParent ? cwdSelfViolation() : null;
  }

  const isWithinCwd =
    !!anchoredCwd && !!resolvedCwd && isTargetWithinCwd(target, anchoredCwd, resolvedCwd);
  if (
    resolvedCwd &&
    !isWithinCwd &&
    !target.includes("..") &&
    isTempTarget(resolve(resolvedCwd, target), trustTmpdirVar)
  ) {
    return null;
  }
  if (anchoredCwd && isHomeDirectory(anchoredCwd)) return rootOrHomeViolation();
  if (!isWithinCwd) {
    return bashSafetyViolation("delete_outside_cwd", REASON_RM_RF, HINT_LITERAL_CHILD_DELETE);
  }
  if (!paranoid) return null;
  return bashSafetyViolation(
    "paranoid_recursive_delete",
    `${REASON_RM_RF} (PARANOID_RM enabled)`,
    HINT_LITERAL_CHILD_DELETE,
  );
}

function rootOrHomeViolation(): BashSafetyViolation {
  return bashSafetyViolation("delete_root_or_home", REASON_RM_RF_ROOT_HOME, HINT_ROOT_HOME_DELETE);
}

function cwdSelfViolation(): BashSafetyViolation {
  return bashSafetyViolation("delete_current_cwd", REASON_RM_RF, HINT_LITERAL_CHILD_DELETE);
}

/** Whether the path is a glob for all names in the directory, such as `*`, `?*` or `.[!.]*`. */
export function isEverythingIn(directory: string, path: string): boolean {
  const glob = basename(path).replace(/\[[!^][^\]]+\]/gu, "?");
  return dirname(path) === directory && /^\.?\?*\*[*?]*$/u.test(glob);
}

export function isTempTarget(path: string, allowTmpdirVar: boolean): boolean {
  const normalized = path.trim();

  if (normalized.includes("..")) {
    return false;
  }

  if (normalized === "/tmp" || normalized.startsWith("/tmp/")) {
    return true;
  }

  if (normalized === "/var/tmp" || normalized.startsWith("/var/tmp/")) {
    return true;
  }

  const systemTmpdir = tmpdir();
  if (normalized.startsWith(`${systemTmpdir}/`) || normalized === systemTmpdir) {
    return true;
  }

  if (allowTmpdirVar) {
    if (normalized === "$TMPDIR" || normalized.startsWith("$TMPDIR/")) {
      return true;
    }

    if (normalized === "${TMPDIR}" || normalized.startsWith("${TMPDIR}/")) {
      return true;
    }
  }

  return false;
}

function isHomeDirectory(directory: string): boolean {
  return normalize(directory) === normalize(process.env.HOME ?? homedir());
}

function isCwdSelfTarget(target: string, cwd: string, effectiveCwd: string | null): boolean {
  if (target === "." || target === "./") {
    return true;
  }

  if (!effectiveCwd) return false;
  const resolvedTarget = resolve(effectiveCwd, target);
  const resolvedPaths = resolveRmPaths(cwd, resolvedTarget);
  if (resolvedPaths.isErr()) {
    // Missing paths cannot be canonicalized, so preserve the lexical fallback.
    const resolved = resolvedTarget;
    const normalizedCwd = normalize(cwd);
    return resolved === normalizedCwd;
  }
  return resolvedPaths.value.target === resolvedPaths.value.cwd;
}

function isTargetWithinCwd(target: string, originalCwd: string, effectiveCwd: string): boolean {
  if (/^~|^\.\.\/|[$`]/u.test(target)) return false;
  const resolved = resolve(effectiveCwd, target);
  const cwd = normalize(originalCwd);
  return resolved === cwd || resolved.startsWith(`${cwd}/`);
}
