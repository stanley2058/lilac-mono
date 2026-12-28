import {
  type AnalyzeOptions,
  bashSafetyViolation,
  type BashSafetyViolation,
  INTERPRETERS,
  PARANOID_INTERPRETERS_SUFFIX,
  SHELL_WRAPPERS,
} from "../types";
import { isAbsolute, relative, resolve, sep } from "node:path";

import { analyzeGit } from "../rules-git";
import { analyzeDestructiveFilesystemCommand } from "../rules-filesystem";
import { analyzeRm } from "../rules-rm";
import {
  DYNAMIC_EXPANSION_MARKER,
  GLOB_EXPANSION_MARKER,
  getBasename,
  hasDynamicExpansion,
  hasUnknownPathRoot,
  normalizeCommandToken,
  stripExpansionMarkers,
  stripEnvAssignmentsWithInfo,
  stripWrappersWithInfo,
} from "../shell";

import { analyzeFind } from "./find";
import { extractInterpreterCodeArg } from "./interpreters";
import { analyzeParallel } from "./parallel";
import { hasRecursiveFlag, hasRecursiveForceFlags } from "./rm-flags";
import { extractDashCArg, extractWatchCommand } from "./shell-wrappers";
import { isTmpdirOverriddenToNonTemp } from "./tmpdir";
import { analyzeXargs } from "./xargs";

const REASON_INTERPRETER_BLOCKED = "Interpreter one-liners are blocked in paranoid mode.";
const REASON_DYNAMIC_RM_TARGET =
  "rm -rf with a dynamic target is blocked because the deletion scope cannot be verified.";

const COMMAND_PREFIX_KEYWORDS = new Set([
  "{",
  "do",
  "then",
  "else",
  "elif",
  "if",
  "while",
  "until",
  "!",
]);
type ExecutionWrapper = {
  /** Options that take the next token as their value. */
  readonly value?: RegExp;
  /** Options that are complete in one token. */
  readonly flag?: RegExp;
  readonly hasOperand?: boolean;
};

/**
 * Commands that run their arguments as a command. An option that is not listed here, such as
 * `--help` or `chrt --pid`, means that the wrapper runs nothing or that its syntax is unknown.
 */
const EXECUTION_WRAPPERS = new Map<string, ExecutionWrapper>([
  ["builtin", {}],
  [
    "chrt",
    {
      value: /^(?:-[abdefimoRrv]*[TPD]|--sched-(?:runtime|period|deadline))$/u,
      flag: /^(?:-[abdefimoRrv]+$|-[abdefimoRrv]*[TPD].|--sched-(?:runtime|period|deadline)=|--(?:all-tasks|max|verbose|batch|deadline|ext|fifo|idle|other|rr|reset-on-fork)$)/u,
    },
  ],
  ["exec", { value: /^-a$/u, flag: /^-[cl]+$/u }],
  [
    "ionice",
    {
      value: /^(?:-[cnpPu]|--(?:class|classdata|pid|pgid|uid))$/u,
      flag: /^(?:-t$|--ignore$|-[cnpPu].|--(?:class|classdata|pid|pgid|uid)=)/u,
    },
  ],
  ["nice", { value: /^(?:-n|--adjustment)$/u, flag: /^(?:-n.|-\d+$|--adjustment=)/u }],
  ["nohup", {}],
  ["setsid", { flag: /^(?:-[cfw]+|--ctty|--fork|--wait)$/u }],
  [
    "stdbuf",
    {
      value: /^(?:-[ioe]|--(?:input|output|error))$/u,
      flag: /^(?:-[ioe].|--(?:input|output|error)=)/u,
    },
  ],
  [
    "time",
    {
      value: /^(?:-[fo]|--(?:format|output))$/u,
      flag: /^(?:-[fo].|-[apqv]+$|--(?:format|output)=)/u,
    },
  ],
  [
    "timeout",
    {
      value: /^(?:-[ks]|--(?:kill-after|signal))$/u,
      flag: /^(?:-[ks].|--(?:kill-after|signal)=|--(?:foreground|preserve-status|verbose)$)/u,
      hasOperand: true,
    },
  ],
]);
const SENSITIVE_TOKEN_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /private-keys-v1\.d\b/i, reason: "access to GPG private keys" },
  { re: /(^|\/|\\)secret\/(gnupg)(\/|$)/i, reason: "access to agent GNUPGHOME" },
  { re: /(^|\/|\\)\.ssh(\/|$)/i, reason: "access to ~/.ssh" },
  { re: /(^|\/|\\)\.aws(\/|$)/i, reason: "access to ~/.aws" },
  { re: /(^|\/|\\)\.gnupg(\/|$)/i, reason: "access to ~/.gnupg" },
  {
    re: /\$\{?GNUPGHOME\}?\//i,
    reason: "access to agent GNUPGHOME via $GNUPGHOME",
  },
  {
    re: /github-app\.private-key\.pem\b/i,
    reason: "access to GitHub App private key",
  },
  {
    re: /github-user-token\.json\b/i,
    reason: "access to GitHub user token secret",
  },
];
const SENSITIVE_PATH_CONSUMERS = new Set([
  ".",
  "ack",
  "ag",
  "awk",
  "base64",
  "bash",
  "cat",
  "chmod",
  "chown",
  "cmp",
  "cp",
  "curl",
  "dd",
  "diff",
  "du",
  "file",
  "find",
  "git",
  "gpg",
  "grep",
  "head",
  "hexdump",
  "install",
  "less",
  "ln",
  "ls",
  "md5sum",
  "more",
  "mv",
  "od",
  "openssl",
  "perl",
  "python",
  "python2",
  "python3",
  "readlink",
  "realpath",
  "rg",
  "rm",
  "rsync",
  "ruby",
  "scp",
  "sed",
  "sha256sum",
  "source",
  "ssh",
  "ssh-add",
  "ssh-keygen",
  "stat",
  "strings",
  "sftp",
  "tail",
  "tar",
  "tee",
  "touch",
  "tree",
  "truncate",
  "unzip",
  "wget",
  "wc",
  "xxd",
  "zip",
]);

