import { describe, expect, it } from "bun:test";
import { Result } from "better-result";

import { parseFriendlyByteSizeResult, parseFriendlyDurationMsResult } from "../friendly-units";

describe("friendly units", () => {
  it("parses decimal and binary byte sizes", () => {
    expect(parseFriendlyByteSizeResult("40KiB")).toEqual(Result.ok(40 * 1024));
    expect(parseFriendlyByteSizeResult("5MB")).toEqual(Result.ok(5_000_000));
    expect(parseFriendlyByteSizeResult("1.5MiB")).toEqual(Result.ok(1.5 * 1024 * 1024));
    expect(parseFriendlyByteSizeResult(123)).toEqual(Result.ok(123));
  });

  it("parses durations with deterministic months", () => {
    expect(parseFriendlyDurationMsResult("1m")).toEqual(Result.ok(60_000));
    expect(parseFriendlyDurationMsResult("6d")).toEqual(Result.ok(6 * 24 * 60 * 60 * 1000));
    expect(parseFriendlyDurationMsResult("3mo")).toEqual(Result.ok(3 * 30 * 24 * 60 * 60 * 1000));
  });

  it("rejects ambiguous, negative, unsupported, and unsafe values", () => {
    for (const value of ["1", "-1MiB", "1M", "1mB", "InfinityMiB", "1MiB trailing"]) {
      expect(parseFriendlyByteSizeResult(value).isErr()).toBe(true);
    }
    expect(parseFriendlyByteSizeResult(Number.POSITIVE_INFINITY).isErr()).toBe(true);
    expect(parseFriendlyDurationMsResult("1min").isErr()).toBe(true);
    expect(parseFriendlyDurationMsResult(-1).isErr()).toBe(true);
  });

  it("returns typed failures without throwing", () => {
    const invalidBytes = parseFriendlyByteSizeResult("1wat");
    expect(invalidBytes.status).toBe("error");
    if (invalidBytes.status === "error") {
      expect(invalidBytes.error._tag).toBe("FriendlyUnitInvalid");
    }

    const duration = parseFriendlyDurationMsResult("2s");
    expect(duration.status).toBe("ok");
    if (duration.status === "ok") expect(duration.value).toBe(2_000);
  });
});
