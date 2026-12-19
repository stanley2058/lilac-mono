import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Runs Oxlint with the rules of `.oxlintrc.json`, split by what evaluates them. This script runs the native
 * rules. The syntax gate, which parses the same files for its own rules, looks for violations of the
 * JavaScript plugin's rules and has `lintWithPlugin` report the files that have one.
 */

type Rules = Readonly<Record<string, unknown>>;

export interface OxlintConfig {
  readonly $schema?: string;
  readonly ignorePatterns: readonly string[];
  readonly jsPlugins: readonly string[];
  readonly globals?: Readonly<Record<string, string>>;
  readonly options: { readonly typeAware: boolean };
  readonly rules: Rules;
  readonly overrides: readonly { readonly files: readonly string[]; readonly rules: Rules }[];
}

const REPOSITORY_ROOT = join(import.meta.dir, "../..");
const TARGETS = ["apps", "packages", "scripts", "examples", "__tests__"];
const PLUGIN = "./scripts/oxlint-plugins/lilac.mts";
// The plugin runs on its own thread, so one parser thread is enough for a few files.
const PLUGIN_THREADS = 1;
// The type-aware linter repeats work on each thread, and huge pages cost it more than they save.
const NATIVE_ENV = {
  RAYON_NUM_THREADS: String(Math.min(4, availableParallelism())),
  MIMALLOC_ALLOW_THP: "0",
};
const SPLIT_KEYS = new Set([
  "$schema",
  "ignorePatterns",
  "jsPlugins",
  "globals",
  "options",
  "rules",
  "overrides",
]);

/** Fails on a setting that the split below would drop. */
function assertSplittable(config: OxlintConfig): void {
  const unknown = [
    ...Object.keys(config).filter((key) => !SPLIT_KEYS.has(key)),
    ...Object.keys(config.options).filter((key) => key !== "typeAware"),
    ...config.overrides.flatMap((override) =>
      Object.keys(override).filter((key) => key !== "files" && key !== "rules"),
    ),
    ...config.jsPlugins.filter((plugin) => plugin !== PLUGIN),
  ];
  if (unknown.length === 0) return;
  throw new Error(`run-oxlint.mts does not know how to split: ${unknown.join(", ")}`);
}

/** Oxlint matches a glob without a slash at any depth. */
const anyDepth = (glob: string): string => (glob.includes("/") ? glob : `**/${glob}`);

/** Each rule goes to exactly one side. `ignorePatterns` go on the command line instead. */
export function splitOxlintConfig(config: OxlintConfig, root: string) {
  assertSplittable(config);
  const select = (rules: Rules, plugin: boolean) =>
    Object.fromEntries(
      Object.entries(rules).filter(([name]) => name.startsWith("lilac/") === plugin),
    );
  const escapedRoot = root.replaceAll(/[[\]{}*?\\]/gu, "\\$&");
  // The split configs are outside the repository, where Oxlint matches globs against absolute paths.
  const absolute = (glob: string) => (glob.startsWith("**/") ? glob : `${escapedRoot}/${glob}`);
  const side = (plugin: boolean) => ({
    globals: config.globals,
    rules: select(config.rules, plugin),
    overrides: config.overrides.map(({ files, rules }) => ({
      files: files.map(anyDepth).map(absolute),
      rules: select(rules, plugin),
    })),
  });
  return {
    native: { ...side(false), options: config.options },
    plugin: {
      ...side(true),
      options: { typeAware: false },
      jsPlugins: config.jsPlugins.map((plugin) => join(root, plugin)),
      // Oxlint turns on its own default rules otherwise, and the native side reports those.
      plugins: [],
      categories: { correctness: "off" },
    },
  };
}

/** Returns the plugin rules that `.oxlintrc.json` turns on for a path relative to the repository. */
export function pluginRuleSelector(config: OxlintConfig): (filePath: string) => string[] {
  assertSplittable(config);
  const layers = [{ files: ["**"], rules: config.rules }, ...config.overrides].map(
    ({ files, rules }) => ({ globs: files.map((glob) => new Bun.Glob(anyDepth(glob))), rules }),
  );
  return (filePath) => {
    const enabled = new Set<string>();
    for (const { globs, rules } of layers) {
      if (!globs.some((glob) => glob.match(filePath))) continue;
      for (const [name, setting] of Object.entries(rules)) {
        if (!name.startsWith("lilac/")) continue;
        const severity: unknown = Array.isArray(setting) ? setting[0] : setting;
        if (severity === "off" || severity === "allow" || severity === 0) enabled.delete(name);
        else enabled.add(name);
      }
    }
    return [...enabled];
  };
}

export interface LintRun {
  readonly output: string;
  readonly exitCode: number;
}

async function runOxlint(
  root: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
): Promise<LintRun> {
  const child = Bun.spawn(
    [
      process.execPath,
      join(root, "node_modules/oxlint/bin/oxlint"),
      "--tsconfig",
      "tsconfig.json",
      ...args,
    ],
    {
      cwd: root,
      env: { ...process.env, ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { output: `${stdout}${stderr}`, exitCode };
}

export async function readOxlintConfig(root: string): Promise<OxlintConfig> {
  return Bun.file(join(root, ".oxlintrc.json")).json();
}

/** Runs Oxlint with the rules of one side of `.oxlintrc.json`. */
async function runSide(
  root: string,
  side: "native" | "plugin",
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
): Promise<LintRun> {
  const config = await readOxlintConfig(root);
  const directory = await mkdtemp(join(tmpdir(), "lilac-oxlint-"));
  try {
    const configPath = join(directory, "oxlintrc.json");
    await writeFile(configPath, JSON.stringify(splitOxlintConfig(config, root)[side]));
    const ignores = config.ignorePatterns.map((glob) => `--ignore-pattern=${glob}`);
    return await runOxlint(root, ["-c", configPath, ...ignores, ...args], env);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Reports violations of every rule that Oxlint implements itself. */
export async function lintNative(
  root = REPOSITORY_ROOT,
  args: readonly string[] = [],
): Promise<LintRun> {
  return runSide(root, "native", [...args, ...TARGETS], NATIVE_ENV);
}

/** Reports violations of the plugin's rules in `files`, with disable comments applied. */
export async function lintWithPlugin(
  root: string,
  files: readonly string[],
  args: readonly string[] = [],
): Promise<LintRun> {
  return runSide(root, "plugin", [`--threads=${PLUGIN_THREADS}`, ...args, ...files]);
}

/** The files that Oxlint lints, relative to `root`. */
export async function lintedFiles(root: string): Promise<string[]> {
  const { output, exitCode } = await runSide(root, "native", ["--debug=files", ...TARGETS]);
  if (exitCode !== 0) throw new Error(`Oxlint could not list its files:\n${output}`);
  return output.split("\n").filter(Boolean);
}

if (import.meta.main) {
  const { output, exitCode } = await lintNative(REPOSITORY_ROOT, process.argv.slice(2));
  process.stdout.write(output);
  process.exitCode = exitCode;
}
