import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/** Other programs can fill /tmp during a long campaign. */
const SCRATCH = existsSync("/dev/shm") ? "/dev/shm" : tmpdir();

/**
 * Where the cases of one command keep their files. Production looks at each directory above a file, and the agent reads
 * some paths, so a campaign and a replay need paths of the same depth and length to give the same events.
 */
export function createScratch(): Promise<string> {
  return mkdtemp(path.join(SCRATCH, "lilac-fuzz-"));
}
