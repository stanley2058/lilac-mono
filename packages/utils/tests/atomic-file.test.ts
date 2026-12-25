import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { writeFileAtomic, type AtomicFileWriteOptions } from "../atomic-file";
import { Panic } from "better-result";
import {
  faultAfterSync,
  closeFault,
  replacedDirectoryFault,
  writeFault,
} from "./helpers/file-write-fault";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "atomic-file-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const modeOf = async (file: string) => (await stat(file)).mode & 0o777;

async function writeError(file: string, options: AtomicFileWriteOptions) {
  const written = await writeFileAtomic(file, "next", options);
  if (written.isErr()) return written.error;
  throw new Error(`Expected the write to '${file}' to fail`);
}

describe("writeFileAtomic", () => {
  it("removes the temporary file before propagating a panic", async () => {
    const panic = new Panic({ message: "sync panic" });
    using _fault = faultAfterSync(() => {
      throw panic;
    });
    await expect(writeFileAtomic(path.join(root, "config"), "next", { mode: 0o600 })).rejects.toBe(
      panic,
    );
    expect(await readdir(root)).toEqual([]);
  });

  it("replaces contents and mode and leaves no temporary file", async () => {
    const file = path.join(root, "config.yaml");
    await writeFile(file, "previous", { mode: 0o644 });

    const written = await writeFileAtomic(file, "next", { mode: 0o600, syncDirectory: true });

    expect(written.isOk()).toBe(true);
    expect(await readFile(file, "utf8")).toBe("next");
    expect(await modeOf(file)).toBe(0o600);
    expect(await readdir(root)).toEqual(["config.yaml"]);
  });

  it("applies the umask unless told to ignore it", async () => {
    const mode = 0o666;
    await writeFileAtomic(path.join(root, "masked"), "", { mode });
    await writeFileAtomic(path.join(root, "exact"), "", { mode, ignoreUmask: true });

    expect(await modeOf(path.join(root, "masked"))).toBe(mode & ~process.umask());
    expect(await modeOf(path.join(root, "exact"))).toBe(mode);
  });

  it("creates a private directory and restricts an existing one", async () => {
    const directory = path.join(root, "data", "secret");
    const options = { mode: 0o600, privateDirectory: true };
    await writeFileAtomic(path.join(directory, "first"), "", options);
    expect(await modeOf(directory)).toBe(0o700);

    await chmod(directory, 0o755);
    await writeFileAtomic(path.join(directory, "second"), "", options);
    expect(await modeOf(directory)).toBe(0o700);
  });

  it("replaces a symlink without touching its target", async () => {
    const target = path.join(root, "target");
    const link = path.join(root, "link");
    await writeFile(target, "target");
    await symlink(target, link);

    await writeFileAtomic(link, "next", { mode: 0o600 });

    expect(await readFile(link, "utf8")).toBe("next");
    expect(await readFile(target, "utf8")).toBe("target");
  });

  it("reports an unusable directory without a cleanup error", async () => {
    const parent = path.join(root, "parent");
    await writeFile(parent, "a file");

    const error = await writeError(path.join(parent, "file"), {
      mode: 0o600,
      privateDirectory: true,
    });

    expect(error).toMatchObject({
      step: "create",
      writeError: { code: expect.any(String) },
      cleanupErrors: [],
    });
    expect(error.message).toBe(error.writeError?.message ?? "");
  });

  it("removes the temporary file when the target cannot be replaced", async () => {
    const target = path.join(root, "target");
    await mkdir(target);

    const error = await writeError(target, { mode: 0o600, syncDirectory: true });

    expect(error).toMatchObject({
      step: "replace",
      writeError: { syscall: "rename" },
      cleanupErrors: [],
    });
    expect(await readdir(root)).toEqual(["target"]);
  });

  it("keeps the previous contents when the temporary file cannot be written", async () => {
    const file = path.join(root, "file");
    await writeFile(file, "previous");
    using _fault = writeFault();

    const error = await writeError(file, { mode: 0o600 });

    expect(error).toMatchObject({
      step: "write",
      writeError: { code: "EBADF" },
      cleanupErrors: [],
    });
    expect(await readFile(file, "utf8")).toBe("previous");
    expect(await readdir(root)).toEqual(["file"]);
  });

  it("keeps the previous contents when closing the temporary file fails", async () => {
    const file = path.join(root, "file");
    await writeFile(file, "previous");
    using _fault = closeFault();

    const error = await writeError(file, { mode: 0o600 });

    expect(error.step).toBe("close");
    expect(error.writeError).toBeUndefined();
    expect(error.cleanupErrors).toEqual([expect.objectContaining({ code: "EBADF" })]);
    expect(await readFile(file, "utf8")).toBe("previous");
    expect(await readdir(root)).toEqual(["file"]);
  });

  it("reports both errors when the rename and the cleanup fail", async () => {
    const directory = path.join(root, "directory");
    await mkdir(directory);
    using _fault = replacedDirectoryFault(directory);

    const error = await writeError(path.join(directory, "file"), { mode: 0o600 });

    expect(error).toMatchObject({
      step: "replace",
      writeError: { code: "ENOTDIR" },
      cleanupErrors: [expect.any(Error)],
      message: expect.stringContaining("; cleanup also failed: "),
    });
  });

  it("does not replace the target when the directory cannot be opened for syncing", async () => {
    if (process.getuid?.() === 0) return;
    const directory = path.join(root, "directory");
    const file = path.join(directory, "file");
    await mkdir(directory);
    await writeFile(file, "previous");
    await chmod(directory, 0o300);

    const error = await writeError(file, { mode: 0o600, syncDirectory: true });
    await chmod(directory, 0o700);

    expect(error).toMatchObject({ writeError: { code: "EACCES" }, cleanupErrors: [] });
    expect(await readFile(file, "utf8")).toBe("previous");
    expect(await readdir(directory)).toEqual(["file"]);
  });
});
