import { cp } from "node:fs/promises";
import path from "node:path";

export type SmallDisk = {
  /** Command prefix that runs a process where the disk is mounted. */
  readonly enter: readonly string[];
  /** The mounted directory as seen from outside. */
  readonly path: string;
  /** Uses up the free space, and returns a function that frees it. */
  fill(): Promise<() => Promise<void>>;
  close(): Promise<void>;
};

/** Mounts a memory disk over `directory` in a namespace of its own, which needs no root. */
export async function mountSmallDisk(directory: string, bytes: number): Promise<SmallDisk> {
  const script = `mount -t tmpfs -o size=${bytes} tmpfs "$1" && echo mounted && exec cat`;
  const holder = Bun.spawn(
    [
      ...["unshare", "--user", "--map-current-user", "--keep-caps", "--mount"],
      ...["sh", "-c", script, "sh", directory],
    ],
    // The input ends with this process, and the disk with it.
    { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );
  const first = await holder.stdout.getReader().read();
  if (!first.value) throw new Error(`No small disk: ${await new Response(holder.stderr).text()}`);
  const mounted = path.join(`/proc/${holder.pid}/root`, directory);
  await cp(directory, mounted, { recursive: true });
  const filler = path.join(mounted, "filler");
  return {
    enter: [
      ...["nsenter", "--target", String(holder.pid), "--user", "--mount"],
      "--preserve-credentials",
    ],
    path: mounted,
    async fill() {
      // dd stops with an error when the disk is full, which is the goal.
      await Bun.spawn(["dd", "if=/dev/zero", `of=${filler}`, "bs=4096"], {
        stdout: "ignore",
        stderr: "ignore",
      }).exited;
      return () => Bun.file(filler).delete();
    },
    async close() {
      holder.kill("SIGKILL");
      await holder.exited;
    },
  };
}
