import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { running } from "../../engine/globals";

/** `RESTRICTED_TMP_ROOT` in attachment-utils.ts, which the whole host has in common. */
const SHARED_ROOT = "/tmp/lilac-restricted";

/** Where the restricted sessions of a case keep their files. */
export function privateRoot(directory: string): string {
  return path.join(directory, "restricted");
}

/** Gives a case its own root for them, because the sessions of all cases have the same IDs. */
export function installPrivateDirectories(directory: string): Disposable {
  const { resolve } = path;
  const root = privateRoot(directory);
  path.resolve = (...parts) => {
    const [first, ...rest] = parts;
    return first === SHARED_ROOT && running.getStore() ? resolve(root, ...rest) : resolve(...parts);
  };
  syncBuiltinESMExports();
  return {
    [Symbol.dispose]() {
      path.resolve = resolve;
      syncBuiltinESMExports();
    },
  };
}
