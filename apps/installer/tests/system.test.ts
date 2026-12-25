import { expect, it } from "bun:test";
import { command } from "../src/system";

it("captures the output and exit code of a command", async () => {
  const result = await command(["sh", "-c", "echo out; echo err >&2; exit 3"]);
  expect(result.unwrap()).toEqual({ code: 3, stdout: "out\n" });
});

it("passes input to a command", async () => {
  const result = await command(["cat"], { stdin: new Blob(["request"]) });
  expect(result.unwrap()).toEqual({ code: 0, stdout: "request" });
});

it.each([
  ["stops at the timeout signal", "exec sleep 20", {}],
  [
    "outlives the timeout signal and holds the output open",
    "trap '' TERM; sleep 20 & wait",
    { stdin: new Blob(["request"]) },
  ],
  [
    "outlives the timeout signal with inherited output",
    "trap '' TERM; while :; do :; done",
    { inherit: true },
  ],
])("reports the timeout of a command that %s", async (_name, script, options) => {
  const result = await command(["sh", "-c", script], { ...options, timeoutMs: 100 });
  expect(result.isErr() && result.error.message).toBe("sh timed out.");
});
