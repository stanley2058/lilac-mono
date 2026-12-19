import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Returns a function that puts an empty, fully migrated database at a path, unless a file is already
 * there, and returns that path. `create` runs the production migrations once per process, because
 * running them costs many times more than opening a migrated file.
 */
export function migratedDbTemplate(create: (path: string) => void): (path: string) => string {
  let template: Buffer | undefined;
  const build = () => {
    const directory = mkdtempSync(join(tmpdir(), "migrated-db-"));
    try {
      const path = join(directory, "template.sqlite");
      create(path);
      return readFileSync(path);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
  return (path) => {
    if (existsSync(path)) return path;
    template ??= build();
    writeFileSync(path, template, { flag: "wx" });
    return path;
  };
}