export type SegmentAnalyzeOptions = AnalyzeOptions & {
  effectiveCwd: string | null | undefined;
  analyzeNested: (
    command: string,
    effectiveCwd?: string | null | undefined,
  ) => BashSafetyViolation | null;
};

function deriveCwdContext(options: Pick<SegmentAnalyzeOptions, "cwd" | "effectiveCwd">): {
  cwdUnknown: boolean;
  cwdForRm: string | undefined;
  originalCwd: string | undefined;
} {
  const cwdUnknown = options.effectiveCwd === null;
  const cwdForRm = cwdUnknown ? undefined : (options.effectiveCwd ?? options.cwd);
  const originalCwd = options.cwd;
  return { cwdUnknown, cwdForRm, originalCwd };
}

export function analyzeSegment(
  tokens: string[],
  options: SegmentAnalyzeOptions,
): BashSafetyViolation | null {
  if (tokens.length === 0) {
    return null;
  }

  const { tokens: strippedEnv, envAssignments: leadingEnvAssignments } =
    stripEnvAssignmentsWithInfo(tokens);
  const wrapperResult = stripWrappersWithInfo(strippedEnv);
  const stripped = wrapperResult.tokens;
  const wrapperEnvAssignments = wrapperResult.envAssignments;
  const commandEffectiveCwd = resolveChildCwd(
    options.effectiveCwd,
    options.cwd,
    wrapperResult.childCwd,
    wrapperResult.childCwdUnknown,
  );

  const envAssignments = new Map(leadingEnvAssignments);
  for (const [k, v] of wrapperEnvAssignments) {
    envAssignments.set(k, v);
  }

  if (stripped.length === 0) {
    return null;
  }

  if (wrapperResult.commandLookupOnly) {
    return analyzeSensitiveTokens(stripped.map(stripExpansionMarkers));
  }

  const commandIndex = commandTokenIndex(stripped);
  if (hasDynamicExpansion(stripped[commandIndex] ?? "")) {
    return null;
  }

  const staticTokens = stripped.map(stripExpansionMarkers);
  const staticCommandIndex = commandTokenIndex(staticTokens);
  const executableTokens = stripped.slice(commandIndex);
  const wrappedCommand = unwrapExecutionWrapper(executableTokens);
  if (wrappedCommand) {
    return analyzeSegment(wrappedCommand, { ...options, effectiveCwd: commandEffectiveCwd });
  }

  const head = staticTokens[0];
  if (!head) {
    return null;
  }

  const normalizedHead = normalizeCommandToken(staticTokens[staticCommandIndex] ?? head);
  const basename = getBasename(head);

  if (SENSITIVE_PATH_CONSUMERS.has(normalizedHead)) {
    const sensitiveReason = analyzeSensitiveTokens(staticTokens);
    if (sensitiveReason) return sensitiveReason;

    const protectedPathReason = analyzeProtectedPathTokens(stripped, {
      cwd: options.cwd,
      effectiveCwd: commandEffectiveCwd,
      protectedPaths: options.protectedPaths,
      inspectAttachedDirectoryOption: normalizedHead === "tar",
    });
    if (protectedPathReason) return protectedPathReason;
  }

  if (normalizedHead === "cd") {
    const protectedPathReason = analyzeProtectedPathTokens(stripped, {
      cwd: options.cwd,
      effectiveCwd: commandEffectiveCwd,
      protectedPaths: options.protectedPaths,
    });
    if (protectedPathReason) return protectedPathReason;
  }

  const { cwdForRm, originalCwd } = deriveCwdContext({
    cwd: options.cwd,
    effectiveCwd: commandEffectiveCwd,
  });

  const allowTmpdirVar =
    (options.allowTmpdirVar ?? true) && !isTmpdirOverriddenToNonTemp(envAssignments);

  const filesystemResult = analyzeDestructiveFilesystemCommand(
    stripped.slice(commandIndex),
    commandEffectiveCwd,
    options.onOtherHost,
  );
  if (filesystemResult) return filesystemResult;

  if (SHELL_WRAPPERS.has(normalizedHead)) {
    const dashCArg = extractDashCArg(stripped);
    if (dashCArg) {
      return options.analyzeNested(dashCArg, commandEffectiveCwd);
    }
  }

  if (normalizedHead === "eval") {
    const payload = stripped.slice(commandIndex + 1).join(" ");
    return payload ? options.analyzeNested(payload, commandEffectiveCwd) : null;
  }

  if (normalizedHead === "trap") {
    const action = extractTrapAction(stripped.slice(commandIndex + 1));
    if (action?.payload && !action.dynamic) {
      return options.analyzeNested(action.payload, commandEffectiveCwd);
    }
  }

  if (normalizedHead === "mapfile" || normalizedHead === "readarray") {
    const callback = extractMapfileCallback(stripped.slice(commandIndex + 1));
    if (callback?.payload && !callback.dynamic) {
      return options.analyzeNested(callback.payload, commandEffectiveCwd);
    }
  }

  if (normalizedHead === "compgen") {
    const command = extractCompgenCommand(stripped.slice(commandIndex + 1));
    if (command?.payload && !command.dynamic) {
      return options.analyzeNested(command.payload, commandEffectiveCwd);
    }
  }

  if (INTERPRETERS.has(normalizedHead)) {
    const codeArg = extractInterpreterCodeArg(staticTokens);
    if (codeArg) {
      if (options.paranoidInterpreters) {
        return bashSafetyViolation(
          "interpreter_one_liner",
          REASON_INTERPRETER_BLOCKED + PARANOID_INTERPRETERS_SUFFIX,
        );
      }
    }
  }

  if (normalizedHead === "busybox" && stripped.length > 1) {
    return analyzeSegment(stripped.slice(1), { ...options, effectiveCwd: commandEffectiveCwd });
  }

  if (normalizedHead === "watch") {
    const child = extractWatchCommand(stripped.slice(commandIndex));
    if (!child || child.length === 0) return null;
    return (
      analyzeSegment(child, { ...options, effectiveCwd: commandEffectiveCwd }) ??
      options.analyzeNested(child.join(" "), commandEffectiveCwd)
    );
  }

  const isGit = basename.toLowerCase() === "git";
  const isRm = basename === "rm";
  const isFind = basename === "find";
  const isXargs = basename === "xargs";
  const isParallel = basename === "parallel";

  if (isGit) {
    const gitResult = analyzeGit(staticTokens);
    if (gitResult) {
      return gitResult;
    }
  }

  if (isRm) {
    if (
      hasRecursiveForceFlags(staticTokens) &&
      hasDynamicRmTarget(stripped.slice(commandIndex + 1))
    ) {
      return bashSafetyViolation(
        "dynamic_recursive_delete",
        REASON_DYNAMIC_RM_TARGET,
        "Remove known literal child paths, then use rmdir for an empty directory.",
      );
    }

    const rmResult = hasRecursiveFlag(stripped)
      ? analyzeRm(
          stripped.filter((token) => !hasUnknownPathRoot(token)).map(stripExpansionMarkers),
          {
            cwd: cwdForRm,
            originalCwd,
            paranoid: options.paranoidRm,
            allowTmpdirVar,
            remoteHome: options.remoteHome,
          },
        )
      : null;

    if (rmResult) {
      return rmResult;
    }
  }

  if (isFind) {
    const findResult = analyzeFind(stripped, {
      cwd: commandEffectiveCwd ?? (commandEffectiveCwd === null ? null : options.cwd),
      originalCwd: options.cwd,
      allowTmpdirVar,
      remoteHome: options.remoteHome,
      analyzeCommand: (command, cwdUnknown) =>
        analyzeSegment(
          command.map((token) => token.replaceAll("{}", DYNAMIC_EXPANSION_MARKER)),
          {
            ...options,
            effectiveCwd: cwdUnknown ? null : commandEffectiveCwd,
          },
        ),
    });
    if (findResult) {
      return findResult;
    }
  }

  if (isXargs) {
    const xargsResult = analyzeXargs(stripped, {
      analyzeCommand: (command) =>
        analyzeSegment(command, {
          ...options,
          effectiveCwd: commandEffectiveCwd,
        }),
    });

    if (xargsResult) {
      return xargsResult;
    }
  }

  if (isParallel) {
    const parallelResult = analyzeParallel(stripped, {
      analyzeNested: options.analyzeNested,
      analyzeCommand: (command) =>
        analyzeSegment(command, {
          ...options,
          effectiveCwd: commandEffectiveCwd,
        }),
    });

    if (parallelResult) {
      return parallelResult;
    }
  }

  return null;
}

