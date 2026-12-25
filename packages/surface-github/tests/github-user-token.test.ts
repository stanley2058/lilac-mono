import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import fs, { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { getGithubEnvForBash, getGithubViewerLoginOrThrow } from "../src/github-auth";
import { writeGithubAppSecret } from "../src/github-app";
import {
  clearGithubUserTokenSecret,
  readGithubUserTokenSecret,
  readGithubUserTokenSecretResult,
  resolveGithubUserTokenSecretPath,
  writeGithubUserTokenSecret,
} from "../src/github-user-token";

type MockFetch = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => ReturnType<typeof fetch>;

function installMockFetch(handler: MockFetch): void {
  globalThis.fetch = Object.assign(handler, { preconnect: globalThis.fetch.preconnect });
}

describe("github user token secret", () => {
  let dataDir = "";
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), "lilac-gh-user-token-"));
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    if (!dataDir) return;
    await rm(dataDir, { recursive: true, force: true });
  });

  it("writes, reads, and clears token secret", async () => {
    const wrote = await writeGithubUserTokenSecret({
      dataDir,
      token: "  github_pat_exampletoken1234567890  ",
      host: "github.com",
      apiBaseUrl: "https://api.github.com",
      login: "octocat",
    });

    expect(wrote.jsonPath).toBe(resolveGithubUserTokenSecretPath(dataDir));
    expect(wrote.overwritten).toBe(false);

    const secret = await readGithubUserTokenSecret(dataDir);
    expect(secret).not.toBeNull();
    expect(secret?.type).toBe("github_user_token");
    expect(secret?.token).toBe("github_pat_exampletoken1234567890");
    expect(secret?.host).toBe("github.com");
    expect(secret?.apiBaseUrl).toBe("https://api.github.com");
    expect(secret?.login).toBe("octocat");

    await clearGithubUserTokenSecret(dataDir);
    const after = await readGithubUserTokenSecret(dataDir);
    expect(after).toBeNull();
  });

  it("never exposes credentials to other accounts and reports a failed chmod", async () => {
    const modes: number[] = [];
    const chmod = spyOn(fs, "chmod").mockImplementation(async (target) => {
      modes.push((await stat(String(target))).mode & 0o777);
      throw new Error("chmod refused");
    });
    const app = { dataDir, appId: 1, installationId: 2, privateKeyPem: "key" };
    const previousUmask = process.umask(0o022);
    try {
      await expect(writeGithubUserTokenSecret({ dataDir, token: "token" })).rejects.toThrow(
        "chmod refused",
      );
      await expect(writeGithubAppSecret(app)).rejects.toThrow("chmod refused");
      chmod.mockRestore();
      expect(modes).toEqual([0o600, 0o600]);
      expect((await stat(path.join(dataDir, "secret"))).mode & 0o777).toBe(0o700);
      const { jsonPath } = await writeGithubAppSecret(app);
      expect((await stat(jsonPath)).mode & 0o777).toBe(0o600);
    } finally {
      chmod.mockRestore();
      process.umask(previousUmask);
    }
  });

  it("prefers user token for canonical bash GitHub env", async () => {
    await writeGithubUserTokenSecret({
      dataDir,
      token: "github_pat_exampletoken1234567890",
      host: "github.com",
      apiBaseUrl: "https://api.github.com",
      login: "octocat",
    });

    const vars = await getGithubEnvForBash({ dataDir });

    expect(vars.GH_TOKEN).toBe("github_pat_exampletoken1234567890");
    expect(vars.GITHUB_TOKEN).toBe("github_pat_exampletoken1234567890");
    expect(vars.LILAC_GITHUB_USER_TOKEN).toBe("github_pat_exampletoken1234567890");
    expect(vars.GH_HOST).toBe("github.com");
    expect(vars.LILAC_GITHUB_USER_HOST).toBe("github.com");
  });

  it("does not throw when user token secret is malformed", async () => {
    const malformedDataDir = path.join(dataDir, "abc");
    const secretPath = resolveGithubUserTokenSecretPath(malformedDataDir);
    await mkdir(path.join(malformedDataDir, "secret"), { recursive: true });
    await writeFile(
      secretPath,
      JSON.stringify({ type: "github_user_token", token: "abc", host: "" }),
      "utf8",
    );

    await expect(getGithubEnvForBash({ dataDir: malformedDataDir })).resolves.toEqual({});

    const read = await readGithubUserTokenSecretResult(malformedDataDir);
    expect(read.status).toBe("error");
    if (read.status === "error") {
      expect(read.error).toMatchObject({
        _tag: "GithubUserTokenSecretReadError",
        secretPath,
      });
      expect(read.error.message).toBe(`Invalid GitHub user token secret at ${secretPath}`);
    }
  });

  it("rejects empty host when writing", async () => {
    await expect(
      writeGithubUserTokenSecret({
        dataDir,
        token: "github_pat_exampletoken1234567890",
        host: "",
      }),
    ).rejects.toThrow();
  });

  it("does not cache failed or non-2xx authenticated user lookups", async () => {
    for (const failure of ["network", "non-2xx", "invalid-response"] as const) {
      let calls = 0;
      const token = `github_pat_retry_${failure}_${crypto.randomUUID()}`;
      installMockFetch(async () => {
        calls += 1;
        if (calls === 1) {
          if (failure === "network") throw new Error("temporary network failure");
          if (failure === "non-2xx") {
            return new Response("temporarily unavailable", { status: 503 });
          }
          return Response.json({ login: "" });
        }
        return Response.json({ login: "Recovered-Owner" });
      });

      await expect(
        getGithubViewerLoginOrThrow({ apiBaseUrl: "https://api.github.test", token }),
      ).rejects.toThrow();
      await expect(
        getGithubViewerLoginOrThrow({ apiBaseUrl: "https://api.github.test", token }),
      ).resolves.toBe("Recovered-Owner");
      expect(calls).toBe(2);
    }
  });
});
