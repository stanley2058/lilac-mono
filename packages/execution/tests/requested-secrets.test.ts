import { analyzeBashCommand } from "@stanley2058/lilac-bash-safety";
import { env } from "@stanley2058/lilac-utils";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { executeBash } from "../src/bash-impl";
import { bashTraceForms, sanitizeBashOutputText } from "../src/bash-output-sanitizer";
import { fsTool } from "../src/fs/fs";
import {
  REQUESTED_SECRET_IDLE_MS,
  REQUESTED_SECRET_MAX_AGE_MS,
  requestedSecretsDir,
  saveRequestedSecrets,
  sweepRequestedSecrets,
  useRequestedSecrets,
} from "../src/requested-secrets";
import { resolveExecuteResult } from "./resolve-execute-result";

async function save(dataDir: string, value: string) {
  const files = await saveRequestedSecrets(dataDir, [{ name: "secret", value, secret: true }]);
  return files.unwrap().secret!;
}

describe("requested secrets", () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "lilac-requested-secrets-"));
  });

  afterEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  it("saves the exact value in a file only the owner can read", async () => {
    const file = await save(dataDir, " p@ss word ");

    expect(path.dirname(file)).toBe(requestedSecretsDir(dataDir));
    expect(await fs.readFile(file, "utf8")).toBe(" p@ss word ");
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(path.dirname(file))).mode & 0o777).toBe(0o700);
  });

  it("does nothing before the first secret is saved", async () => {
    expect(await sweepRequestedSecrets(dataDir)).toEqual([]);
    expect(await useRequestedSecrets(dataDir, "ls")).toEqual([]);
  });

  it("deletes a file two hours after its last use", async () => {
    const file = await save(dataDir, "value");
    const savedAt = (await fs.stat(file)).mtimeMs;

    const usedAt = savedAt + REQUESTED_SECRET_IDLE_MS - 1_000;
    expect(await useRequestedSecrets(dataDir, `cat ${file}`, usedAt)).toContain("value");
    expect(await sweepRequestedSecrets(dataDir, usedAt + REQUESTED_SECRET_IDLE_MS - 1_000)).toEqual(
      [file],
    );
    expect(await sweepRequestedSecrets(dataDir, usedAt + REQUESTED_SECRET_IDLE_MS)).toEqual([]);
    expect(await fs.exists(file)).toBe(false);
  });

  it("keeps a visible value out of redaction and expires it like a secret", async () => {
    const files = (
      await saveRequestedSecrets(dataDir, [
        { name: "username", value: "stanza", secret: false },
        { name: "password", value: "hunter2", secret: true },
      ])
    ).unwrap();
    expect(await fs.readFile(files.username!, "utf8")).toBe("stanza");
    expect(await useRequestedSecrets(dataDir, "ls")).not.toContain("stanza");
    const expired = Date.now() + REQUESTED_SECRET_IDLE_MS + 1_000;
    expect(await sweepRequestedSecrets(dataDir, expired)).toEqual([]);
    expect(await fs.readdir(requestedSecretsDir(dataDir))).toEqual([]);
  });

  it("does not count another command as use", async () => {
    const file = await save(dataDir, "value");
    const savedAt = (await fs.stat(file)).mtimeMs;

    expect(await useRequestedSecrets(dataDir, "ls", savedAt + 60_000)).toContain("value");
    expect(await sweepRequestedSecrets(dataDir, savedAt + REQUESTED_SECRET_IDLE_MS)).toEqual([]);
  });

  it("deletes a file after a day even while commands use it", async () => {
    const file = await save(dataDir, "value");
    const createdAt = Number(path.basename(file).split("-")[0]);
    const lastUse = createdAt + REQUESTED_SECRET_MAX_AGE_MS - 1_000;
    await fs.utimes(file, new Date(lastUse), new Date(lastUse));

    expect(await sweepRequestedSecrets(dataDir, lastUse)).toEqual([file]);
    expect(await sweepRequestedSecrets(dataDir, createdAt + REQUESTED_SECRET_MAX_AGE_MS)).toEqual(
      [],
    );
  });

  it("returns absolute paths for a relative data directory", async () => {
    const file = await save(path.relative(process.cwd(), dataDir), "value");
    expect(file).toBe(path.join(requestedSecretsDir(dataDir), path.basename(file)));
  });

  it("leaves nothing behind when a write fails partway", async () => {
    const write = spyOn(fs, "writeFile").mockImplementationOnce(async (file) => {
      writeFileSync(String(file), "half");
      throw new Error("No space left on device");
    });
    const files = await saveRequestedSecrets(dataDir, [
      { name: "secret", value: "value", secret: true },
    ]);
    write.mockRestore();
    expect(files.isErr()).toBe(true);
    expect(await fs.readdir(requestedSecretsDir(dataDir))).toEqual([]);
  });

  it("redacts every form in which a Bash trace prints a value", async () => {
    const ascii = Array.from({ length: 95 }, (_, index) => String.fromCharCode(32 + index));
    const characters = [...ascii, "ü", "密", "🔑", "\u200b", "é\u2028", "\u0378\ue000"];
    const values = [
      ...characters.map((character) => `aQ${character}Zb`),
      `q${characters.join("")}z`,
    ];
    const command = `set -x; for v in "$@"; do
      : "Bearer $v"; w="$v"; export W="$v"; [[ x == "$v" ]]; [[ x =~ "$v" ]]; [[ $v == x ]]
    done`;
    for (const locale of ["C", "C.UTF-8"]) {
      const { stderr } = Bun.spawnSync(["bash", "-c", command, "bash", ...values], {
        env: { ...process.env, LC_ALL: locale },
      });
      const traces = stderr
        .toString()
        .split("\n")
        .filter((line) => line.startsWith("+ ") && !line.startsWith("+ for "));
      // `export` prints two lines.
      expect(traces).toHaveLength(values.length * 7);
      const exposed = traces.filter((line, index) => {
        const value = values[Math.floor(index / 7)]!;
        return !sanitizeBashOutputText(line, bashTraceForms(value)).includes("<redacted>");
      });
      expect(exposed).toEqual([]);
    }
  });

  it("redacts a traced secret in Bash output", async () => {
    const file = await save(env.dataDir, "hunter2's müde value");
    const result = await executeBash(
      { command: `export LC_ALL=C; set -x; test -n "$(cat ${file})"; echo done` },
      { environmentProvider: async () => ({}) },
    );
    expect(result.stdout).toContain("done");
    expect(result.stderr).toContain("<redacted>");
    expect(result.stderr).not.toContain("hunter2");
  });

  it("lets Bash use a file, redacts its value and keeps filesystem tools out", async () => {
    const file = await save(env.dataDir, "hunter2-requested-value");
    const command = `value="$(cat ${file})"; echo "length \${#value}"; echo "$value"; cat < ${file} >&2`;
    expect(analyzeBashCommand(command)).toBeNull();

    const result = await executeBash({ command }, { environmentProvider: async () => ({}) });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("length 23");
    expect(result.stdout + result.stderr).not.toContain("hunter2");
    expect(result.stdout).toContain("<redacted>");

    const read = await resolveExecuteResult(
      fsTool(env.dataDir).read.execute!(
        { path: file },
        { toolCallId: "read", messages: [], context: {} },
      ),
    );
    expect(read).toMatchObject({ success: false, error: { code: "PERMISSION" } });
  });
});
