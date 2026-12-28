import type { AnalyzeOptions } from "../types";
import { bashSafetyViolation, type BashSafetyCode, type BashSafetyViolation } from "../types";
import { analyzeDestructiveFilesystemCommand } from "../rules-filesystem";
import { analyzeGit } from "../rules-git";
import { analyzeRm } from "../rules-rm";
import { DYNAMIC_EXPANSION_MARKER } from "../shell";

import { hasRecursiveFlag, hasRecursiveForceFlags } from "./rm-flags";

interface Step {
  readonly word: RegExp;
  /** What must not occur between the word before and this one. */
  readonly barrier: RegExp;
}

function inOneCommand(...words: readonly RegExp[]): readonly Step[] {
  return words.map((word) => ({ word, barrier: /[\n;|&)]/gu }));
}

const GIT = /\bgit\b/giu;

const DANGEROUS_TEXT_PATTERNS: ReadonlyArray<{
  steps: readonly Step[];
  code: BashSafetyCode;
  reason: string;
}> = [
  {
    steps: inOneCommand(GIT, /\breset\s+--hard\b/giu),
    code: "dangerous_git_operation",
    reason: "git reset --hard",
  },
  {
    steps: inOneCommand(GIT, /\breset\s+--merge\b/giu),
    code: "dangerous_git_operation",
    reason: "git reset --merge",
  },
  {
    steps: inOneCommand(GIT, /\bclean\b/giu, /--force\b/giu),
    code: "dangerous_git_operation",
    reason: "git clean -f",
  },
  {
    steps: [...inOneCommand(GIT, /\bclean\b/giu, /-/gu), { word: /f\b/giu, barrier: /\s/gu }],
    code: "dangerous_git_operation",
    reason: "git clean -f",
  },
  {
    steps: inOneCommand(/\bgit\b/gu, /\bbranch\b/gu, /\s-(?=[A-Za-z]*D)[A-Za-z]+\b/gu),
    code: "dangerous_git_operation",
    reason: "git branch -D",
  },
  {
    steps: inOneCommand(GIT, /\bstash\s+(?:drop|clear)\b/giu),
    code: "dangerous_git_operation",
    reason: "git stash drop/clear",
  },
  {
    steps: inOneCommand(GIT, /\bpush\b/giu, /\s-(?=[A-Za-z]*f)[A-Za-z]+\b|--force(?![-A-Za-z])/giu),
    code: "dangerous_git_operation",
    reason: "git push --force",
  },
  {
    steps: inOneCommand(GIT, /\brestore\b/giu, /--worktree|\s-W\b/giu),
    code: "dangerous_git_operation",
    reason: "git restore --worktree",
  },
  {
    // The last `restore` of a command decides, so the search from each one ends at the next.
    steps: inOneCommand(GIT, /\brestore\b(?![^\n;|&)]*?(?:--staged|\brestore\b))/giu),
    code: "dangerous_git_operation",
    reason: "git restore",
  },
  {
    steps: inOneCommand(GIT, /\bcheckout\b/giu, /\s--(?=\s|$)/giu),
    code: "dangerous_git_operation",
    reason: "git checkout --",
  },
  {
    steps: inOneCommand(GIT, /\bcheckout\b/giu, /--pathspec-from-file(?:=|\b)/giu),
    code: "dangerous_git_operation",
    reason: "git checkout --pathspec-from-file",
  },
  {
    steps: inOneCommand(GIT, /\bworktree\s+remove\b/giu, /\s-f\b|--force\b/giu),
    code: "dangerous_git_operation",
    reason: "git worktree remove --force",
  },
  {
    steps: [
      { word: /\bfind\b/giu, barrier: /[\n;|&]/gu },
      { word: /\s-delete\b/giu, barrier: /[\n;|&]/gu },
    ],
    code: "find_delete",
    reason: "find -delete",
  },
];

/**
 * Whether the words occur in this order with no barrier between two of them. One expression for all of
 * them would try each pair of words, which takes seconds for a long text that repeats one.
 */
function hasSteps(text: string, [first, ...rest]: readonly Step[]): boolean {
  if (!first) return false;
  let ends = Array.from(text.matchAll(first.word), (match) => match.index + match[0].length);
  for (const { word, barrier } of rest) {
    if (ends.length === 0) return false;
    ends = nextEnds(text, word, ends, barrier);
  }
  return ends.length > 0;
}

