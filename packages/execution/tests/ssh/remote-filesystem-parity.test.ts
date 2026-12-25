import { chmod, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { FileSystem, fzfFileSearch, type ReadFileOptions } from "@stanley2058/lilac-fs";
import type { Result as ResultType } from "better-result";

import {
  applyHunksResult,
  parsePatchResult,
} from "@stanley2058/lilac-coding-tools/apply-patch-core";
import { remoteApplyPatch } from "../../src/apply-patch/remote-apply-patch";
import {
  remoteEditFile,
  remoteFuzzySearch,
  remoteGlob,
  remoteGrep,
  remoteReadFileBytes,
  remoteReadTextFile,
} from "../../src/fs/remote-fs";

// Runs each filesystem operation locally and over the SSH shim against the native runner, on the
// same files, and expects identical results. The shim stands in for an SSH host: it sets a separate
// HOME and has a shell parse the joined command words, as sshd does. It evaluates them itself instead
// of starting a second shell because this file makes about 500 remote calls.
const HOST = "parity-host";
const TEST_TIMEOUT_MS = 60_000;

let tempDir = "";
let tree = "";
let denyPaths: string[] = [];
let previousPath: string | undefined;
let previousSshConfigPath: string | undefined;

const FILES: Record<string, string | Uint8Array> = {
  "plain.txt": "alpha\nbeta\ngamma\n",
  "crlf.txt": "one\r\ntwo\r\nthree",
  "unicode.txt": "héllo wörld\n😀 emoji line\n中文字符 here\n",
  "invalid.txt": new Uint8Array([0x61, 0xff, 0x62, 0x0a, 0xe2, 0x82, 0x0a, 0x63]),
  "long.txt": `${"x".repeat(3000)}\nshort\n`,
  "empty.txt": "",
  "lone-cr.txt": "a\rb\r\nc\r",
  "big.txt": Array.from(
    { length: 400 },
    (_, index) => `line ${index + 1} ${"é".repeat(index % 7)}`,
  ).join("\n"),
  "src/app.ts": "export const app = 'alpha';\nconsole.log(app);\n",
  "src/lib/util.ts": "export function util() {\n  return 'beta util';\n}\n",
  "src/lib/util.test.ts": "import { util } from './util';\nutil();\n",
  "src/.hidden.ts": "const hiddenAlpha = 1;\n",
  ".config/settings.json": '{ "alpha": true }\n',
  "docs/readme.md": "# Readme\nalpha beta\n",
  "node_modules/pkg/index.js": "module.exports = 'alpha';\n",
  "binary.dat": new Uint8Array([0x61, 0x6c, 0x70, 0x68, 0x61, 0x00, 0x01, 0x02, 0x0a]),
  "secret/key.txt": "alpha secret\n",
  ".ignore": "ignored.txt\n",
  "ignored.txt": "alpha ignored\n",
  ".gitignore": ".env\nbuild/\n*.gen.ts\n",
  ".env": "TOKEN=alpha\n",
  "build/out.ts": "alpha\n",
  "src/a.gen.ts": "alpha\n",
  ".git/alpha.ts": "alpha\n",
  "repeated.txt": `${"z".repeat(100_000)}\nlast z\n`,
};

async function writeTree(root: string) {
  for (const [relativePath, content] of Object.entries(FILES)) {
    await mkdir(path.dirname(path.join(root, relativePath)), { recursive: true });
    await writeFile(path.join(root, relativePath), content);
  }
  await symlink("src", path.join(root, "linked"));
  await symlink("missing", path.join(root, "src/broken.ts"));
}

beforeAll(async () => {
  tempDir = await mkdtemp(path.join(tmpdir(), "lilac-remote-fs-parity-"));
  tree = path.join(tempDir, "tree");
  const remoteHome = path.join(tempDir, "home");
  const binDir = path.join(tempDir, "bin");
  await mkdir(remoteHome, { recursive: true });
  await mkdir(binDir, { recursive: true });
  await writeTree(tree);
  denyPaths = [path.join(tree, "secret")];
  const ssh = path.join(binDir, "ssh");
  await writeFile(
    ssh,
    `#!/bin/sh
while :; do
  case "$1" in
    -T) shift ;;
    -o) shift 2 ;;
    *) break ;;
  esac
done
shift
export HOME=${JSON.stringify(remoteHome)}
unset XDG_CACHE_HOME
eval "exec $*"
`,
  );
  await chmod(ssh, 0o755);
  const sshConfigPath = path.join(tempDir, "ssh-config");
  await writeFile(sshConfigPath, `Host ${HOST}\n  HostName 127.0.0.1\n`);
  previousPath = process.env.PATH;
  previousSshConfigPath = process.env.LILAC_SSH_CONFIG_PATH;
  process.env.PATH = `${binDir}:${previousPath ?? ""}`;
  process.env.LILAC_SSH_CONFIG_PATH = sshConfigPath;
});

afterAll(async () => {
  process.env.PATH = previousPath;
  if (previousSshConfigPath === undefined) delete process.env.LILAC_SSH_CONFIG_PATH;
  else process.env.LILAC_SSH_CONFIG_PATH = previousSshConfigPath;
  await rm(tempDir, { recursive: true, force: true });
});

function local(root = tree) {
  return new FileSystem(root, { denyPaths });
}

function unwrap<T, E>(result: ResultType<T, E>): T {
  return result.match({
    ok: (value) => value,
    err: (error) => {
      throw error;
    },
  });
}

// Bun on macOS names `lstat` in a failed `fs.promises.realpath`; Node, and Bun on Linux, name
// `realpath`, as the runner does.
function sameRealpathSyscall<T>(value: T): T {
  if (process.platform !== "darwin") return value;
  return JSON.parse(JSON.stringify(value).replaceAll(", lstat '", ", realpath '")) as T;
}

function withoutBackend<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  const { effectiveBackend: _ignored, ...rest } = value as Record<string, unknown>;
  return rest as T;
}

