import { homedir } from "node:os";
import path from "node:path";

/**
 * Bun keys its transpiler cache by source content and looks for it under HOME, so a child with a
 * temporary HOME would parse every large module again. Add this to such a child's environment.
 */
export const TRANSPILER_CACHE_ENV = {
  BUN_RUNTIME_TRANSPILER_CACHE_PATH:
    process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH ?? path.join(homedir(), ".bun/install/cache/@t@"),
};
