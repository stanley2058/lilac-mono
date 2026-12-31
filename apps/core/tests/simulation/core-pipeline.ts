import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/** The modules of Core that decide the order in which it starts, stops and maintains its request pipeline. */
export type CorePipeline = {
  readonly pipeline: typeof import("../../src/runtime/request-pipeline");
  readonly start: typeof import("../../src/runtime/request-pipeline-start");
  readonly stop: typeof import("../../src/runtime/request-pipeline-stop");
  readonly stores: typeof import("../../src/runtime/core-durable-stores");
  readonly native: typeof import("../../src/runtime/native-surface-start");
};

const RUNTIME = path.resolve(import.meta.dir, "../../src/runtime");
const NAMES = [
  "core-durable-stores",
  "job-wakes",
  "native-surface-start",
  "request-delivery-maintenance",
  "request-pipeline",
  "request-pipeline-start",
  "request-pipeline-stop",
];
const IMPORT = /(\bfrom |\bimport\()"([^"]+)"/gu;

async function load(directory: string): Promise<CorePipeline> {
  const module = (name: string) => import(path.join(directory, `${name}.ts`));
  return {
    pipeline: await module("request-pipeline"),
    start: await module("request-pipeline-start"),
    stop: await module("request-pipeline-stop"),
    stores: await module("core-durable-stores"),
    native: await module("native-surface-start"),
  };
}

/** Points the imports of a module at the code of another revision. */
function rebase(source: string, core: string): string {
  return source.replace(IMPORT, (_match, keyword: string, name: string) => {
    if (NAMES.includes(name.slice(2))) return `${keyword}"${name}"`;
    const target = name.startsWith(".")
      ? path.resolve(core, "src/runtime", name)
      : Bun.resolveSync(name, core);
    return `${keyword}${JSON.stringify(target)}`;
  });
}

const loaded = new Map<string, Promise<CorePipeline>>();

/** An older revision has this order inside `create-core-runtime.ts`, where the simulator cannot reach it. */
async function loadOlder(root: string): Promise<CorePipeline> {
  const core = path.join(root, "apps/core");
  const delivery = path.join(root, "packages/request-delivery/src/publication-retry.ts");
  if (!existsSync(delivery)) throw new Error(`${root} is too old for the order of this checkout`);
  const directory = await mkdtemp(path.join(tmpdir(), "lilac-simulation-pipeline-"));
  try {
    for (const name of NAMES) {
      const source = await readFile(path.join(RUNTIME, `${name}.ts`), "utf8");
      await writeFile(path.join(directory, `${name}.ts`), rebase(source, core));
    }
    return await load(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export function loadCorePipeline(root: string): Promise<CorePipeline> {
  const runtime = path.join(root, "apps/core/src/runtime");
  const isShared = existsSync(path.join(runtime, "request-pipeline-start.ts"));
  const modules = loaded.get(root) ?? (isShared ? load(runtime) : loadOlder(root));
  loaded.set(root, modules);
  return modules;
}
