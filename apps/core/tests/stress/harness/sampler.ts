import { appendFileSync, readFileSync } from "node:fs";

/** Runs as its own process, so a busy harness cannot distort what it measures. */
const [url, output, pidText] = process.argv.slice(2);
const TICKS_PER_SECOND = 100;
const PAGE_BYTES = 4_096;

function record(sample: Sample): void {
  appendFileSync(output!, `${JSON.stringify(sample)}\n`);
}

export type Sample =
  | { readonly kind: "probe"; readonly from: number; readonly to: number; readonly ok: boolean }
  | {
      readonly kind: "process";
      readonly at: number;
      readonly rss: number;
      readonly cpuMs: number;
      /** The main thread waits for the disk. */
      readonly onDisk: boolean;
    };

function readProcess(): void {
  let stat: string;
  let statm: string;
  try {
    stat = readFileSync(`/proc/${pidText}/stat`, "utf8");
    statm = readFileSync(`/proc/${pidText}/statm`, "utf8");
  } catch {
    process.exit(0);
  }
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  record({
    kind: "process",
    at: Date.now(),
    rss: Number(statm.split(" ")[1]) * PAGE_BYTES,
    cpuMs: ((Number(fields[11]) + Number(fields[12])) * 1_000) / TICKS_PER_SECOND,
    onDisk: fields[0] === "D",
  });
}

async function probe(): Promise<void> {
  const from = Date.now();
  const ok = await fetch(url!, { signal: AbortSignal.timeout(180_000) }).then(
    async (response) => {
      await response.arrayBuffer();
      return response.ok;
    },
    () => false,
  );
  record({ kind: "probe", from, to: Date.now(), ok });
  setTimeout(() => void probe(), 50);
}

if (import.meta.main) {
  setInterval(readProcess, 50);
  void probe();
}
