import { describe, expect, it } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { architectureManifest } from "../architecture/manifest.ts";
import { PLUGIN_RULE_FINDERS, scanRepository } from "./check-production-syntax.mts";
import lilac from "./lilac.mts";
import {
  lintNative,
  lintWithPlugin,
  type OxlintConfig,
  pluginRuleSelector,
  splitOxlintConfig,
} from "./run-oxlint.mts";

const REPOSITORY_ROOT = join(import.meta.dir, "../..");

const FLOATING_PROMISE = "export function start() {\n  Promise.resolve();\n}\n";
const ELSE_AFTER_TERMINAL =
  "export function pick(flag: boolean) {\n  if (flag) return 1;\n  else return 2;\n}\n";
const NESTED_TERNARY = "export const pick = (n: number) => (n ? 1 : n + 1 ? 2 : 3);\n";
const FIXED_WAIT = "await Bun.sleep(5);\nexport {};\n";

const FILES = {
  "apps/core/src/promise.ts": FLOATING_PROMISE,
  "apps/core/src/else.ts": ELSE_AFTER_TERMINAL,
  "apps/core/src/disabled.ts": `/* oxlint-disable lilac/no-else-after-terminal */\n${ELSE_AFTER_TERMINAL}`,
  "apps/core/src/ternary.ts": NESTED_TERNARY,
  "apps/core/src/ternary.test.ts": NESTED_TERNARY,
  "apps/core/src/vendor/ignored.ts": FLOATING_PROMISE + ELSE_AFTER_TERMINAL,
  "apps/core/tests/wait.ts": FIXED_WAIT,
  "packages/example/else.ts": ELSE_AFTER_TERMINAL,
  "packages/example/wait.test.ts": FIXED_WAIT,
  "scripts/else.ts": ELSE_AFTER_TERMINAL,
  "scripts/architecture/fixtures/promise.ts": FLOATING_PROMISE,
  "examples/promise.ts": FLOATING_PROMISE,
  "__tests__/wait.ts": FIXED_WAIT,
} as const;

interface Report {
  readonly diagnostics: readonly {
    readonly code: string;
    readonly filename: string;
    readonly severity: string;
  }[];
}

describe("split Oxlint run", () => {
  it("reports native, type-aware, and plugin findings once, with overrides and ignores applied", async () => {
    const root = await mkdtemp(join(tmpdir(), "lilac-oxlint-repository-"));
    try {
      for (const [file, text] of Object.entries(FILES)) {
        await mkdir(dirname(join(root, file)), { recursive: true });
        await writeFile(join(root, file), text);
      }
      for (const file of [".oxlintrc.json", "tsconfig.json"]) {
        await copyFile(join(REPOSITORY_ROOT, file), join(root, file));
      }
      await symlink(join(REPOSITORY_ROOT, "node_modules"), join(root, "node_modules"));
      await symlink(import.meta.dir, join(root, "scripts/oxlint-plugins"));

      const workspaces = architectureManifest.workspaces.filter(({ name }) => name === "apps/core");
      const scan = await scanRepository({ ...architectureManifest, workspaces }, root);
      expect(scan.pluginFiles.toSorted()).toEqual([
        "__tests__/wait.ts",
        "apps/core/src/disabled.ts",
        "apps/core/src/else.ts",
        "apps/core/tests/wait.ts",
        "packages/example/else.ts",
        "packages/example/wait.test.ts",
      ]);

      const runs = await Promise.all([
        lintNative(root, ["--format=json"]),
        lintWithPlugin(root, scan.pluginFiles, ["--format=json"]),
      ]);
      const errors = runs.flatMap(({ output }) => {
        const report: Report = JSON.parse(output);
        return report.diagnostics
          .filter(({ severity }) => severity === "error")
          .map(({ code, filename }) => `${filename} ${code}`);
      });

      expect(errors.toSorted()).toEqual([
        "__tests__/wait.ts lilac(no-fixed-test-wait)",
        "apps/core/src/else.ts lilac(no-else-after-terminal)",
        "apps/core/src/promise.ts typescript(no-floating-promises)",
        "apps/core/src/ternary.ts eslint(no-nested-ternary)",
        "apps/core/tests/wait.ts lilac(no-fixed-test-wait)",
        "examples/promise.ts typescript(no-floating-promises)",
        "packages/example/else.ts lilac(no-else-after-terminal)",
        "packages/example/wait.test.ts lilac(no-fixed-test-wait)",
      ]);
      expect(runs.map(({ exitCode }) => exitCode)).toEqual([1, 1]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("assigns every configured rule to one side and refuses settings it would drop", async () => {
    const config: OxlintConfig = await Bun.file(join(REPOSITORY_ROOT, ".oxlintrc.json")).json();
    const { native, plugin } = splitOxlintConfig(config, REPOSITORY_ROOT);

    expect({ ...native.rules, ...plugin.rules }).toEqual(config.rules);
    for (const [index, { rules }] of config.overrides.entries()) {
      const sides = [native.overrides[index]?.rules, plugin.overrides[index]?.rules];
      expect(Object.assign({}, ...sides)).toEqual(rules);
    }
    expect(Object.keys(PLUGIN_RULE_FINDERS).toSorted()).toEqual(
      Object.keys(lilac.rules)
        .map((name) => `lilac/${name}`)
        .toSorted(),
    );
    const selectRules = pluginRuleSelector(config);
    expect(selectRules("packages/example/src/main.ts")).toContain("lilac/no-local-is-record");
    expect(selectRules("packages/example/tests/main.ts")).not.toContain("lilac/no-local-is-record");
    expect(selectRules("scripts/main.ts")).toEqual([]);
    const extended = { ...config, categories: { suspicious: "error" } };
    expect(() => splitOxlintConfig(extended, REPOSITORY_ROOT)).toThrow("categories");
  });
});