function hasDynamicRmTarget(tokens: readonly string[]): boolean {
  let pastDoubleDash = false;
  for (const token of tokens) {
    if (token === "--") {
      pastDoubleDash = true;
      continue;
    }
    if (!hasDynamicExpansion(token.replaceAll(GLOB_EXPANSION_MARKER, ""))) continue;
    const markerIndex = token.indexOf(DYNAMIC_EXPANSION_MARKER);
    const staticPrefix = markerIndex < 0 ? token : token.slice(0, markerIndex);
    if (pastDoubleDash || !staticPrefix.startsWith("-")) return true;
  }
  return false;
}

function resolveChildCwd(
  effectiveCwd: string | null | undefined,
  originalCwd: string | undefined,
  childCwd: string | undefined,
  childCwdUnknown: boolean,
): string | null | undefined {
  if (childCwdUnknown) return null;
  if (childCwd === undefined) return effectiveCwd;
  if (childCwd.startsWith("~")) return null;
  if (isAbsolute(childCwd)) return resolve(childCwd);
  const base = effectiveCwd ?? originalCwd;
  return base ? resolve(base, childCwd) : null;
}

function commandTokenIndex(tokens: readonly string[]): number {
  let commandIndex = 0;
  while (COMMAND_PREFIX_KEYWORDS.has(tokens[commandIndex] ?? "")) commandIndex++;
  return commandIndex;
}

