import { expect, spyOn, test } from "bun:test";

import { RunnerConnection } from "@stanley2058/lilac-remote-runner";
import { Result } from "better-result";

import { remoteApplyPatch } from "../src/apply-patch/remote-apply-patch";

test("a patch that times out names the files that it already changed", async () => {
  const timeout = new AbortController();
  using _timeout = spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
  using _home = spyOn(RunnerConnection.prototype, "home").mockResolvedValue(Result.ok("/home/me"));
  using _call = spyOn(RunnerConnection.prototype, "call").mockImplementation(
    async (_request, schema) => {
      timeout.abort();
      const value = schema.parse({
        status: "failed",
        kind: "cancelled",
        message: "patch was cancelled. Earlier changes: A first.txt",
      });
      return Result.ok({ value, bytes: new Uint8Array() });
    },
  );
  const applied = await remoteApplyPatch({ host: "slow-host", cwd: "~", patchText: "" });
  expect(applied).toMatchObject({
    error: {
      message:
        "The patch on slow-host timed out after 600s: patch was cancelled. Earlier changes: A first.txt",
    },
  });
});
