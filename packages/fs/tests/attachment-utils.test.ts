import { describe, expect, it } from "bun:test";

import {
  RestrictedToolPathError,
  resolveToolPathForRequestContext,
  resolveToolPathForRequestContextResult,
} from "../src/attachment-utils";
describe("attachment utils", () => {
  it("returns typed restricted-path failures while preserving the throwing API", () => {
    const params = {
      cwd: "/tmp",
      inputPath: "~/secret",
      context: { sessionId: "session-1", safetyMode: "restricted" as const },
    };
    const resolved = resolveToolPathForRequestContextResult(params);
    expect(resolved.status).toBe("error");
    if (resolved.status === "error") expect(RestrictedToolPathError.is(resolved.error)).toBeTrue();
    expect(() => resolveToolPathForRequestContext(params)).toThrow(RestrictedToolPathError);
  });
});
