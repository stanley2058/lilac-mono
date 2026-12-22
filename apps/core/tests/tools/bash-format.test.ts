import { describe, expect, it } from "bun:test";

import { formatBlockedMessage, redactSecrets } from "../../src/tools/bash-safety/format";

describe("bash output redaction", () => {
  it("redacts dynamically injected tool environment values wherever they appear", () => {
    expect(redactSecrets("before arbitrary-token after", ["arbitrary-token"])).toBe(
      "before <redacted> after",
    );
  });

  it("ignores empty values and redacts overlapping values longest-first", () => {
    expect(redactSecrets("token-long token", ["", "token", "token-long"])).toBe(
      "<redacted> <redacted>",
    );
  });

  it("redacts sensitive query parameters in quoted and unquoted callback URLs", () => {
    const input = [
      "curl http://localhost/callback?code=plain-code&state=plain-state&other=visible",
      `curl 'https://example.test/callback?token=quoted-token&key=quoted-key'`,
      `curl "https://example.test/callback?secret=quoted-secret#done"`,
      "curl https://example.test/callback?access_token=access-value&refresh_token=refresh-value",
      "curl https://example.test/callback?client-secret=client-value&api_key=key-value",
      "curl https://example.test/callback?code_verifier=verifier-value&other=visible",
    ].join("\n");

    const redacted = redactSecrets(input);

    expect(redacted).toContain(
      "http://localhost/callback?code=<redacted>&state=<redacted>&other=visible",
    );
    expect(redacted).toContain("'https://example.test/callback?token=<redacted>&key=<redacted>'");
    expect(redacted).toContain('"https://example.test/callback?secret=<redacted>#done"');
    expect(redacted).not.toContain("plain-code");
    expect(redacted).not.toContain("plain-state");
    expect(redacted).not.toContain("quoted-token");
    expect(redacted).not.toContain("quoted-key");
    expect(redacted).not.toContain("quoted-secret");
    for (const secret of [
      "access-value",
      "refresh-value",
      "client-value",
      "key-value",
      "verifier-value",
    ]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain("other=visible");
  });

  it("redacts an authorization header without removing the lines after it", () => {
    const body = Array.from({ length: 1_000 }, (_, index) => `line ${index}`);
    const text = ["> Host: example.test", "> Authorization: Bearer header-value", ...body].join(
      "\n",
    );

    expect(redactSecrets(text)).toBe(
      ["> Host: example.test", "> Authorization: <redacted>", ...body].join("\n"),
    );
  });

  it.each([
    [
      `curl -H 'Authorization: Basic abc=' https://x.test`,
      `curl -H 'Authorization: <redacted>' https://x.test`,
    ],
    [`-H "authorization: Digest user=a, nonce=b" next`, `-H "authorization: <redacted>" next`],
    ["Authorization: Bearer\n  wrapped-value\nnext", "Authorization: <redacted>\nnext"],
    ["Authorization:\n  Bearer wrapped-value\nnext", "Authorization:<redacted>\nnext"],
    ["Authorization: raw-value\nnext", "Authorization: <redacted>\nnext"],
    [
      "Authorization: AWS4-HMAC-SHA256\r\n  Credential=key/scope,\r\n\tSignature=value\r\nnext",
      "Authorization: <redacted>\r\nnext",
    ],
    [
      "> Authorization: Basic abc=\r\n> Host: x\r\n",
      "> Authorization: <redacted>\r\n> Host: x\r\n",
    ],
  ])("redacts the whole authorization value in %j", (input, expected) => {
    expect(redactSecrets(input)).toBe(expected);
  });

  it.each([
    "Authorization:\nstatus: ready\nlast",
    "Authorization:\n\nstatus: ready\nlast",
    "Authorization: Bearer\nstatus: ready\nlast",
    "  Authorization: Bearer header-value\n  Accept: json\nlast",
    "Authorization: Bearer header-value\n\n  status: ready\nlast",
  ])("keeps the lines after the authorization header in %j", (input) => {
    expect(redactSecrets(input).split("\n").slice(1)).toEqual(input.split("\n").slice(1));
  });

  it("redacts text with long runs of blank lines in linear time", () => {
    const text = `${"\n".repeat(200_000)}Authorization: Bearer header-value\nend`;

    expect(redactSecrets(text)).toBe(`${"\n".repeat(200_000)}Authorization: <redacted>\nend`);
  });

  it("redacts callback query secrets from blocked command and segment text", () => {
    const message = formatBlockedMessage({
      reason: "test block",
      command: "curl 'http://localhost/callback?code=command-code&state=command-state'",
      segment: "http://localhost/callback?token=segment-token",
      redact: redactSecrets,
    });

    expect(message).toContain("code=<redacted>&state=<redacted>");
    expect(message).toContain("token=<redacted>");
    expect(message).not.toContain("command-code");
    expect(message).not.toContain("command-state");
    expect(message).not.toContain("segment-token");
  });

  it("shows a safe correction without recommending the guardrail bypass", () => {
    const message = formatBlockedMessage({
      reason: "dynamic deletion target",
      hint: "Remove known literal child paths, then use rmdir.",
      command: 'rm -rf "$target"',
    });

    expect(message).toContain("Hint: Remove known literal child paths, then use rmdir.");
    expect(message).not.toContain("dangerouslyAllow");
  });
});
