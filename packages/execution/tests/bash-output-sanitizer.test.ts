import { describe, expect, it } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Panic } from "better-result";

import {
  BashOutputCleanupError,
  createBashOutputSanitizer,
  getPreOverflowRawByteLimit,
  MAX_PRE_OVERFLOW_RAW_BYTES,
  readSanitizedStreamTextCapped,
  readSanitizedStreamTextCappedResult,
} from "../src/bash-output-sanitizer";
import { redactLiteralSecrets } from "@stanley2058/lilac-tool-results/secret-redaction";

async function sanitizeChunks(
  chunks: readonly string[],
  secrets: readonly string[],
): Promise<string> {
  const sanitizer = createBashOutputSanitizer(secrets);
  return chunks.map((chunk) => sanitizer.write(Buffer.from(chunk))).join("") + sanitizer.end();
}

function chunksOf(text: string, size: number): string[] {
  return Array.from({ length: Math.ceil(text.length / size) }, (_, index) =>
    text.slice(index * size, (index + 1) * size),
  );
}

function chunkPartitions(input: string): string[][] {
  if (input.length === 0) return [[]];

  const partitions: string[][] = [];
  const boundaryCount = input.length - 1;
  for (let mask = 0; mask < 1 << boundaryCount; mask += 1) {
    const chunks: string[] = [];
    let start = 0;
    for (let index = 0; index < boundaryCount; index += 1) {
      if ((mask & (1 << index)) !== 0) {
        chunks.push(input.slice(start, index + 1));
        start = index + 1;
      }
    }
    chunks.push(input.slice(start));
    partitions.push(chunks);
  }
  return partitions;
}

