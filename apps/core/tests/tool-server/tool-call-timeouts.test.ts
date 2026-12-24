import { describe, expect, it } from "bun:test";

import { builtinToolCallTimeoutMs } from "../../src/tool-server/tool-call-timeouts";

const MINUTE_MS = 60 * 1000;

describe("builtinToolCallTimeoutMs", () => {
  it.each([
    ["ssh.probe", 24 * 60 + 1],
    ["generate.image", 10 + 1],
    ["resource.materialize", 32 * 2 * 5 + 1],
  ])("ends %s after the limit of the tool itself", (callableId, minutes) => {
    expect(builtinToolCallTimeoutMs(callableId)).toBe(minutes * MINUTE_MS);
  });

  it("leaves other callables at the default", () => {
    expect(builtinToolCallTimeoutMs("fetch")).toBeUndefined();
    expect(builtinToolCallTimeoutMs("ssh.run")).toBeUndefined();
  });
});
