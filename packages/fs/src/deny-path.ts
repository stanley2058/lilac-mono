import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";

import { captureFilesystemOperationSync } from "./filesystem-operation";
import { expandTilde } from "./tilde";

/**
 * Each deny path, and its real path when that differs. The runner does the same for its operations.
 * This is for programs that Core starts on a path itself.
 */
export function canonicalizeDenyPaths(denyPaths: readonly string[]): string[] {
  return denyPaths.flatMap((denyPath) => {
    const resolved = resolve(expandTilde(denyPath));
    const canonical = captureFilesystemOperationSync(() => realpathSync(resolved)).unwrapOr(
      resolved,
    );
    return canonical === resolved ? [resolved] : [resolved, canonical];
  });
}

export function isDeniedPathIn(path: string, denyPaths: readonly string[]): boolean {
  const normalized = resolve(path);
  return denyPaths.some((deny) => normalized === deny || normalized.startsWith(`${deny}${sep}`));
}