interface EvaluatorPayload {
  payload: string;
  dynamic: boolean;
}

function extractTrapAction(tokens: readonly string[]): EvaluatorPayload | null {
  let i = 0;
  while (tokens[i] === "-l" || tokens[i] === "-p") i++;
  if (tokens[i] === "--") i++;
  const action = tokens[i];
  if (!action || action === "-") return null;
  return {
    payload: stripExpansionMarkers(action),
    dynamic: hasDynamicExpansion(action),
  };
}

function extractMapfileCallback(tokens: readonly string[]): EvaluatorPayload | null {
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === "-C" || token === "--callback") {
      const callback = tokens[i + 1];
      if (!callback) return { payload: "", dynamic: true };
      return {
        payload: stripExpansionMarkers(callback),
        dynamic: hasDynamicExpansion(callback),
      };
    }
    if (token?.startsWith("-C") && token.length > 2) {
      return {
        payload: stripExpansionMarkers(token.slice(2)),
        dynamic: hasDynamicExpansion(token),
      };
    }
    if (token?.startsWith("--callback=")) {
      return {
        payload: stripExpansionMarkers(token.slice("--callback=".length)),
        dynamic: hasDynamicExpansion(token),
      };
    }
  }
  return null;
}

function extractCompgenCommand(tokens: readonly string[]): EvaluatorPayload | null {
  let result: EvaluatorPayload | null = null;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token || token === "--" || !token.startsWith("-")) break;
    if (token.startsWith("--")) continue;
    const commandOptionIndex = token.indexOf("C", 1);
    if (commandOptionIndex < 0) continue;

    const attached = token.slice(commandOptionIndex + 1);
    const command = attached || tokens[i + 1];
    if (!command) continue;
    if (!attached) i++;
    result = {
      payload: stripExpansionMarkers(command),
      dynamic: hasDynamicExpansion(command),
    };
  }
  return result;
}

