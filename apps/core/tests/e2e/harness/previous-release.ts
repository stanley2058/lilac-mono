/**
 * Extracts a pinned release so upgrade scenarios can run the code that wrote existing data.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export const REPO_ROOT = path.resolve(import.meta.dir, "../../../../..");

/**
 * Release build-440cfc3cf92d-52243223995-1. The pin keeps a new release from changing what CI tests.
 * DEVELOPMENT.md says when to move it.
 */
const PREVIOUS_RELEASE_COMMIT = "440cfc3cf92d5fe99a59bc2f65e07e43cfad6a11";

async function git(args: string[]): Promise<string> {
  const child = Bun.spawn(["git", ...args], { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr.trim()}`);
  return stdout.trim();
}

async function previousCommit(): Promise<string> {
  const ref = process.env.LILAC_E2E_PREVIOUS_TAG ?? PREVIOUS_RELEASE_COMMIT;
  const local = await git(["rev-parse", "--verify", `${ref}^{commit}`]).catch(() => undefined);
  if (local) return local;
  // CI checkouts are shallow.
  await git(["fetch", "--depth=1", "--no-tags", "origin", ref]);
  return git(["rev-parse", "--verify", "FETCH_HEAD^{commit}"]);
}

async function run(command: string[], cwd: string): Promise<void> {
  const child = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`${command.join(" ")} failed:\n${stdout}\n${stderr}`);
}

async function buildNative(root: string): Promise<void> {
  const { scripts } = await Bun.file(path.join(root, "package.json")).json();
  // Releases without build:native need at most the workflow parser to start.
  const script = ["build:native", "build:workflow-parser"].find((name) => name in scripts);
  if (script) await run([process.execPath, "run", script], root);
}

export type PreviousRelease = { commit: string; root: string };

export async function previousRelease(): Promise<PreviousRelease> {
  const commit = await previousCommit();
  const root = path.join(REPO_ROOT, "node_modules/.cache/lilac-e2e-previous", commit);
  const marker = path.join(root, ".lilac-e2e-ready");
  if (existsSync(marker) && (await readFile(marker, "utf8")) === commit) return { commit, root };
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  // `git archive` needs no worktree registration and works in shallow clones.
  const archive = Bun.spawn(["git", "archive", "--format=tar", commit], {
    cwd: REPO_ROOT,
    stdout: "pipe",
  });
  const extract = Bun.spawn(["tar", "-x", "-C", root], { stdin: archive.stdout });
  if ((await archive.exited) !== 0 || (await extract.exited) !== 0)
    throw new Error(`Could not extract ${commit}`);
  await run([process.execPath, "install", "--frozen-lockfile"], root);
  await buildNative(root);
  await writeFile(marker, commit);
  return { commit, root };
}
