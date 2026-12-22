import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const CRATE = path.join(import.meta.dir, "native");
export const ANALYZER_TARGET = path.join(CRATE, "target");
export const ANALYZER_BINARY = path.join(ANALYZER_TARGET, "release/lilac-architecture");
export const PROVIDER_OPTION_SCHEMA_BINARY = path.join(
  ANALYZER_TARGET,
  "release/provider-option-schema",
);
const BUILT_FROM = `${ANALYZER_BINARY}.built-from`;
// Bun matches nothing when one brace group holds both plain names and a path with `**`.
const CRATE_SOURCES = ["*.{toml,lock}", "src/**/*.rs"];

export function buildAnalyzer(): void {
  const sources = sourcesDigest();
  if (readIfPresent(BUILT_FROM) === buildRecord(sources)) return;
  if (!Bun.which("cargo")) {
    throw new Error(
      "The architecture lint needs 'cargo' on PATH. Install Rust with rustup; scripts/architecture/native/rust-toolchain.toml selects the version.",
    );
  }
  const build = Bun.spawnSync({
    cmd: ["cargo", "build", "--release", "--locked", "--quiet", "--target-dir", ANALYZER_TARGET],
    // The toolchain file applies to commands that run in its directory.
    cwd: CRATE,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (build.exitCode !== 0) throw new Error("The architecture analyzer did not build.");
  // A source that changed during the build no longer has the digest taken before it.
  writeFileSync(BUILT_FROM, buildRecord(sources));
}

export function sourcesDigest(crate = CRATE): string {
  const files = CRATE_SOURCES.flatMap((pattern) => [...new Bun.Glob(pattern).scanSync(crate)]);
  const hash = new Bun.CryptoHasher("sha256");
  for (const file of files.toSorted()) {
    hash
      .update(`${file}\0`)
      .update(readFileSync(path.join(crate, file)))
      .update("\0");
  }
  return hash.digest("hex");
}

/** Names the sources and the binaries, so that a replaced binary does not pass for their build. */
function buildRecord(sources: string): string {
  const binaries = [ANALYZER_BINARY, PROVIDER_OPTION_SCHEMA_BINARY].map((file) => {
    const binary = statSync(file, { bigint: true, throwIfNoEntry: false });
    return `${binary?.ino}:${binary?.mtimeNs}:${binary?.size}`;
  });
  return [sources, ...binaries].join(" ");
}

function readIfPresent(file: string): string | undefined {
  return existsSync(file) ? readFileSync(file, "utf8") : undefined;
}
