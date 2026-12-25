import { describe, expect, it } from "bun:test";

import { createBashOutputSanitizer, sanitizeBashOutputText } from "../src/bash-output-sanitizer";
import {
  formatBlockedMessage,
  redactSecrets,
} from "@stanley2058/lilac-tool-results/secret-redaction";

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
    [
      "Authorization: Bearer\n  wrapped-value\nnext",
      "Authorization: <redacted>\n  <redacted>\nnext",
    ],
    ["Authorization:\n  Bearer wrapped-value\nnext", "Authorization:\n  <redacted>\nnext"],
    ["Authorization: raw-value\nnext", "Authorization: <redacted>\nnext"],
    [
      "> Authorization: first-value\n> Authorization:   second-value",
      "> Authorization: <redacted>\n> Authorization:   <redacted>",
    ],
    ["Authorization: raw-value\u2028next", "Authorization: <redacted>\u2028next"],
    [
      "Authorization: AWS4-HMAC-SHA256\r\n  Credential=key/scope,\r\n\tSignature=value\r\nnext",
      "Authorization: <redacted>\r\n  <redacted>\r\n\t<redacted>\r\nnext",
    ],
    [
      "Authorization: Bearer\r\n \r\n\twrapped-value\r\nHost: x",
      "Authorization: <redacted>\r\n \r\n\t<redacted>\r\nHost: x",
    ],
    [
      "> Authorization: Bearer\r\n> \twrapped-value\r\n> Host: x",
      "> Authorization: <redacted>\r\n<redacted>\r\n> Host: x",
    ],
    [
      " Authorization: Bearer\n-  old-value\n+  new-value\n-Accept: json\n+Accept: text",
      " Authorization: <redacted>\n<redacted>\n<redacted>\n-Accept: json\n+Accept: text",
    ],
    [
      "9:Authorization: Bearer\n10-  wrapped-value\n11-Host: x",
      "9:Authorization: <redacted>\n<redacted>\n11-Host: x",
    ],
    [
      "     9\tAuthorization: Bearer\n    10\t  wrapped-value\n    11\tHost: x",
      "     9\tAuthorization: <redacted>\n    <redacted>\n    11\tHost: x",
    ],
    [
      "a.http:12:Authorization: Bearer\na.http-13-  wrapped-value\na.http-14-Host: x",
      "a.http:12:Authorization: <redacted>\n<redacted>\na.http-14-Host: x",
    ],
    [
      "a.http:Authorization: Bearer\na.http-  wrapped-value\na.http-Host: x",
      "a.http:Authorization: <redacted>\n<redacted>\na.http-Host: x",
    ],
    [
      "core-1  | Authorization: Bearer\ncore-1  |   wrapped-value\ncore-1  | Host: x",
      "core-1  | Authorization: <redacted>\n<redacted>\ncore-1  | Host: x",
    ],
    [
      "12:$ curl -H 'Authorization: Bearer\n13-  wrapped-value' https://x.test\n14-next",
      "12:$ curl -H 'Authorization: <redacted>\n<redacted>' https://x.test\n14-next",
    ],
    [
      "> curl -H 'Authorization: Bearer\n>   first-value' -H 'Proxy-Authorization: Basic\n>   second-value' https://x.test",
      "> curl -H 'Authorization: <redacted>\n<redacted>' -H 'Proxy-Authorization: <redacted>\n<redacted>' https://x.test",
    ],
    [
      "- Authorization: >-\n    Bearer wrapped-value\n  Accept: json",
      "- Authorization: <redacted>\n    <redacted>\n  Accept: json",
    ],
    [
      "curl -H 'Authorization: Bearer\n  wrapped-value' https://x.test\n  next",
      "curl -H 'Authorization: <redacted>\n  <redacted>' https://x.test\n  next",
    ],
    [
      "curl -H 'Authorization: Bearer\n  first-value\n  ' -H 'Proxy-Authorization: Basic second-value' https://x.test",
      "curl -H 'Authorization: <redacted>\n  <redacted>\n  ' -H 'Proxy-Authorization: <redacted>' https://x.test",
    ],
    [
      "> Authorization: Basic abc=\r\n> Host: x\r\n",
      "> Authorization: <redacted>\r\n> Host: x\r\n",
    ],
    [
      "my a.http:12:Authorization: Bearer\nmy a.http-13-  wrapped-value\nmy a.http-14-Host: x",
      "my a.http:12:Authorization: <redacted>\n<redacted>\nmy a.http-14-Host: x",
    ],
    [
      "a.http:     2:\tAuthorization: Bearer\na.http-     3-\t  wrapped-value\na.http-     4-\tHost: x",
      "a.http:     2:\tAuthorization: <redacted>\n<redacted>\na.http-     4-\tHost: x",
    ],
    [
      "a.http:2:5:    Authorization: Bearer\na.http-3-      wrapped-value\na.http-4-    Host: x",
      "a.http:2:5:    Authorization: <redacted>\n<redacted>\na.http-4-    Host: x",
    ],
    [
      "9 Authorization: Bearer\n10   wrapped-value\n11 Host: x",
      "9 Authorization: <redacted>\n<redacted>\n11 Host: x",
    ],
    [
      "10:00:59.1Z Authorization: Bearer\n10:01:00.2Z   wrapped-value\n10:01:00.3Z Host: x",
      "10:00:59.1Z Authorization: <redacted>\n<redacted>\n10:01:00.3Z Host: x",
    ],
    [
      "a5720abb (A 2026-12-22 9) Authorization: Bearer\n5ca96455 (B 2026-12-20 10)   wrapped-value\na5720abb (A 2026-12-22 11) Host: x",
      "a5720abb (A 2026-12-22 9) Authorization: <redacted>\n<redacted>\na5720abb (A 2026-12-22 11) Host: x",
    ],
    [
      "Authorization: Bearer$\n^Iwrapped-value$\nHost: x$",
      "Authorization: <redacted>\n<redacted>\nHost: x$",
    ],
    [
      "-Authorization: Bearer\n+X-Internal: Bearer\n   shared-value\n Host: x",
      "-Authorization: <redacted>\n+X-Internal: Bearer\n   <redacted>\n Host: x",
    ],
    [
      "7:-Authorization: Bearer\n8-+X-Internal: Bearer\n9-   shared-value\n10- Host: x",
      "7:-Authorization: <redacted>\n8-+X-Internal: Bearer\n<redacted>\n10- Host: x",
    ],
    [
      "   Authorization: >-\n+\n     shared-value\n   Host: x",
      "   Authorization: <redacted>\n+\n     <redacted>\n   Host: x",
    ],
    [
      " Authorization: Digest a=b,\n+Accept: json\n   c=shared-value\n Host: x",
      " Authorization: <redacted>\n+Accept: json\n   <redacted>\n Host: x",
    ],
    [
      ` -H "Authorization: Bearer\n-  old-value" https://x.test\n+  new-value" https://x.test\n next`,
      ` -H "Authorization: <redacted>\n<redacted>" https://x.test\n<redacted>" https://x.test\n next`,
    ],
    [
      "@@ -3,2 +3,2 @@ Authorization: Bearer\n-  old-value\n+  new-value\n Host: x",
      "@@ -3,2 +3,2 @@ Authorization: <redacted>\n<redacted>\n<redacted>\n Host: x",
    ],
    [
      "@@@ -1,3 -1,3 +1,3 @@@\n  Authorization: Bearer\n-   first-value\n -  second-value\n++  new-value\n  Host: x",
      "@@@ -1,3 -1,3 +1,3 @@@\n  Authorization: <redacted>\n<redacted>\n <redacted>\n<redacted>\n  Host: x",
    ],
    [
      "! Authorization: Bearer\n    wrapped-value\n  Host: x",
      "! Authorization: <redacted>\n    <redacted>\n  Host: x",
    ],
    [
      `-H "Authorization: Bearer \\\nwrapped-value" https://x.test\nnext`,
      `-H "Authorization: <redacted>\n<redacted>" https://x.test\nnext`,
    ],
    [
      `004d: Authorization: Bearer ${"a".repeat(42)}\n008d: ${"b".repeat(64)}\n00cd: ccc\n00d2: Host: x`,
      "004d: Authorization: <redacted>\n<redacted>\n<redacted>\n00d2: Host: x",
    ],
    [
      `9:004d: Authorization: Bearer ${"a".repeat(42)}\n10-008d: ccc\n11-0092: Host: x`,
      "9:004d: Authorization: <redacted>\n<redacted>\n11-0092: Host: x",
    ],
    [
      "9:  Authorization: >-\n29-    wrapped-value\n47-  Host: x",
      "9:  Authorization: <redacted>\n<redacted>\n47-  Host: x",
    ],
    [
      "a.http:0:Authorization: Digest a=b,\na.http-27-  c=é,\na.http-35-  d=wrapped-value\na.http-53-Host: x",
      "a.http:0:Authorization: <redacted>\n<redacted>\n<redacted>\na.http-53-Host: x",
    ],
    [
      "0:  Authorization: >-\n20:    wrapped-value\n58:    port: 443",
      "0:  Authorization: <redacted>\n<redacted>\n58:    port: 443",
    ],
    [
      " 0:\t  Authorization: >-\n20-\t    wrapped-value\n38-\t  Host: x",
      " 0:\t  Authorization: <redacted>\n<redacted>\n38-\t  Host: x",
    ],
    [
      "0:curl -H 'Authorization: Bearer\n31:  first-value' -H 'Authorization: Bearer\n72-  second-value' \\\n90-  https://example.test",
      "0:curl -H 'Authorization: <redacted>\n<redacted>' -H 'Authorization: <redacted>\n<redacted>' \\\n90-  https://example.test",
    ],
    [
      "0:Authorization: OAuth key=consumer-value,\n41-  signature=wrapped-value\n67-Host: x",
      "0:Authorization: <redacted>\n<redacted>\n67-Host: x",
    ],
    [
      "0:Andr\uFFFD\uFFFD: Authorization: Digest a=b,\n35-Andr\uFFFD\uFFFD:   response=wrapped-value\n68-Andr\uFFFD\uFFFD: Host: x",
      "0:Andr\uFFFD\uFFFD: Authorization: <redacted>\n<redacted>\n68-Andr\uFFFD\uFFFD: Host: x",
    ],
    [
      "2:Authorization: Bearer\n4:  wrapped-value\n5:Host: x",
      "2:Authorization: <redacted>\n<redacted>\n5:Host: x",
    ],
    [
      "^4e5e989 (A B 1) Authorization: Bearer\n7b5bdeab (A B 2) \n^4e5e989 (A B 3)   wrapped-value\n^4e5e989 (A B 4) Host: x",
      "^4e5e989 (A B 1) Authorization: <redacted>\n7b5bdeab (A B 2) \n<redacted>\n^4e5e989 (A B 4) Host: x",
    ],
    [
      `curl -H "Authorization: Bearer first-\\\nsecond-\\\nthird" \\\n  -H "Accept: json"`,
      `curl -H "Authorization: <redacted>\n<redacted>\n<redacted>" \\\n  -H "Accept: json"`,
    ],
    [
      " Authorization: >-\n-  old-value\n\\ No newline at end of file\n+  new-value\n\\ No newline at end of file",
      " Authorization: <redacted>\n<redacted>\n\\ No newline at end of file\n<redacted>\n\\ No newline at end of file",
    ],
    [
      `Authorization: Basic ${"a".repeat(76)}\nbbb=\nHost: x`,
      "Authorization: <redacted>\n<redacted>\nHost: x",
    ],
    [`Authorization: "Bearer value" next`, `Authorization: "<redacted>" next`],
    [`{"Authorization": "Bearer value", "n": 1}`, `{"Authorization": "<redacted>", "n": 1}`],
    [`{'authorization':'value','n':1}`, `{'authorization':'<redacted>','n':1}`],
    [
      `"{\\"Authorization\\": \\"Bearer value\\", \\"n\\": 1}"`,
      `"{\\"Authorization\\": \\"<redacted>\\", \\"n\\": 1}"`,
    ],
    [
      `{"Authorization": "Digest username=\\"a\\", response=\\"b\\"", "n": 1}`,
      `{"Authorization": "<redacted>", "n": 1}`,
    ],
    [`{"Authorization":["Bearer value"],"n":1}`, `{"Authorization":["<redacted>"],"n":1}`],
    [
      `{\n  "Authorization": [\n    "Bearer value"\n  ],\n  "n": [\n    "a"\n  ]\n}`,
      `{\n  "Authorization": [\n    "<redacted>"\n  ],\n  "n": [\n    "a"\n  ]\n}`,
    ],
    [`Authorization:\n  "Bearer value"\nnext: "a"`, `Authorization:\n  "<redacted>"\nnext: "a"`],
    [
      `10:  Authorization:\n11-    'Digest a=b,\n12-     c=value'\n13-  next: 'a'`,
      `10:  Authorization:\n11-    '<redacted>\n<redacted>'\n13-  next: 'a'`,
    ],
    [
      `Authorization: "Bearer\n  wrapped-value"\nnext: "a"`,
      `Authorization: "<redacted>\n  <redacted>"\nnext: "a"`,
    ],
    [
      `"Authorization": Bearer\n  wrapped-value\nnext`,
      `"Authorization": <redacted>\n  <redacted>\nnext`,
    ],
    [
      `Authorization: Digest username="a", cnonce="", response="value"\nHost: x`,
      "Authorization: <redacted>\nHost: x",
    ],
    [
      `Authorization: Digest username=" a", realm=" b", response="value"\nHost: x`,
      "Authorization: <redacted>\nHost: x",
    ],
    [
      `Authorization: Bearer value\n  Digest note="a" next\nHost: x`,
      `Authorization: <redacted>\n  <redacted>"a" next\nHost: x`,
    ],
    [
      `Authorization: Digest\n  username="a",\n  response="value"\nHost: x`,
      "Authorization: <redacted>\n  <redacted>\n  <redacted>\nHost: x",
    ],
    [
      `> Authorization: Digest username="a",\n>   Proxy-Authorization: Bearer\n    value\nHost: x`,
      "> Authorization: <redacted>\n<redacted>\n    <redacted>\nHost: x",
    ],
    [
      `Authorization:\n  Digest username="a",\n  response="value"\nHost: x`,
      "Authorization:\n  <redacted>\n  <redacted>\nHost: x",
    ],
    [
      `Authorization: Digest realm="a \\"b\\" c", response="value"\nHost: x`,
      "Authorization: <redacted>\nHost: x",
    ],
    [
      `12:Authorization: Digest username="a",\n13-  response="value"\n14-Host: x`,
      "12:Authorization: <redacted>\n<redacted>\n14-Host: x",
    ],
    [
      `curl -H 'Authorization: Digest username="a", response="value"' "https://x.test"`,
      `curl -H 'Authorization: <redacted>' "https://x.test"`,
    ],
    [
      `curl -H 'Authorization: Digest username="a",\n  response="value"' "https://x.test"`,
      `curl -H 'Authorization: <redacted>\n  <redacted>' "https://x.test"`,
    ],
    [
      `curl -H "Authorization: Digest username=\\"a\\", response=\\"value\\"" "https://x.test"`,
      `curl -H "Authorization: <redacted>" "https://x.test"`,
    ],
    [
      `{"msg":"sent Authorization: Digest username=\\"a\\", response=\\"value\\"","n":1}`,
      `{"msg":"sent Authorization: <redacted>","n":1}`,
    ],
    [
      `curl -H "Authorization: Basic\n  abc=" "https://x.test"`,
      `curl -H "Authorization: <redacted>\n  <redacted>" "https://x.test"`,
    ],
    [
      `@@ -1,2 +1,2 @@ Authorization: Bearer\n     "Authorization": "Bearer value",\n     "n": 1`,
      `@@ -1,2 +1,2 @@ Authorization: <redacted>\n     "<redacted>": "<redacted>",\n     "n": 1`,
    ],
    [
      `Authorization: Bearer\n  Authorization: "Bearer value"\nHost: x`,
      `Authorization: <redacted>\n  <redacted>"<redacted>"\nHost: x`,
    ],
    [
      `Authorization: Bearer\n  a: { Authorization: "Bearer value" }\nHost: x`,
      `Authorization: <redacted>\n  <redacted>"<redacted>" }\nHost: x`,
    ],
  ])("redacts the whole authorization value in %j", (input, expected) => {
    expect(redactSecrets(input)).toBe(expected);
    for (let cut = 1; cut < input.length; cut += 1) {
      const sanitizer = createBashOutputSanitizer([]);
      const parts = [input.slice(0, cut), input.slice(cut)].map((part) => Buffer.from(part));
      const output = parts.map((part) => sanitizer.write(part)).join("") + sanitizer.end();
      expect(output).toBe(sanitizeBashOutputText(input));
      expect(output).toBe(redactSecrets(input.replaceAll("\r", "")));
    }
  });

  it.each([
    "Authorization:\nstatus: ready\nlast",
    "Authorization:\n\nstatus: ready\nlast",
    "Authorization: Bearer\nstatus: ready\nlast",
    "Authorization: Bearer\nA line\nlast",
    "-  Authorization: Bearer header-value\n+    status: ready\nlast",
    "a1.yaml:1:Authorization: Bearer header-value\na2.yaml:2:  status: ready\nlast",
    "Authorization: Bearer\n- item\n200 OK\nlast",
    "  Authorization: Bearer header-value\n  Accept: json\nlast",
    "> Authorization: Bearer header-value\n  status: ready\nlast",
    "a.http:1:Authorization: Bearer\nb.http:7:    status: ready\nlast",
    "step-1.http:1:Authorization: Bearer header-value\nstep-2.http:2:  ready\nlast",
    "web-1  | Authorization: Bearer header-value\nweb-2  |   ready\nlast",
    "  - Authorization: Bearer header-value\n    Accept: json\n  - next",
    "-    Authorization: Bearer\n+    Accept: json\n     ready\nlast",
    "-Authorization: Bearer header-value\n\\ No newline at end of file\n+Accept: json",
    "2:  authorization: string;\n4:    return token;\nlast",
    "a.ts:2:5:  authorization: string;\na.ts:9:7:    return token;\nlast",
    "  Authorization: Bearer\n--\n    ready\nlast",
    "1:  authorization: required\n9:      port: 443\nlast",
    "2:  authorization: string\n6:    return true\nlast",
    "1:Authorization: Digest a=b,\n27:  port: 443\nlast",
    `004d: Authorization: Bearer ${"a".repeat(42)}\n008f: Host: x\nlast`,
    `Authorization: Basic ${"a".repeat(76)}\nHost: example.test\nlast`,
    "@@ -3,2 +3,3 @@ Authorization: Bearer header-value\n Accept: json\n+Host: x\nlast",
    "  send(authorization: string) {\n  status: ready\nlast",
    "Authorization: Bearer header-value\n\n  status: ready\nlast",
    `  "Authorization": "Bearer header-value",\n    "status": "ready"\nlast`,
    `  authorization: "Bearer " + token,\n    status: ready,\nlast`,
    `  headers.push('Authorization: ' + token);\n    next(ready);\nlast`,
    `  "authorization": {\n    "type": "bearer"\n  }\nlast`,
  ])("keeps the lines after the authorization header in %j", (input) => {
    expect(redactSecrets(input).split("\n").slice(1)).toEqual(input.split("\n").slice(1));
  });

  it("reads a long chain of numbers before an authorization header in linear time", () => {
    const chain = "1T1-".repeat(100_000);

    expect(redactSecrets(`${chain}Authorization: Bearer header-value`)).toBe(
      `${chain}Authorization: <redacted>`,
    );
  });

  it.each(["\n", "\u2028"])("redacts text with long runs of %j in linear time", (lineBreak) => {
    const breaks = lineBreak.repeat(200_000);

    expect(redactSecrets(`${breaks}Authorization: Bearer header-value${breaks}end`)).toBe(
      `${breaks}Authorization: <redacted>${breaks}end`,
    );
  });

  it.each([
    ["API_KEY=a.b/c+d== next", "API_KEY=<redacted> next"],
    [`{"c":"API_KEY=value","next":1}`, `{"c":"API_KEY=<redacted>","next":1}`],
    ["prompt_tokens=12&user=a", "prompt_tokens=<redacted>&user=a"],
    ["DB_PASSWORD=ab#cd next", "DB_PASSWORD=<redacted> next"],
    ["DB_PASSWORD='ab#cd' next", "DB_PASSWORD=<redacted>' next"],
    ["https://x.test/?token=value#part", "https://x.test/?token=<redacted>#part"],
    ["https://x.test/?a=1&token=value#part", "https://x.test/?a=1&token=<redacted>#part"],
    ["curl -d 'user=a&password=ab#cd' x", "curl -d 'user=a&password=<redacted>' x"],
    ["user=a&password=ab#c#d&b=1", "user=a&password=<redacted>&b=1"],
    ["https://x.test/#a?token=ab#cd", "https://x.test/#a?token=<redacted>"],
    [`API_KEY="value" next`, `API_KEY=<redacted>" next`],
    [`API_KEY='value';next`, `API_KEY=<redacted>';next`],
    [`API_KEY="""value"""`, `API_KEY=<redacted>"""`],
    [`"API_KEY=\\"value\\" next"`, `"API_KEY=<redacted>" next"`],
    [`API_KEY=$'value' next`, `API_KEY=<redacted>' next`],
    [`connect(password=b"value", port=1)`, `connect(password=<redacted>", port=1)`],
    [`if (token=="value")`, `if (token=<redacted>")`],
    [`token=["value"]`, `token=<redacted>"]`],
    [`<A apiKey="value" next />`, `<A apiKey=<redacted>" next />`],
    [`<A publishableKey={"value"} next />`, `<A publishableKey={<redacted>"} next />`],
    ["apiKey=value next", "apiKey=<redacted> next"],
    ["key=value next", "key=<redacted> next"],
    ["API_KEY={value} next", "API_KEY=<redacted> next"],
    ["export KEY={value} next", "export KEY=<redacted> next"],
    ["Password={value} next", "Password=<redacted> next"],
    ["<A key={API_KEY=value} />", "<A key={API_KEY=<redacted> />"],
    [`https://x.test/?client-token="value"&a=1`, `https://x.test/?client-token=<redacted>"&a=1`],
  ])("ends the value in %j at a quote, `&`, or the fragment of a URL", (input, expected) => {
    expect(redactSecrets(input)).toBe(expected);
    expect(sanitizeBashOutputText(input)).toBe(expected);
  });

  it.each([
    "<li key={item.id}>",
    "<A key={`${index}-a`} itemKey={(item) => item.id} />",
    "onKeyDown={(event) => {",
    "  aria-keyshortcuts={",
    `resetKey={text ?? "idle"}`,
  ])("keeps the expression in %j", (input) => {
    expect(redactSecrets(input)).toBe(input);
    for (let cut = 1; cut < input.length; cut += 1) {
      const sanitizer = createBashOutputSanitizer([]);
      const parts = [input.slice(0, cut), input.slice(cut)].map((part) => Buffer.from(part));
      expect(parts.map((part) => sanitizer.write(part)).join("") + sanitizer.end()).toBe(input);
    }
  });

  it.each([
    ["@@ -1,2 +1,2 @@", 80],
    ["@@@ -1,2 -1,2 +1,2 @@@", 39],
    ["@@ -1 +1 @@", 40],
  ])("redacts a URL password that the heading of %j cuts at %i bytes", (lineNumbers, length) => {
    const heading = "fatal: 'https://user:".padEnd(length, "x");

    expect(redactSecrets(`${lineNumbers} ${heading}\n next`)).toBe(
      `${lineNumbers} fatal: 'https://<redacted>:<redacted>\n next`,
    );
  });

  it.each([
    ["https://user:12".padEnd(80, "!"), "https://<redacted>:<redacted>"],
    [`${"https://user:".padEnd(38, "x")}\uFFFD`, "https://<redacted>:<redacted>"],
    ["'http://[::1]:3000'".padStart(80, "x"), "'http://[::1]:3000'"],
    ["'http://localhost:3000',".padStart(80, "x"), "'http://localhost:3000',"],
  ])("tells a cut password from a port in the heading %j", (heading, end) => {
    expect(redactSecrets(`@@ -1 +1 @@ ${heading}\n next`)).toEndWith(`${end}\n next`);
  });

  it("redacts a cut URL password when a secret before it changes the length of the heading", () => {
    const heading = `const API_KEY="value"; https://user:`.padEnd(80, "x");
    const input = `@@ -1,2 +1,2 @@ ${heading}\n next`;

    const redacted = redactSecrets(input);
    expect(redacted).toEndWith("https://<redacted>:<redacted>\n next");
    expect(sanitizeBashOutputText(input)).toBe(redacted);
  });

  it.each([
    "@@ -1,2 +1,2 @@ const url = `http://localhost:${port}`;\n next",
    `@@ -1,2 +1,2 @@ ${"http://localhost:3000".padStart(80, "x")}\n next`,
    `${"http://localhost:port".padStart(80, "x")}\n next`,
  ])("keeps the port in %j", (input) => {
    expect(redactSecrets(input)).toBe(input);
  });

  it.each([
    " ",
    "\n",
    '"',
    "'",
    "<",
    "@",
    "KEY",
    "key={",
    "@@ -1 ",
    ' a="',
    "?key",
    "&",
    "http://a:",
  ])("reads a long run of %j in linear time", (part) => {
    const run = part.repeat((256 * 1024) / part.length);

    expect(redactSecrets(`${run}\nAuthorization: Bearer header-value`)).toBe(
      `${run}\nAuthorization: <redacted>`,
    );
    expect(redactSecrets(`${run}Authorization: Bearer header-value`)).not.toContain("header-value");
  });

  it.each([
    "ghp_0123456789abcdefghij",
    "github_pat_0123456789abcdefghij",
    "xoxb-0123456789-abc",
    "sk-proj-0123456789",
    "AIza0123456789",
  ])("redacts the access token %s", (token) => {
    expect(redactSecrets(`before (${token}) after`)).toBe("before (<redacted>) after");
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