function streamFromStrings(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

function streamFromBytes(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

describe("bash output sanitizer stream", () => {
  it("scales and hard-caps pre-overflow raw retention", () => {
    expect(getPreOverflowRawByteLimit(0)).toBe(4 * 1024 * 1024);
    expect(getPreOverflowRawByteLimit(512 * 1024)).toBe(6 * 1024 * 1024);
    expect(getPreOverflowRawByteLimit(Number.POSITIVE_INFINITY)).toBe(MAX_PRE_OVERFLOW_RAW_BYTES);
    expect(getPreOverflowRawByteLimit(Number.MAX_SAFE_INTEGER)).toBe(MAX_PRE_OVERFLOW_RAW_BYTES);
  });

  it("reports activity for each received output chunk", async () => {
    let activityCount = 0;
    const result = await readSanitizedStreamTextCapped(streamFromStrings(["one", "two"]), 100, {
      onActivity: () => {
        activityCount += 1;
      },
    });

    expect(result.text).toBe("onetwo");
    expect(activityCount).toBe(2);
  });

  it("redacts secrets split across chunks", async () => {
    expect(await sanitizeChunks(["before secret-", "token after"], ["secret-token"])).toBe(
      "before <redacted> after",
    );
  });

  it("releases output at once unless it could be the start of a secret", () => {
    const sanitizer = createBashOutputSanitizer(["a-long-secret-value"]);
    const encode = (text: string) => new TextEncoder().encode(text);
    expect(sanitizer.write(encode("listening on :3000\n"))).toBe("listening on :3000\n");
    expect(sanitizer.write(encode("token a-long-sec"))).toBe("");
    expect(sanitizer.write(encode("ret-value\n"))).toBe("token <redacted>\n");
  });

  it("applies pattern redaction across stream chunks", async () => {
    expect(await sanitizeChunks(["before API_TO", "KEN=secret-value", " after"], [])).toBe(
      "before API_TOKEN=<redacted> after",
    );
  });

  it("keeps assignment redaction state across the pattern buffer boundary", async () => {
    const prefix = "x".repeat(64 * 1024 - 6);
    expect(await sanitizeChunks([`${prefix} API_TO`, "KEN=secret-value", "-continued"], [])).toBe(
      `${prefix} API_TOKEN=<redacted>`,
    );
  });

  it("redacts nested assignments across the pattern buffer boundary", async () => {
    const prefix = "x".repeat(64 * 1024 - 10);
    expect(await sanitizeChunks([`${prefix} FOO=value:API_TO`, "KEN=secret-value"], [])).toBe(
      `${prefix} FOO=value:API_TOKEN=<redacted>`,
    );
  });

  it("retains fixed token prefixes across the pattern buffer boundary", async () => {
    const prefix = "x".repeat(64 * 1024 - 6);
    expect(await sanitizeChunks([`${prefix} githu`, "b_pat_ABCDEFGHIJKLMNOPQRSTUVWXYZ"], [])).toBe(
      `${prefix} <redacted>`,
    );
  });

  it("suppresses long token continuations after a pattern buffer flush", async () => {
    const prefix = `${"x".repeat(64 * 1024 - 301)},`;
    const tokenStart = `github_pat_${"A".repeat(289)}`;
    const tokenEnd = `${"B".repeat(400)} suffix`;
    expect(await sanitizeChunks([`${prefix}${tokenStart}`, tokenEnd], [])).toBe(
      `${prefix}<redacted> suffix`,
    );
  });

  it("retains long URL credentials until their terminator", async () => {
    const prefix = "x".repeat(64 * 1024 - 300);
    const credentialStart = `https://user:${"a".repeat(287)}`;
    expect(
      await sanitizeChunks([`${prefix}${credentialStart}`, "password@example.com/path"], []),
    ).toBe(`${prefix}https://<redacted>:<redacted>@example.com/path`);
  });

  it.each([
    ["https://[dead]:secret@x.test/ end", "https://<redacted>:<redacted>@x.test/ end"],
    ["https://[::1]:80secret@x.test/ end", "https://<redacted>:<redacted>@x.test/ end"],
    ["https://[::1]:80-secret@x.test/ end", "https://<redacted>:<redacted>@x.test/ end"],
    ["https://[::1],secret@x.test/ end", "https://<redacted>:<redacted>@x.test/ end"],
    [`https://user:80"secret@x.test/ end`, "https://<redacted>:<redacted>@x.test/ end"],
    ["http://[2001:db8::1]:8080/a end", "http://[2001:db8::1]:8080/a end"],
    ["http://[::1] end", "http://[::1] end"],
  ])(
    "tells the address from the user name in %j wherever a long line is cut",
    async (url, shown) => {
      const prefix = "word ".repeat(13_200);
      for (let cut = 1; cut < url.length; cut += 1) {
        const chunks = [prefix + url.slice(0, cut), url.slice(cut)];
        expect(await sanitizeChunks(chunks, [])).toBe(prefix + shown);
      }
    },
  );

  it.each([1_100, 60_000, 120_000])(
    "hides a password of %d characters that begins like an address",
    async (length) => {
      const prefix = "word ".repeat(13_200);
      for (const start of [`user:80"`, "user:443,", "[::1],", "[::1]:80;"]) {
        const chunks = [`${prefix}https://${start}${"p".repeat(length)}`, "secret@x.test/ end"];
        expect(await sanitizeChunks(chunks, [])).toBe(
          `${prefix}https://<redacted>:<redacted>@x.test/ end`,
        );
      }
    },
  );

  it("hides a password with a quote in a query value wherever a long line is cut", async () => {
    const prefix = "word ".repeat(13_200);
    const url = `?code=https://user:p"secret@x.test/ end`;
    for (let cut = 1; cut < url.length; cut += 1) {
      const chunks = [prefix + url.slice(0, cut), url.slice(cut)];
      expect(await sanitizeChunks(chunks, [])).not.toMatch(/user|secret/);
    }
  });

  it("hides a password after an address that text without spaces follows", async () => {
    const start = `http://localhost:80,${"a/".repeat(80_000)},`;
    expect(await sanitizeChunks([`${start}https://user:p"`, "secret@x.test/ end"], [])).toBe(
      "http://<redacted>:<redacted>@x.test/ end",
    );
  });

  it("hides a password that begins with a known secret in a long line", async () => {
    const prefix = "word ".repeat(13_200);
    for (const rest of ["", "hidden"]) {
      const chunks = [`${prefix}https://alice:first`, `${rest}@x.test/path end`];
      expect(await sanitizeChunks(chunks, ["alice", "first"])).toBe(
        `${prefix}https://<redacted>:<redacted>@x.test/path end`,
      );
    }
  });

  it.each([64 * 1024, 4 * 1024])(
    "redacts a long line in chunks of %d as it does a complete line",
    async (size) => {
      const long = "a".repeat(135_000);
      for (const line of [
        `https://a&b:${long}@x.test/ end`,
        `https://a"b:${long}@x.test/ end`,
        `http://[fe80::1%25eth0]/${long}`,
        `?code=${"http://localhost:80,".repeat(200_000)}`,
        `"authorization":"Basic hidden=","a":"https://user:hidden@x.test/",`.repeat(20_000),
        `"authorization":"Basic ${"a".repeat(600_000)}","b":"${"b".repeat(600_000)}"`,
      ]) {
        const complete = await sanitizeChunks([`${line}\n`], []);
        expect(`${await sanitizeChunks(chunksOf(line, size), [])}\n`).toBe(complete);
      }
    },
  );

  it.each([
    ["", " nonce=hidden", " <redacted>"],
    ["", "status=visible", "status=visible"],
    ["  ", "  status=visible", "  status=visible"],
    ["  ", "   nonce=hidden", "   <redacted>"],
    ["\t", "\tstatus=visible", "\tstatus=visible"],
    ["12: ", "13:  nonce=hidden", "<redacted>"],
    ["12: ", "13: status=visible", "13: status=visible"],
    ["| ", "|  nonce=hidden", "<redacted>"],
    ["a.log:7:", "a.log:8: nonce=hidden", "<redacted>"],
    ["0:", "66031: nonce=hidden", "<redacted>"],
    ["@@@ -1 -1 +1 @@@\n++", "++ nonce=hidden", "<redacted>"],
    ["12: ", "2000:  status=visible", "2000:  status=visible"],
  ])("compares the line after a long line that starts with %j: %j", async (start, next, shown) => {
    const line = `${start}log${" word".repeat(13_200)} Authorization: `;
    const text = `${line}Digest a=b,\n${next}\nend`;
    for (const chunks of [[text], chunksOf(text, 4 * 1024)]) {
      expect(await sanitizeChunks(chunks, [])).toBe(`${line}<redacted>\n${shown}\nend`);
    }
  });

  it.each([
    [
      "a line end from `cat -A`",
      "  log",
      ` -H "Authorization: Bearer$`,
      `  log hidden"$`,
      `  <redacted>"$`,
    ],
    [
      "a tab from `cat -A`",
      "12:^Ilog",
      " Authorization: Digest a=b,$",
      "13:^Istatus=visible$",
      "13:^Istatus=visible$",
    ],
    [
      "a masked secret before a `grep -b` offset",
      "0:log",
      " password=hidden Authorization: Digest a=b,",
      "66090: nonce=hidden",
      "<redacted>",
    ],
    [
      "a character at the end of the kept start",
      `0:curl ${"a".repeat(1016)}\u{1f600}`,
      ` -H "Authorization: Digest a=b,\\`,
      `67058- nonce=hidden"`,
      `<redacted>"`,
    ],
    [
      "a masked secret at the end of the kept start",
      `0:curl ${"a".repeat(1008)} pass=example`,
      ` -H "Authorization: Digest a=b,\\`,
      `67059- nonce=hidden"`,
      `<redacted>"`,
    ],
    [
      "a tab from `cat -A` before a `grep -b` offset",
      `  0:curl ${"a".repeat(1100)}^I`,
      ` -H "Authorization: Digest a=b,\\$`,
      `  67139- nonce=hidden"$`,
      `  <redacted>"$`,
    ],
  ])("knows %s in a long line", async (_name, start, end, next, shown) => {
    const text = `${start}${" word".repeat(13_200)}${end}\n${next}\nend`;
    for (const chunks of [[text], chunksOf(text, 4 * 1024)]) {
      expect((await sanitizeChunks(chunks, [])).split("\n").slice(1)).toEqual([shown, "end"]);
    }
  });

  it("hides all of a value that is too long to hold", async () => {
    const long = "hidden,".repeat(160_000);
    for (const [text, shown] of [
      [`?code=${long}","next":"visible"`, `?code=<redacted>","next":"visible"`],
      [`https://user:${long}@x.test/ end`, "<redacted>@x.test/ end"],
      [`Authorization: Digest ${long}\nvisible`, "Authorization: <redacted>\nvisible"],
      [
        `Authorization: Bearer\n  ${"hidden".repeat(180_000)}\nvisible`,
        "Authorization: <redacted>\n  <redacted>\nvisible",
      ],
      [
        `Authorization: Digest a=b,\n  hidden ${long}\nvisible`,
        "Authorization: <redacted>\n  <redacted>\nvisible",
      ],
      [
        `0:?code=${long}" -H "Authorization: Digest a=b,\\\n1120040- nonce=hidden"`,
        `0:?code=<redacted>" -H "Authorization: <redacted>\n<redacted>"`,
      ],
    ] as const) {
      expect(await sanitizeChunks(chunksOf(text, 64 * 1024), [])).toBe(shown);
    }
  });

  it("suppresses long authorization values through the line boundary", async () => {
    const value = "a".repeat(64 * 1024 - "Authorization: Bearer ".length);
    expect(
      await sanitizeChunks(
        [`Authorization: Bearer ${value}`, " nonce=VISIBLE-CREDENTIAL\nsafe"],
        [],
      ),
    ).toBe("Authorization: <redacted>\nsafe");
  });

  it.each([
    ["cmd&&PASSWORD=ab#cd run", "cmd&&PASSWORD=<redacted> run"],
    ["cmd &PASSWORD=ab#cd", "cmd &PASSWORD=<redacted>"],
    ["ls a? b&PASSWORD=ab#cd", "ls a? b&PASSWORD=<redacted>"],
    [`'a?b'&PASSWORD=ab#cd`, `'a?b'&PASSWORD=<redacted>`],
    ["PASSWORD=a?b&TOKEN=ab#cd", "PASSWORD=<redacted>&TOKEN=<redacted>"],
    [`?key="a&PASSWORD=ab#cd`, `?key=<redacted>&PASSWORD=<redacted>`],
    ["curl -d 'user=a&password=ab#cd'", "curl -d 'user=a&password=<redacted>'"],
    ["curl -d 'q=why?&password=ab#cd'", "curl -d 'q=why?&password=<redacted>'"],
    ["see://x&password=ab#cd", "see://x&password=<redacted>"],
    ["https://x.test/?a=1&token=ab#frag", "https://x.test/?a=1&token=<redacted>#frag"],
    [
      "https://x.test/?token=ab&key=cd#frag",
      "https://x.test/?token=<redacted>&key=<redacted>#frag",
    ],
    ["https://x.test/#a?token=ab#cd", "https://x.test/#a?token=<redacted>"],
    ["https://x.test/?a=1#b&token=ab#cd", "https://x.test/?a=1#b&token=<redacted>"],
    ["https://x.test/key=a#b&c?token=ab#cd", "https://x.test/key=<redacted>&c?token=<redacted>"],
  ])("ends a value at `#` in %j only inside a URL query", async (input, expected) => {
    for (let cut = 1; cut < input.length; cut += 1) {
      const chunks = [input.slice(0, cut), input.slice(cut)];
      expect(await sanitizeChunks(chunks, [])).toBe(expected);
    }
  });

  it.each([64 * 1024, 4 * 1024])(
    "tells a port from a password in long text without spaces in chunks of %d",
    async (size) => {
      const sanitize = (text: string) => sanitizeChunks(chunksOf(text, size), []);
      const segments = "a/".repeat(80_000);

      for (const url of [
        `https://x.test:8443/${segments}end`,
        `http://localhost:80?${segments}end`,
        `"http://localhost:3000/a","https://x.test:65535#a","http://localhost:80",`.repeat(4_000),
        `http://[2001:db8::1]:8080/${segments}end`,
        `http://[::ffff:10.0.0.1]/${segments}end`,
        `http://[::1]:80,${segments}end`,
        `http://[::1],${segments}end`,
        `http://[::1]${segments}end`,
        `http://[::1]${"a".repeat(70_000)}`,
        `http://localhost:80,${segments}end`,
      ]) {
        expect(await sanitize(url)).toBe(url);
      }
      for (const start of ["", "8443", "123456/", "8443-/"]) {
        expect(await sanitize(`https://user:${start}${"p".repeat(160_000)}@x.test/ end`)).toBe(
          "https://<redacted>:<redacted>@x.test/ end",
        );
      }
    },
  );

  it.each([
    ["authorization header", `"h":"Authorization: Bearer hidden-value",`],
    ["JSON header", `"authorization":"Digest a=\\"b\\",c=\\"hidden\\"",`],
    ["query parameter", `"u":"https://x.test/?code=hidden-value&a=1",`],
    ["assignment", `"c":"API_KEY=hidden-value",`],
    ["access token", `"t":"ghp_${"hidden".repeat(6)}",`],
    ["URL password", `"r":"https://user:hidden-value@x.test/a",`],
    ["port number", `"p":"http://localhost:3000/a",`],
  ])("keeps the text after a long line's %s", async (_name, credential) => {
    const filler = `"abcdefg",`;
    const tail = `${filler.repeat(7_000)}end`;
    for (let shift = 0; shift < credential.length; shift += 3) {
      const head = filler.repeat(6_550) + ",".repeat(shift);
      const output = await sanitizeChunks([`${head}${credential}${tail}`], []);

      expect(output.startsWith(head)).toBeTrue();
      expect(output.endsWith(tail)).toBeTrue();
      expect(output).not.toContain("hidden");
    }
  });

  it("shows the text after a value that began before a long line was cut", async () => {
    const start = "x".repeat(64 * 1024 - 40);
    const cut = "a".repeat(100);
    for (const [secret, end] of [
      ["?code=", "&state="],
      ["authorization: Bearer ", '"'],
      ["https://user:", "@x.test/"],
    ] as const) {
      const output = await sanitizeChunks([`${start} ${secret}${cut}`, `hidden${end}visible"`], []);

      expect(output).not.toContain("hidden");
      expect(output.startsWith(`${start} `)).toBeTrue();
    }
    expect(
      await sanitizeChunks([`${start} ?code=${cut}`, 'hidden","next":"visible"'], []),
    ).toEndWith(' ?code=<redacted>","next":"visible"');
  });

  it("redacts a header that continues after a line that was cut", async () => {
    const start = "x".repeat(64 * 1024 - 40);
    const part = "a".repeat(64 * 1024);

    expect(
      await sanitizeChunks(
        [
          `${start} Authorization: Digest a=${part}`,
          `${part},\n  hidden=${part}`,
          `${part}hidden\n  hidden\nvisible`,
        ],
        [],
      ),
    ).toBe(`${start} Authorization: <redacted>\n  <redacted>\n  <redacted>\nvisible`);
  });

  it("redacts a boundary-spanning secret after an earlier complete occurrence", async () => {
    expect(await sanitizeChunks(["token xx to", "ken"], ["token"])).toBe(
      "<redacted> xx <redacted>",
    );
  });

  it("preserves canonical behavior for self-overlapping secrets", async () => {
    expect(await sanitizeChunks(["aaaa"], ["aaa"])).toBe("<redacted>a");
  });

  it("rechecks earlier overlaps after moving the streaming boundary", async () => {
    expect(await sanitizeChunks(["xyababa"], ["aba"])).toBe("xy<redacted>ba");
  });

  it("matches batch redaction for every chunk partition", async () => {
    const cases = [
      { input: "xyababa", secrets: ["aba"] },
      { input: "aaaaaa", secrets: ["aaa"] },
      { input: "abababa", secrets: ["aba", "bab"] },
      { input: "tokenxxtoken", secrets: ["token", "tokenxx"] },
    ];

    for (const { input, secrets } of cases) {
      const expected = redactLiteralSecrets(input, secrets);
      for (const chunks of chunkPartitions(input)) {
        expect(await sanitizeChunks(chunks, secrets)).toBe(expected);
      }
    }
  });

  it("keeps repetitive self-overlapping output bounded", async () => {
    const input = "a".repeat(100_000);
    const result = await readSanitizedStreamTextCapped(streamFromStrings([input]), 1024, {
      literalSecrets: ["aaa"],
    });

    expect(result.capped).toBeTrue();
    expect(result.text.length).toBe(1024);
    expect(result.totalChars).toBeGreaterThan(100_000);
  });

  it("does not split Unicode surrogate pairs at the carry boundary", async () => {
    expect(await sanitizeChunks(["😀A"], ["abc"])).toBe("😀A");
  });

  it("does not split Unicode surrogate pairs in a long line without spaces", () => {
    const text = `a${"😀".repeat(600_000)}`;
    const sanitizer = createBashOutputSanitizer([]);
    const parts = [sanitizer.write(Buffer.from(text)), sanitizer.end()];
    expect(parts.every((part) => part !== "" && part.isWellFormed())).toBeTrue();
    expect(parts.join("")).toBe(text);
  });

  it("normalizes malformed UTF-16 literals consistently", async () => {
    const input = "😀A";
    const secret = "\uDE00A";
    expect(await sanitizeChunks([input], [secret])).toBe(redactLiteralSecrets(input, [secret]));

    const malformed = "\uD800x";
    expect(await sanitizeChunks([malformed], [malformed])).toBe("<redacted>");
  });

  it("preserves UTF-8 characters split across byte chunks and cap boundaries", async () => {
    const bytes = new TextEncoder().encode("😀x");
    const result = await readSanitizedStreamTextCapped(
      streamFromBytes([bytes.slice(0, 2), bytes.slice(2)]),
      1,
    );

    expect(result.capped).toBeTrue();
    expect(result.text).toBe("");
    expect(result.totalChars).toBe(3);
  });

  it("strips split ANSI sequences before redacting", async () => {
    expect(
      await sanitizeChunks(
        ["before secret-\u001b[", "31mto", "ken\u001b[0m after"],
        ["secret-token"],
      ),
    ).toBe("before <redacted> after");
  });

  it("strips OSC sequences split across chunks", async () => {
    expect(
      await sanitizeChunks(["secret-\u001b]0;title", "\u001b", "\\token"], ["secret-token"]),
    ).toBe("<redacted>");
  });

  it("ends an OSC sequence that is still open at a line break", async () => {
    expect(await sanitizeChunks(["one\u001b]0;title\ntwo", "\u009dtitle", "\nthree"], [])).toBe(
      "one\ntwo\nthree",
    );
  });

  it("handles BEL after ESC inside an OSC sequence", async () => {
    expect(await sanitizeChunks(["\u001b]0;title\u001b", "\u0007SAFE"], ["secret"])).toBe("SAFE");
  });

  it("handles C1 ST and strips control characters before redaction", async () => {
    expect(await sanitizeChunks(["\u009dtitle\u009csec\rret\u0008-token"], ["secret-token"])).toBe(
      "<redacted>",
    );
  });

  it("preserves large output after the normal display cap", async () => {
    const prefix = "x".repeat(60 * 1024);
    const result = await sanitizeChunks([prefix, " secret-token suffix"], ["secret-token"]);
    expect(result.length).toBeGreaterThan(50 * 1024);
    expect(result.endsWith(" <redacted> suffix")).toBeTrue();
  });

  it("keeps only raw executor output in the temporary overflow spill", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "lilac-output-sanitizer-"));
    const overflowFilePath = path.join(tempDir, "overflow.log");

    try {
      const result = await readSanitizedStreamTextCapped(
        streamFromStrings(["prefix xyab", "aba suffix"]),
        8,
        { overflowFilePath, literalSecrets: ["aba"] },
      );

      expect(result.capped).toBeTrue();
      expect(result.text).toBe("prefix x");
      expect(result.overflowFilePath).toBe(overflowFilePath);
      expect(await fs.readFile(overflowFilePath, "utf8")).toBe("prefix xyababa suffix");
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("spills a byte order mark and malformed UTF-8 unchanged into a private file", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "lilac-output-sanitizer-"));
    const overflowFilePath = path.join(tempDir, "overflow.log");
    const bytes = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("é"),
      Buffer.from([0xff, 0xfe]),
      Buffer.from("tail"),
    ]);

    try {
      const result = await readSanitizedStreamTextCapped(
        streamFromBytes([bytes.subarray(0, 4), bytes.subarray(4, 7), bytes.subarray(7)]),
        2,
        { overflowFilePath },
      );

      expect(result.capped).toBeTrue();
      expect(await fs.readFile(overflowFilePath)).toEqual(bytes);
      expect((await fs.stat(overflowFilePath)).mode & 0o777).toBe(0o600);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("does not create an overflow file below the sanitized cap", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "lilac-output-sanitizer-"));
    const overflowFilePath = path.join(tempDir, "overflow.log");

    try {
      const result = await readSanitizedStreamTextCapped(streamFromStrings(["small output"]), 100, {
        overflowFilePath,
      });

      expect(result).toEqual({
        text: "small output",
        totalChars: 12,
        totalBytes: 12,
        capped: false,
      });
      await expect(fs.stat(overflowFilePath)).rejects.toThrow();
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("abandons overflow retention when pre-cap raw output exceeds its memory bound", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "lilac-output-sanitizer-"));
    const overflowFilePath = path.join(tempDir, "overflow.log");
    const hiddenPayload = `API_TOKEN=secret-token${"x".repeat(getPreOverflowRawByteLimit(4))}`;

    try {
      const result = await readSanitizedStreamTextCapped(
        streamFromStrings([`\u001b]0;${hiddenPayload}`, "\u0007API_TOKEN=visible-secret done"]),
        4,
        { overflowFilePath, literalSecrets: ["secret-token", "visible-secret"] },
      );

      expect(result.capped).toBeTrue();
      expect(result.text).toBe("API_");
      expect(result.overflowFilePath).toBeUndefined();
      await expect(fs.stat(overflowFilePath)).rejects.toThrow();
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("does not clobber or remove a pre-existing overflow target", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "lilac-output-sanitizer-"));
    const overflowFilePath = path.join(tempDir, "overflow.log");

    try {
      await fs.writeFile(overflowFilePath, "existing", { mode: 0o640 });
      const result = await readSanitizedStreamTextCapped(
        streamFromStrings(["output beyond cap"]),
        4,
        { overflowFilePath },
      );

      expect(result.capped).toBeTrue();
      expect(result.overflowFilePath).toBeUndefined();
      expect(await fs.readFile(overflowFilePath, "utf8")).toBe("existing");
      expect((await fs.stat(overflowFilePath)).mode & 0o777).toBe(0o640);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("removes a partial overflow file when its buffered sink cannot finish", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "lilac-output-sanitizer-"));
    const overflowFilePath = path.join(tempDir, "missing", "overflow.log");

    try {
      const result = await readSanitizedStreamTextCapped(
        streamFromStrings(["output beyond cap"]),
        4,
        { overflowFilePath },
      );

      expect(result.capped).toBeTrue();
      expect(result.overflowFilePath).toBeUndefined();
      await expect(fs.stat(overflowFilePath)).rejects.toThrow();
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("defers pattern redaction of overflow until artifact persistence", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "lilac-output-sanitizer-"));
    const overflowFilePath = path.join(tempDir, "overflow.log");

    try {
      const result = await readSanitizedStreamTextCapped(
        streamFromStrings(["prefix API_TO", "KEN=secret-value suffix"]),
        8,
        { overflowFilePath },
      );

      expect(result.capped).toBeTrue();
      expect(await fs.readFile(overflowFilePath, "utf8")).toBe(
        "prefix API_TOKEN=secret-value suffix",
      );
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("returns cleanup-only failure after successful stream processing", async () => {
    const calls: string[] = [];
    const rawSecret = "RAW_TOKEN=cleanup-secret /private/raw-spill";
    const result = await readSanitizedStreamTextCappedResult(
      streamFromStrings(["output beyond cap"]),
      4,
      {
        overflowFilePath: "/private/raw-spill",
        overflowOperations: {
          async open() {
            calls.push("open");
            return {
              async write() {
                calls.push("write");
              },
              async close() {
                calls.push("close");
                throw new Error(rawSecret);
              },
              async abort() {
                calls.push("abort");
              },
            };
          },
          async remove() {
            calls.push("remove");
          },
        },
      },
    );

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(BashOutputCleanupError.is(result.error)).toBe(true);
      expect(result.error.message).not.toContain("cleanup-secret");
      expect(result.error.message).not.toContain("/private/raw-spill");
    }
    expect(calls).toEqual(["open", "write", "close", "abort", "remove"]);
  });

  it("keeps the captured text and reports the failure when the caller accepts a lost spill", async () => {
    const failures: string[] = [];
    const result = await readSanitizedStreamTextCappedResult(
      streamFromStrings(["output beyond cap"]),
      4,
      {
        overflowFilePath: "/private/raw-spill",
        overflowOperations: {
          open: async () => ({
            write: async () => {
              throw new Error("write failed");
            },
            close: async () => undefined,
            abort: async () => {
              throw new Error("abort failed");
            },
          }),
          remove: async () => undefined,
        },
        onSpillFailure: (error) => failures.push(error.message),
      },
    );

    expect(result.status).toBe("ok");
    if (result.status === "error") throw new Error(result.error.message);
    expect(result.value.text).toBe("outp");
    expect(result.value.capped).toBe(true);
    expect(result.value.overflowFilePath).toBeUndefined();
    expect(failures).toEqual([
      "Bash output failed while writing overflow output; cleanup also failed: Bash output temporary spill cleanup failed",
    ]);
  });

  it("reports a failed spill and its failed cleanup without their raw text", async () => {
    const calls: string[] = [];
    const result = await readSanitizedStreamTextCappedResult(
      streamFromStrings(["output beyond cap"]),
      4,
      {
        overflowFilePath: "/private/raw-spill",
        overflowOperations: {
          async open() {
            calls.push("open");
            return {
              async write() {
                calls.push("write");
                throw new Error("RAW_TOKEN=write-secret /private/raw-spill");
              },
              async close() {
                calls.push("close");
              },
              async abort() {
                calls.push("abort");
                throw new Error("RAW_TOKEN=abort-secret /private/raw-spill");
              },
            };
          },
          async remove() {
            calls.push("remove");
            throw new Error("RAW_TOKEN=remove-secret /private/raw-spill");
          },
        },
      },
    );

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.message).toBe(
        "Bash output failed while writing overflow output; cleanup also failed: Bash output temporary spill cleanup failed",
      );
    }
    expect(calls).toEqual(["open", "write", "abort", "remove"]);
  });

  it("runs every cleanup attempt before propagating the exact Panic", async () => {
    const panic = new Panic({ message: "spill cleanup invariant" });
    const calls: string[] = [];
    let caught: unknown;
    try {
      await readSanitizedStreamTextCappedResult(streamFromStrings(["output beyond cap"]), 4, {
        overflowFilePath: "/private/raw-spill",
        overflowOperations: {
          async open() {
            calls.push("open");
            return {
              async write() {
                calls.push("write");
                throw new Error("start cleanup");
              },
              async close() {
                calls.push("close");
              },
              async abort() {
                calls.push("abort");
                throw panic;
              },
            };
          },
          async remove() {
            calls.push("remove");
          },
        },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe(panic);
    expect(calls).toEqual(["open", "write", "abort", "remove"]);
  });

  it("cleans the raw spill before propagating an exact operation Panic", async () => {
    const panic = new Panic({ message: "spill write invariant" });
    const calls: string[] = [];
    const stream = streamFromStrings(["output beyond cap"]);
    let caught: unknown;
    try {
      await readSanitizedStreamTextCappedResult(stream, 4, {
        overflowFilePath: "/private/raw-spill",
        overflowOperations: {
          async open() {
            calls.push("open");
            return {
              async write() {
                calls.push("write");
                throw panic;
              },
              async close() {
                calls.push("close");
              },
              async abort() {
                calls.push("abort");
              },
            };
          },
          async remove() {
            calls.push("remove");
          },
        },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe(panic);
    expect(stream.locked).toBeFalse();
    expect(calls).toEqual(["open", "write", "abort", "remove"]);
  });
});

describe("handoff of a running stream", () => {
  function openStream() {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start: (created) => {
        controller = created;
      },
    });
    return {
      stream,
      write: (text: string) => controller.enqueue(Buffer.from(text)),
      close: () => controller.close(),
    };
  }

  it("redacts a secret that is split by the handoff", async () => {
    const source = openStream();
    const handoff = new AbortController();
    const firstText = Promise.withResolvers<void>();
    const shared: string[] = [];
    const read = readSanitizedStreamTextCapped(source.stream, 1_000, {
      literalSecrets: ["first-half-second-half"],
      handoff: {
        signal: handoff.signal,
        onText: async (text) => {
          shared.push(text);
          firstText.resolve();
        },
      },
    });
    source.write("ready\nfirst-half-");
    await firstText.promise;
    expect(shared.join("")).toBe("ready\n");

    handoff.abort();
    source.write("second-half\n");
    source.close();
    expect((await read).text).toBe("ready\n");
    expect(shared.join("")).toBe("ready\n<redacted>\n");
  });

  it("keeps back the start of a secret when the read is stopped", async () => {
    const source = openStream();
    const handoff = new AbortController();
    const stop = new AbortController();
    const firstText = Promise.withResolvers<void>();
    const shared: string[] = [];
    const read = readSanitizedStreamTextCapped(source.stream, 1_000, {
      literalSecrets: ["first-half-second-half"],
      stopSignal: stop.signal,
      handoff: {
        signal: handoff.signal,
        onText: async (text) => {
          shared.push(text);
          firstText.resolve();
        },
      },
    });
    source.write("ready\nfirst-half-");
    await firstText.promise;
    handoff.abort();
    stop.abort();
    expect((await read).wasStopped).toBe(true);
    expect(shared.join("")).toBe("ready\n");
  });

  it("drops the spilled output of a quiet stream", async () => {
    const source = openStream();
    const handoff = new AbortController();
    const spilled = Promise.withResolvers<void>();
    const removed = Promise.withResolvers<string>();
    const read = readSanitizedStreamTextCapped(source.stream, 4, {
      overflowFilePath: "/unused/spill",
      overflowOperations: {
        open: async () => ({
          write: async () => spilled.resolve(),
          close: async () => {},
          abort: async () => {},
        }),
        remove: async (target) => removed.resolve(target),
      },
      handoff: { signal: handoff.signal, onText: async () => {} },
    });
    source.write("a long line\n");
    await spilled.promise;
    handoff.abort();
    expect(await removed.promise).toBe("/unused/spill");
    source.close();
    expect((await read).overflowFilePath).toBeUndefined();
  });

  it("shares text before it waits for the spill", async () => {
    const source = openStream();
    const spill = Promise.withResolvers<void>();
    const secondText = Promise.withResolvers<void>();
    const read = readSanitizedStreamTextCapped(source.stream, 4, {
      overflowFilePath: "/unused/spill",
      overflowOperations: {
        open: async () => ({
          write: () => spill.promise,
          close: async () => {},
          abort: async () => {},
        }),
        remove: async () => {},
      },
      handoff: {
        signal: new AbortController().signal,
        onText: async (text) => {
          if (text.includes("first")) secondText.resolve();
        },
      },
    });
    source.write("the first line\n");
    await secondText.promise;
    spill.resolve();
    source.close();
    await read;
  });
});