describe("remote filesystem parity", () => {
  const readCases: ReadFileOptions[] = [
    {},
    { format: "numbered" },
    { format: "hashline" },
    { start: { type: "line", line: 2 } },
    { start: { type: "line", line: 1, column: 3 }, maxLines: 2 },
    { start: { type: "offset", offset: 5 }, maxLines: 2 },
    { start: { type: "offset", offset: 0 }, maxCharacters: 9 },
    { maxCharacters: 7 },
    { maxBytes: 6 },
    { start: { type: "line", line: 100 } },
    { format: "hashline", start: { type: "line", line: 1, column: 2 } },
    { format: "numbered", start: { type: "line", line: 395 }, maxLines: 10 },
  ];
  const readFiles = [
    "plain.txt",
    "crlf.txt",
    "unicode.txt",
    "invalid.txt",
    "long.txt",
    "empty.txt",
    "lone-cr.txt",
    "big.txt",
    "secret/key.txt",
    "missing.txt",
    "src",
  ];

  it(
    "reads text windows identically",
    async () => {
      const compareReads = async (file: string) => {
        for (const options of readCases) {
          const input = { path: file, ...options };
          const expected = await local().readFile(input);
          const actual = unwrap(
            await remoteReadTextFile({ host: HOST, cwd: tree, input, denyPaths }),
          );
          expect({ file, options, result: sameRealpathSyscall(actual) }).toEqual({
            file,
            options,
            result: sameRealpathSyscall(expected),
          });
        }
      };
      await Promise.all(readFiles.map(compareReads));
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "reads bytes identically",
    async () => {
      const cases = [
        { filePath: "plain.txt", maxBytes: 1_000 },
        { filePath: "binary.dat", maxBytes: 1_000 },
        { filePath: "big.txt", maxBytes: 1_000_000, prefixBytes: 16 },
        { filePath: "plain.txt", maxBytes: 3 },
        { filePath: "secret/key.txt", maxBytes: 1_000 },
        { filePath: "missing.txt", maxBytes: 1_000 },
      ];
      for (const input of cases) {
        const expected = await local().readFileBytes({ path: input.filePath, ...input });
        const actual = unwrap(
          await remoteReadFileBytes({ host: HOST, cwd: tree, denyPaths, ...input }),
        );
        if (expected.success) {
          expect(actual).toEqual({
            ok: true,
            resolvedPath: expected.resolvedPath,
            fileHash: expected.fileHash,
            bytesLength: expected.bytesLength,
            ...(expected.totalBytes === undefined ? {} : { totalBytes: expected.totalBytes }),
            base64: Buffer.from(expected.bytes).toString("base64"),
          });
        } else {
          expect(sameRealpathSyscall(actual)).toEqual({
            ok: false,
            resolvedPath: expected.resolvedPath,
            error: sameRealpathSyscall(expected.error.message),
            errorCode: expected.error.code,
          });
        }
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "globs the same entries",
    async () => {
      const cases: { patterns: string[]; mode?: "default" | "detailed"; maxEntries?: number }[] = [
        { patterns: ["**/*.ts"] },
        { patterns: ["src/**"] },
        { patterns: ["*.txt"] },
        { patterns: ["**/*.ts", "!**/*.test.ts"] },
        { patterns: ["src/*"], mode: "detailed" },
        { patterns: [".config/*"] },
        { patterns: ["**/node_modules/**"] },
        { patterns: ["linked/*"] },
        { patterns: ["**/*.{ts,md}"] },
        { patterns: ["src/lib/"] },
        { patterns: ["+(src|docs)/**"] },
        { patterns: ["**/*.json"], mode: "detailed" },
        { patterns: ["secret/**"] },
        { patterns: [path.join(tree, "docs/*.md")] },
        { patterns: ["**/.env"] },
        { patterns: ["build/*.ts"] },
        { patterns: ["build/**"] },
        { patterns: [".git/**"] },
        { patterns: ["./src/*.ts"] },
        { patterns: [".//src/**", "!./src/lib/**"] },
        { patterns: ["./src/lib"] },
      ];
      const compareGlob = async (input: (typeof cases)[number]) => {
        const expected = withoutBackend(
          await local().glob({
            patterns: input.patterns,
            maxEntries: input.maxEntries,
            mode: input.mode ?? "default",
          }),
        );
        const actual = withoutBackend(
          unwrap(await remoteGlob({ host: HOST, cwd: tree, denyPaths, ...input })),
        );
        const sorted = (value: typeof expected) =>
          value.mode === "default"
            ? { ...value, paths: [...value.paths].sort() }
            : {
                ...value,
                entries: [...value.entries].sort((a, b) => a.path.localeCompare(b.path)),
              };
        expect({ input, result: sorted(actual) }).toEqual({ input, result: sorted(expected) });
      };
      await Promise.all(cases.map(compareGlob));
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "greps the same matches",
    async () => {
      const cases: {
        cwd?: string;
        pattern: string;
        regex?: boolean;
        fileExtensions?: string[];
        mode?: "default" | "detailed" | "hashline";
        maxResults?: number;
      }[] = [
        { pattern: "alpha" },
        { pattern: "l[a-z]+a", regex: true, mode: "detailed" },
        { pattern: "a$", regex: true, mode: "detailed" },
        { pattern: "\\s", regex: true, mode: "detailed", cwd: path.join(tree, "crlf.txt") },
        { pattern: "\\s", regex: true, mode: "detailed", cwd: path.join(tree, "unicode.txt") },
        { pattern: "$", regex: true, mode: "detailed", cwd: path.join(tree, "plain.txt") },
        { pattern: "util", fileExtensions: ["ts"] },
        { pattern: "alpha", fileExtensions: ["ts"] },
        { pattern: "alpha", fileExtensions: ["env", "gen.ts"] },
        { pattern: "x", cwd: path.join(tree, "long.txt"), mode: "detailed" },
        { pattern: "beta", mode: "hashline" },
        { pattern: "gamma", cwd: path.join(tree, "plain.txt"), mode: "hashline" },
        { pattern: "emoji", cwd: path.join(tree, "unicode.txt"), mode: "detailed" },
        { pattern: "x", cwd: path.join(tree, "long.txt"), mode: "hashline" },
        { pattern: "nothing-matches-this" },
        { pattern: "b", cwd: path.join(tree, "invalid.txt"), mode: "detailed" },
        { pattern: "z", cwd: path.join(tree, "repeated.txt") },
        { pattern: "c", cwd: path.join(tree, "invalid.txt"), mode: "hashline" },
      ];
      const compareGrep = async (input: (typeof cases)[number]) => {
        const cwd = input.cwd ?? tree;
        const expected = withoutBackend(
          await local(cwd).grep({
            pattern: input.pattern,
            baseDir: cwd,
            reportedFilePath: cwd,
            regex: input.regex,
            maxResults: input.maxResults,
            fileExtensions: input.fileExtensions,
            mode: input.mode ?? "default",
          }),
        );
        const actual = withoutBackend(
          unwrap(await remoteGrep({ host: HOST, cwd, denyPaths, input })),
        );
        const sorted = (value: typeof expected) => ({
          ...value,
          results: [...value.results].sort((a, b) =>
            a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file),
          ),
        });
        expect({ input, result: sorted(actual) }).toEqual({ input, result: sorted(expected) });
      };
      await Promise.all(cases.map(compareGrep));
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "ranks fuzzy matches like the local fzf fallback",
    async () => {
      for (const query of ["util", "readme", "zzz"]) {
        const expected = await fzfFileSearch({
          cwd: tree,
          query,
          maxResults: 10,
          denyPaths,
          dangerouslyAllow: false,
        });
        const actual = unwrap(
          await remoteFuzzySearch({
            host: HOST,
            cwd: tree,
            denyPaths,
            input: { query, maxResults: 10 },
          }),
        );
        expect(actual).toEqual(expected!);
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "edits files the same way",
    async () => {
      const localTree = path.join(tempDir, "edit-local");
      const remoteTree = path.join(tempDir, "edit-remote");
      await cp(tree, localTree, { recursive: true, verbatimSymlinks: true });
      await cp(tree, remoteTree, { recursive: true, verbatimSymlinks: true });
      const edits = [
        [{ type: "replace_range", range: { startLine: 1, endLine: 1 }, newText: "ALPHA" }],
        [{ type: "insert_at", line: 2, newText: "inserted" }],
        [{ type: "delete_range", range: { startLine: 2, endLine: 3 } }],
        [{ type: "replace_snippet", target: "beta", newText: "BETA" }],
        [
          {
            type: "replace_snippet",
            target: "l+",
            matching: "regex",
            newText: "L",
            occurrence: "all",
          },
        ],
        [{ type: "replace_snippet", target: "missing", newText: "x" }],
      ] as const;
      for (const [index, edit] of edits.entries()) {
        const file = `edit-${index}.txt`;
        await writeFile(path.join(localTree, file), "alpha\nbeta\ngamma\nbeta again\n");
        await writeFile(path.join(remoteTree, file), "alpha\nbeta\ngamma\nbeta again\n");
        const localFs = local(localTree);
        const read = await localFs.readFile({ path: file });
        if (!read.success) throw new Error("fixture read failed");
        const expected = await localFs.editFile({
          path: file,
          edits: [...edit],
          expectedHash: read.fileHash,
        });
        const actual = unwrap(
          await remoteEditFile({
            host: HOST,
            cwd: remoteTree,
            denyPaths,
            input: { path: file, edits: [...edit] },
          }),
        );
        const normalize = (value: object, root: string) =>
          JSON.parse(JSON.stringify(value).replaceAll(root, "<tree>"));
        const { errors: _errors, ...expectedWithoutErrors } = expected as typeof expected & {
          errors?: unknown;
        };
        expect(normalize(actual, remoteTree)).toEqual(normalize(expectedWithoutErrors, localTree));
        expect(await readFile(path.join(remoteTree, file), "utf8")).toBe(
          await readFile(path.join(localTree, file), "utf8"),
        );
      }

      const hashline = await local(localTree).readFile({ path: "plain.txt", format: "hashline" });
      if (!hashline.success || hashline.format !== "hashline")
        throw new Error("hashline read failed");
      const anchor = hashline.hashlineContent.split("\n")[1]!.split("|")[0]!;
      const hashlineEdits = [{ op: "replace" as const, pos: anchor, lines: ["BETA"] }];
      const expected = await local(localTree).hashlineEditFile({
        path: "plain.txt",
        edits: hashlineEdits,
        expectedHash: hashline.fileHash,
      });
      const actual = unwrap(
        await remoteEditFile({
          host: HOST,
          cwd: remoteTree,
          denyPaths,
          input: {
            path: "plain.txt",
            edits: hashlineEdits,
            mode: "hashline",
            expectedHash: hashline.fileHash,
          },
        }),
      );
      expect(JSON.stringify(actual).replaceAll(remoteTree, "<tree>")).toBe(
        JSON.stringify(expected).replaceAll(localTree, "<tree>"),
      );
      expect(await readFile(path.join(remoteTree, "plain.txt"), "utf8")).toBe(
        await readFile(path.join(localTree, "plain.txt"), "utf8"),
      );
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "leaves out exactly the denied paths when their names look like patterns",
    async () => {
      const root = path.join(tempDir, "deny-[names] ");
      const denied = ["plain", "a[b]c", "[!a]", "{a,b}", "a*b", "**", "!not", "back\\slash", "["];
      denied.push("..dots", "end ", "end\t", "end\u00a0", "file[x]", "file ");
      const visible = ["abc", "b", "aXb", "not", "dots", "end", "filex", "file", "nested/plain"];
      const fileIn = (name: string) => (name.startsWith("file") ? name : `${name}/in/key`);
      for (const name of [...denied, ...visible]) {
        await mkdir(path.dirname(path.join(root, fileIn(name))), { recursive: true });
        await writeFile(path.join(root, fileIn(name)), "needle\n");
      }
      const deny = denied.map((name) => path.join(root, name));
      const expected = visible.map(fileIn).sort();
      const remote = { host: HOST, cwd: root, denyPaths: deny };

      const grepped = unwrap(await remoteGrep({ ...remote, input: { pattern: "needle" } }));
      expect(grepped.error).toBeUndefined();
      expect(grepped.results.map(({ file }) => file.replace("./", "")).sort()).toEqual(expected);

      const globbed = unwrap(await remoteGlob({ ...remote, patterns: ["**/*"] }));
      const paths = globbed.mode === "default" ? globbed.paths : [];
      expect(paths.filter((found) => expected.includes(found)).sort()).toEqual(expected);
      expect(paths.filter((found) => denied.includes(found.split("/")[0]!))).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "denies a retargeted denied symlink on the next call",
    async () => {
      const root = path.join(tempDir, "deny-retarget");
      await mkdir(path.join(root, "a"), { recursive: true });
      await mkdir(path.join(root, "b"), { recursive: true });
      await writeFile(path.join(root, "a/secret.txt"), "a secret\n");
      await writeFile(path.join(root, "b/secret.txt"), "b secret\n");
      const link = path.join(root, "denied");
      await symlink("a", link);
      const deny = [link];
      const read = (file: string) =>
        remoteReadTextFile({ host: HOST, cwd: root, input: { path: file }, denyPaths: deny });

      expect(unwrap(await read("a/secret.txt")).success).toBeFalse();
      await rm(link);
      await symlink("b", link);
      expect(unwrap(await read("b/secret.txt")).success).toBeFalse();
      expect(unwrap(await read("a/secret.txt")).success).toBeTrue();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "stops a patch that cannot be applied the same way",
    async () => {
      const updatePlain = ["*** Update File: plain.txt", "@@", "-alpha", "+ALPHA"];
      const cases = [
        {
          name: "mismatch",
          hunks: [...updatePlain, "*** Update File: crlf.txt", "@@", "-missing", "+x"],
          plain: "alpha\nbeta\ngamma\n",
          error: "Failed to find expected lines in <root>/crlf.txt:\nmissing",
        },
        {
          name: "write-error",
          hunks: [...updatePlain, "*** Add File: src", "+x"],
          plain: "ALPHA\nbeta\ngamma\n",
          error:
            "EISDIR: illegal operation on a directory, open '<root>/src'\nThe patch stopped while writing <root>/src. It has already changed these files:\nM plain.txt",
        },
      ];
      for (const { name, hunks, plain, error } of cases) {
        const localTree = path.join(tempDir, `patch-${name}-local`);
        const remoteTree = path.join(tempDir, `patch-${name}-remote`);
        await cp(tree, localTree, { recursive: true, verbatimSymlinks: true });
        await cp(tree, remoteTree, { recursive: true, verbatimSymlinks: true });
        const patchText = ["*** Begin Patch", ...hunks, "*** End Patch"].join("\n");

        const locally = await applyHunksResult(localTree, unwrap(parsePatchResult(patchText)));
        const remotely = await remoteApplyPatch({ host: HOST, cwd: remoteTree, patchText });

        expect({
          local: locally.isErr() && locally.error.message.replaceAll(localTree, "<root>"),
          remote: !remotely.ok && remotely.error.replaceAll(remoteTree, "<root>"),
        }).toEqual({ local: error, remote: error });
        for (const root of [localTree, remoteTree]) {
          expect(await readFile(path.join(root, "plain.txt"), "utf8")).toBe(plain);
        }
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "applies patches the same way",
    async () => {
      const localTree = path.join(tempDir, "patch-local");
      const remoteTree = path.join(tempDir, "patch-remote");
      await cp(tree, localTree, { recursive: true, verbatimSymlinks: true });
      await cp(tree, remoteTree, { recursive: true, verbatimSymlinks: true });
      const patch = [
        "*** Begin Patch",
        "*** Add File: added/new.txt",
        "+brand new",
        "*** Update File: crlf.txt",
        "@@",
        " one",
        "-two",
        "+TWO",
        "*** Delete File: empty.txt",
        "*** Update File: src/app.ts",
        "*** Move to: src/moved.ts",
        "@@",
        "-console.log(app);",
        "+console.info(app);",
        "*** End Patch",
      ].join("\n");
      const hunks = parsePatchResult(patch).match({
        ok: (value) => value,
        err: (error) => {
          throw error;
        },
      });
      const expected = await applyHunksResult(localTree, hunks, { denyPaths });
      const actual = await remoteApplyPatch({ host: HOST, cwd: remoteTree, patchText: patch });
      expect(actual).toEqual(
        expected.match<{ ok: true; output: string } | { ok: false; error: string }>({
          ok: (output) => ({ ok: true, output }),
          err: (error) => ({ ok: false, error: error.message }),
        }),
      );
      for (const file of ["added/new.txt", "crlf.txt", "src/moved.ts"]) {
        expect(await readFile(path.join(remoteTree, file), "utf8")).toBe(
          await readFile(path.join(localTree, file), "utf8"),
        );
      }
      await expect(readFile(path.join(remoteTree, "empty.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "refuses a pipe and a directory the same way",
    async () => {
      const root = path.join(tempDir, "special-files");
      await mkdir(path.join(root, "folder"), { recursive: true });
      expect(Bun.spawnSync(["mkfifo", path.join(root, "pipe")]).exitCode).toBe(0);
      const edits = [{ type: "replace_snippet" as const, target: "a", newText: "b" }];
      for (const file of ["pipe", "folder"]) {
        const input = { path: file };
        const read = await local(root).readFile(input);
        const bytes = await local(root).readFileBytes({ ...input, maxBytes: 100_000 });
        const edit = await local(root).editFile({ ...input, edits, expectedHash: "0".repeat(64) });
        if (read.success || bytes.success || edit.success) throw new Error("expected refusals");
        if (file === "pipe") expect(read.error.message).toContain("not a regular file");

        const remote = { host: HOST, cwd: root, denyPaths };
        expect(unwrap(await remoteReadTextFile({ ...remote, input }))).toEqual(read);
        expect(
          unwrap(await remoteReadFileBytes({ ...remote, filePath: file, maxBytes: 100_000 })),
        ).toMatchObject({ ok: false, error: bytes.error.message, errorCode: bytes.error.code });
        expect(
          unwrap(await remoteEditFile({ ...remote, input: { ...input, edits } })),
        ).toMatchObject({ success: false, error: edit.error });
        for (const hunk of [
          `*** Add File: ${file}\n+text`,
          `*** Update File: ${file}\n@@\n-a\n+b`,
          `*** Delete File: ${file}`,
        ]) {
          const patchText = `*** Begin Patch\n${hunk}\n*** End Patch`;
          const applied = (
            await applyHunksResult(root, unwrap(parsePatchResult(patchText)), { denyPaths })
          ).match<{ ok: true; output: string } | { ok: false; error: string }>({
            ok: (output) => ({ ok: true, output }),
            err: (error) => ({ ok: false, error: error.message }),
          });
          expect(applied.ok).toBeFalse();
          expect(await remoteApplyPatch({ host: HOST, cwd: root, patchText })).toEqual(applied);
        }
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "refuses to change text that is not UTF-8 the same way",
    async () => {
      const root = path.join(tempDir, "invalid-text");
      await mkdir(root);
      const file = path.join(root, "invalid.txt");
      const bytes = Buffer.from("line one\ncaf\xe9\n", "latin1");
      await writeFile(file, bytes);

      const input = {
        path: "invalid.txt",
        edits: [{ type: "replace_snippet" as const, target: "one", newText: "1" }],
      };
      const edit = await local(root).editFile(input);
      if (edit.success) throw new Error("expected a refusal");
      expect(edit.error.message).toContain("not valid UTF-8 text");
      const remote = { host: HOST, cwd: root, denyPaths };
      expect(unwrap(await remoteEditFile({ ...remote, input }))).toMatchObject({
        success: false,
        error: edit.error,
      });

      const patchText =
        "*** Begin Patch\n*** Update File: invalid.txt\n@@\n-line one\n+line 1\n*** End Patch";
      const patched = await applyHunksResult(root, unwrap(parsePatchResult(patchText)));
      expect(patched).toMatchObject({ status: "error", error: { message: edit.error.message } });
      expect(await remoteApplyPatch({ host: HOST, cwd: root, patchText })).toEqual({
        ok: false,
        error: edit.error.message,
      });
      expect(await readFile(file)).toEqual(bytes);
    },
    TEST_TIMEOUT_MS,
  );
});