/**
 * Returns the tokens of the command that a wrapper such as `timeout` runs, which are empty when it
 * runs none. Returns undefined when the tokens do not start with a wrapper.
 */
export function unwrapExecutionWrapper(tokens: readonly string[]): string[] | undefined {
  const name = normalizeCommandToken(stripExpansionMarkers(tokens[0] ?? ""));
  const wrapper = EXECUTION_WRAPPERS.get(name);
  if (!wrapper) return undefined;

  let i = 1;
  for (; tokens[i]?.startsWith("-"); i++) {
    const token = tokens[i] ?? "";
    if (token === "--") {
      i++;
      break;
    }
    if (wrapper.value?.test(token)) {
      i++;
      continue;
    }
    if (!wrapper.flag?.test(token)) return [];
  }
  if (wrapper.hasOperand) i++;
  // The priority of chrt is optional.
  if (name === "chrt" && /^[+-]?\d+$/u.test(tokens[i] ?? "")) i++;
  return tokens.slice(i);
}

export function analyzeSensitiveTokens(tokens: readonly string[]): BashSafetyViolation | null {
  for (const token of tokens) {
    if (!token) continue;
    for (const { re, reason } of SENSITIVE_TOKEN_PATTERNS) {
      if (re.test(token)) {
        return bashSafetyViolation(
          "protected_path",
          reason,
          "Choose a source or destination outside the protected location.",
        );
      }
    }
  }
  return null;
}

export function analyzeProtectedPathTokens(
  tokens: readonly string[],
  options: Pick<SegmentAnalyzeOptions, "cwd" | "effectiveCwd" | "protectedPaths"> & {
    readonly inspectAttachedDirectoryOption?: boolean;
  },
): BashSafetyViolation | null {
  if (!options.protectedPaths || options.protectedPaths.length === 0) return null;

  const effectiveCwd =
    options.effectiveCwd === null ? undefined : (options.effectiveCwd ?? options.cwd);
  const protectedPaths = options.protectedPaths.map((protectedPath) => resolve(protectedPath));

  for (const token of tokens) {
    if (!token || hasDynamicExpansion(token.replaceAll(GLOB_EXPANSION_MARKER, ""))) continue;

    const staticToken = stripExpansionMarkers(token);
    const equalsIndex = staticToken.indexOf("=");
    const attachedDirectory =
      options.inspectAttachedDirectoryOption && staticToken.startsWith("-C")
        ? staticToken.slice(2).replace(/^=/u, "")
        : undefined;
    let candidates: string[];
    if (equalsIndex > 0) {
      candidates = [staticToken, staticToken.slice(equalsIndex + 1)];
    } else if (attachedDirectory) {
      candidates = [attachedDirectory];
    } else {
      candidates = [staticToken];
    }

    for (const candidate of candidates) {
      if (!candidate || candidate === "-" || candidate.startsWith("-")) continue;
      if (!isAbsolute(candidate) && !effectiveCwd) continue;

      let resolvedCandidate: string;
      if (isAbsolute(candidate)) {
        resolvedCandidate = resolve(candidate);
      } else {
        if (!effectiveCwd) continue;
        resolvedCandidate = resolve(effectiveCwd, candidate);
      }
      for (const protectedPath of protectedPaths) {
        if (
          resolvedCandidate === protectedPath ||
          relative(protectedPath, resolvedCandidate).split(sep)[0] !== ".."
        ) {
          return bashSafetyViolation(
            "protected_path",
            "access to a configured protected path",
            "Choose a source or destination outside the protected location.",
          );
        }
      }
    }
  }

  return null;
}