function nextEnds(text: string, word: RegExp, previous: readonly number[], barrier: RegExp) {
  const barriers = Array.from(text.matchAll(barrier), (match) => match.index);
  const ends: number[] = [];
  let passedEnds = 0;
  let passedBarriers = 0;
  for (const match of text.matchAll(word)) {
    while ((previous[passedEnds] ?? Infinity) <= match.index) passedEnds += 1;
    while ((barriers[passedBarriers] ?? Infinity) < match.index) passedBarriers += 1;
    const nearestEnd = previous[passedEnds - 1] ?? -1;
    const nearestBarrier = barriers[passedBarriers - 1] ?? -1;
    if (nearestEnd > nearestBarrier) ends.push(match.index + match[0].length);
  }
  return ends;
}

export function dangerousReasonInText(
  text: string,
  options: Pick<
    AnalyzeOptions,
    "allowTmpdirVar" | "cwd" | "onOtherHost" | "paranoidRm" | "remoteHome"
  > = {},
): BashSafetyViolation | null {
  for (const match of text.matchAll(/\brm\b([^\n;|&)]*)/giu)) {
    const tokens = ["rm", ...tokenizeStaticText(match[1] ?? "")];
    const filesystemReason = analyzeDestructiveFilesystemCommand(
      tokens,
      options.cwd,
      options.onOtherHost,
    );
    if (filesystemReason) return filesystemReason;
    if (!hasRecursiveFlag(tokens)) continue;
    const hasDynamicTarget = hasDynamicRmOperand(tokens);
    if (hasDynamicTarget) {
      if (hasRecursiveForceFlags(tokens)) {
        return bashSafetyViolation(
          "dynamic_recursive_delete",
          "rm -rf with a dynamic target is blocked because the deletion scope cannot be verified.",
          "Remove known literal child paths, then use rmdir for an empty directory.",
        );
      }
    }
    const reason = analyzeRm(withoutDynamicRmOperands(tokens), {
      cwd: options.cwd,
      originalCwd: options.cwd,
      paranoid: options.paranoidRm,
      allowTmpdirVar: options.allowTmpdirVar,
      remoteHome: options.remoteHome,
    });
    if (reason) return reason;
  }

  for (const match of text.matchAll(/\bgit\b([^\n;|&)]*)/giu)) {
    const reason = analyzeGit(["git", ...tokenizeStaticText(match[1] ?? "")]);
    if (reason) return reason;
  }

  for (const match of text.matchAll(
    /\b(cp|dd|install|ln|mkfs(?:\.[a-z0-9_-]+)?|mke2fs|mkdosfs|mkntfs|mv|rmdir|shred|tee|truncate)\b([^\n;|&)]*)/giu,
  )) {
    const command = match[1];
    if (!command) continue;
    const reason = analyzeDestructiveFilesystemCommand(
      [command, ...tokenizeStaticText(match[2] ?? "")],
      options.cwd,
      options.onOtherHost,
    );
    if (reason) return reason;
  }

  for (const { steps, code, reason } of DANGEROUS_TEXT_PATTERNS) {
    if (hasSteps(text, steps)) return bashSafetyViolation(code, reason);
  }
  return null;
}

/**
 * A quote ends at the first `"` without a backslash, or else at the last one. No character of the first
 * form can be read in two ways, because the time would double with each backslash.
 */
const STATIC_TOKEN = /"(?:\\.|[^"\\]|\\(?!.))*"|"[^]*"|'[^']*'|[^\s]+/gu;

function tokenizeStaticText(text: string): string[] {
  return Array.from(text.matchAll(STATIC_TOKEN), (match) =>
    markDynamicText(stripMatchingQuotes(match[0] ?? "")),
  );
}

function stripMatchingQuotes(token: string): string {
  if (
    token.length >= 2 &&
    ((token.startsWith('"') && token.endsWith('"')) ||
      (token.startsWith("'") && token.endsWith("'")))
  ) {
    return token.slice(1, -1);
  }
  return token;
}

function markDynamicText(token: string): string {
  const dynamicIndex = token.search(/[$`]/u);
  return dynamicIndex === -1 ? token : `${token.slice(0, dynamicIndex)}${DYNAMIC_EXPANSION_MARKER}`;
}

function hasDynamicRmOperand(tokens: readonly string[]): boolean {
  return withoutDynamicRmOperands(tokens).length !== tokens.length;
}

function withoutDynamicRmOperands(tokens: readonly string[]): string[] {
  const result: string[] = [];
  let pastDoubleDash = false;
  for (const token of tokens) {
    if (token === "--") {
      pastDoubleDash = true;
      result.push(token);
      continue;
    }
    const markerIndex = token.indexOf(DYNAMIC_EXPANSION_MARKER);
    const staticPrefix = markerIndex === -1 ? token : token.slice(0, markerIndex);
    if (markerIndex !== -1 && (pastDoubleDash || !staticPrefix.startsWith("-"))) continue;
    result.push(token);
  }
  return result;
}
