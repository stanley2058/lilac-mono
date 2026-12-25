import { describe, expect, it, spyOn } from "bun:test";
import { Logger } from "@stanley2058/simple-module-logger";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { loadToolEnv, parseToolEnvResult } from "../src/tool-env";

describe("tool env", () => {
  it("parses strings and unexpired entries", () => {
    expect(
      parseToolEnvResult(
        {
          SIMPLE: "value",
          ACTIVE: { value: "token", expiresAt: "2026-07-11T07:00:00.000Z" },
          EXPIRED: { value: "old", expiresAt: 1 },
        },
        new Date("2026-07-11T06:00:00.000Z").getTime(),
      ).unwrap(),
    ).toEqual({ SIMPLE: "value", ACTIVE: "token" });
  });

  it("ignores invalid and reserved entries", () => {
    expect(
      parseToolEnvResult({
        "BAD-NAME": "value",
        LILAC_REQUEST_ID: "override",
        PATH: "/surprise",
        BASH_ENV: "/tmp/inject.sh",
        BASHOPTS: "failglob",
        CDPATH: "/tmp",
        ENV: "/tmp/inject.sh",
        PROMPT_COMMAND: "surprise",
        SHELLOPTS: "xtrace",
        BAD_VALUE: 42,
        BAD_DATE: { value: "token", expiresAt: "not-a-date" },
        EXTRA_PROPERTY: { value: "token", surprise: true },
        NULL_VALUE: "bad\0value",
        OK: "yes",
      }).unwrap(),
    ).toEqual({ OK: "yes" });
  });

  it("loads JSONC and observes file changes", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "lilac-tool-env-"));
    const secretDir = path.join(dataDir, "secret");
    const filePath = path.join(secretDir, "tool-env.jsonc");
    await fs.mkdir(secretDir);

    try {
      expect(await loadToolEnv(dataDir)).toEqual({});

      await fs.writeFile(filePath, '{ // first\n "TOKEN": "one",\n}', { mode: 0o600 });
      expect(await loadToolEnv(dataDir)).toEqual({ TOKEN: "one" });

      await fs.writeFile(filePath, '{ "TOKEN": "two" }', { mode: 0o600 });
      expect(await loadToolEnv(dataDir)).toEqual({ TOKEN: "two" });
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("reports successful JSON null as a schema validation warning", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "lilac-tool-env-"));
    const secretDir = path.join(dataDir, "secret");
    const warning = spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    await fs.mkdir(secretDir);

    try {
      await fs.writeFile(path.join(secretDir, "tool-env.jsonc"), "null", { mode: 0o600 });

      expect(await loadToolEnv(dataDir)).toEqual({});
      expect(warning).toHaveBeenCalledWith(
        "tool env ignored: failed to read or validate file",
        expect.objectContaining({ errorTag: "ToolEnvInvalidError" }),
      );

      await fs.writeFile(path.join(secretDir, "tool-env.jsonc"), "{ nope", { mode: 0o600 });
      expect(await loadToolEnv(dataDir)).toEqual({});
    } finally {
      warning.mockRestore();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});
