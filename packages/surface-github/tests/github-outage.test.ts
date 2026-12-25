import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { env } from "@stanley2058/lilac-utils";

import { hasGithubCollaboratorPermission } from "../src/github-api";
import { writeGithubAppSecret } from "../src/github-app";
import { writeGithubUserTokenSecret } from "../src/github-user-token";

const privateKeyPem = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;

function serveGithub() {
  const failing = new Set<string>();
  const issue = { id: 1, title: "issue", body: null, comments: 0, content: "eyes" };
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (failing.has(pathname)) return new Response("unavailable", { status: 503 });
      if (pathname === "/app") return Response.json({ slug: "lilac" });
      if (pathname === "/user") return Response.json({ login: "octocat" });
      if (pathname.endsWith("/access_tokens"))
        return Response.json({ token: "minted", expires_at: "2999-01-01T00:00:00Z" });
      if (pathname.endsWith("/permission")) return Response.json({ permission: "write" });
      if (pathname.endsWith("/comments")) return Response.json([]);
      return Response.json(issue);
    },
  });
  return { server, failing, apiBaseUrl: server.url.href.replace(/\/$/u, "") };
}

let github: ReturnType<typeof serveGithub>;
let dataDir = "";
const previous = { dataDir: env.dataDir, github: { ...env.github } };

beforeEach(async () => {
  github = serveGithub();
  dataDir = await mkdtemp(path.join(os.tmpdir(), "lilac-github-outage-"));
  Object.assign(env, { dataDir });
});

afterEach(async () => {
  Object.assign(env, { dataDir: previous.dataDir });
  Object.assign(env.github, previous.github);
  await github.server.stop(true);
  await rm(dataDir, { recursive: true, force: true });
});

function configureApp() {
  return writeGithubAppSecret({
    dataDir,
    appId: 1,
    installationId: 2,
    apiBaseUrl: github.apiBaseUrl,
    privateKeyPem,
  });
}

function configureUser() {
  return writeGithubUserTokenSecret({
    dataDir,
    token: `token-${crypto.randomUUID()}`,
    apiBaseUrl: github.apiBaseUrl,
  });
}

describe("collaborator lookup", () => {
  const input = { owner: "o", repo: "r", login: "writer" };

  it("reports a failed token mint instead of calling the person untrusted", async () => {
    await configureApp();
    github.failing.add("/app/installations/2/access_tokens");
    await expect(hasGithubCollaboratorPermission(input)).rejects.toThrow("503");
    github.failing.clear();
    expect(await hasGithubCollaboratorPermission(input)).toBe(true);
  });

  it("falls back to the user token when the mint fails", async () => {
    await configureApp();
    await configureUser();
    github.failing.add("/app/installations/2/access_tokens");
    expect(await hasGithubCollaboratorPermission(input)).toBe(true);
  });

  it("trusts nobody without GitHub auth", async () => {
    expect(await hasGithubCollaboratorPermission(input)).toBe(false);
  });
});
