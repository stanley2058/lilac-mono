import { suffix } from "bun:ffi";
import { copyFileSync, mkdirSync, renameSync } from "node:fs";
import path from "node:path";

const CRATE = path.resolve(import.meta.dir, "../packages/workflow/native/workflow-parser");
const LIBRARY = `liblilac_workflow_parser.${suffix}`;
const DIST = path.join(CRATE, "dist");

if (!Bun.which("cargo")) {
  throw new Error(
    "The workflow parser needs 'cargo' on PATH. Install Rust with rustup; packages/workflow/native/workflow-parser/rust-toolchain.toml selects the version.",
  );
}
const build = Bun.spawnSync({
  cmd: ["cargo", "build", "--release", "--locked", "--quiet", "--target-dir", "target"],
  // The toolchain file applies to commands that run in its directory.
  cwd: CRATE,
  stdout: "inherit",
  stderr: "inherit",
});
if (build.exitCode !== 0) throw new Error("The workflow parser did not build.");

mkdirSync(DIST, { recursive: true });
// A running Core has the library mapped, so replace the file instead of writing into it.
const incoming = path.join(DIST, `${LIBRARY}.${process.pid}`);
copyFileSync(path.join(CRATE, "target/release", LIBRARY), incoming);
renameSync(incoming, path.join(DIST, LIBRARY));
console.log(`built ${path.relative(process.cwd(), path.join(DIST, LIBRARY))}`);
