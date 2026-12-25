import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { LilacBus } from "@stanley2058/lilac-event-bus";
import { env } from "@stanley2058/lilac-utils";

import { Result } from "better-result";

import { hasGithubCollaboratorPermission } from "../src/github-api";
import { writeGithubAppSecret } from "../src/github-app";
import { writeGithubUserTokenSecret } from "../src/github-user-token";

import { startGithubWebhookServer } from "../src/webhook/github-webhook-server";

const privateKeyPem = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;

function serveGithub() {
  const failing = new Set<string>();
  let appLookups = 0;
  const issue = { id: 1, title: "issue", body: null, comments: 0, content: "eyes" };
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/app") appLookups += 1;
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
  return {
    server,
    failing,
    appLookups: () => appLookups,
    apiBaseUrl: server.url.href.replace(/\/$/u, ""),
  };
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
  setSystemTime();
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

describe("webhook bot logins", () => {
  async function startWebhook() {
    const probe = Bun.serve({ port: 0, fetch: () => new Response() });
    const port = probe.port;
    await probe.stop(true);
    Object.assign(env.github, {
      webhookSecret: "outage-test-secret",
      webhookPort: port,
      webhookPath: "/github",
    });
    let published = Promise.withResolvers<string>();
    const bus = {
      publish: async (
        _type: string,
        _payload: unknown,
        options: { headers: { request_id: string } },
      ) => {
        published.resolve(options.headers.request_id);
        return Result.ok({ duplicate: false });
      },
    } as unknown as LilacBus;
    const server = await startGithubWebhookServer({
      bus,
      subscriptionId: "outage-test",
      reportFatalError: (error) => published.reject(error),
      hasPublishedRequest: () => Result.ok(false),
    });
    let commentId = 1;
    /** Sends a comment that starts a run and returns the ID of the published request. */
    const comment = async (text: string) => {
      published = Promise.withResolvers();
      commentId += 1;
      const body = JSON.stringify({
        action: "created",
        repository: { full_name: "o/r" },
        issue: { number: 7 },
        comment: {
          id: commentId,
          body: text,
          author_association: "OWNER",
          user: { login: "stanley" },
        },
      });
      const signature = createHmac("sha256", "outage-test-secret").update(body).digest("hex");
      await fetch(`http://localhost:${port}/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "issue_comment",
          "x-hub-signature-256": `sha256=${signature}`,
        },
        body,
      });
      return published.promise;
    };
    return { server, comment };
  }

  it("answers mentions after a login lookup that failed at startup recovers", async () => {
    await configureApp();
    github.failing.add("/app");
    const { server, comment } = await startWebhook();
    github.failing.clear();
    expect(await comment("@lilac[bot] fix this")).toBe("github:o/r#7:2");
    await server.stop();
  });

  it("retries the login that failed when the other one resolved", async () => {
    await configureApp();
    await configureUser();
    github.failing.add("/app");
    const { server, comment } = await startWebhook();
    github.failing.clear();
    expect(await comment("@lilac[bot] fix this")).toBe("github:o/r#7:2");
    await server.stop();
  });

  it("looks a login up once per interval while it keeps failing", async () => {
    await configureApp();
    github.failing.add("/app");
    const { server, comment } = await startWebhook();
    const atStartup = github.appLookups();
    await comment("/lilac fix this");
    await comment("/lilac fix this");
    expect(github.appLookups()).toBe(atStartup + 1);

    setSystemTime(Date.now() + 61_000);
    await comment("/lilac fix this");
    expect(github.appLookups()).toBe(atStartup + 2);
    await server.stop();
  });
});
