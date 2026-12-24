import { describe, expect, it } from "bun:test";

import {
  createBashOutputSanitizer,
  sanitizeBashOutputText,
} from "../../src/tools/bash-output-sanitizer";
import { createRandom, pick } from "./seeded-random";

const EVERYDAY_OUTPUTS = 1000;
const LONG_LINE_OUTPUTS = 24;

const LETTERS = "abcdefghijklmnopqrstuvwxyz";
const DIGITS = "0123456789";
const ALPHANUMERIC = LETTERS + LETTERS.toUpperCase() + DIGITS;

type Secret = { readonly value: string; readonly format: string; readonly isCommon: boolean };
type Output = { readonly text: string; readonly secrets: Secret[]; readonly words: string[] };

/** Builds outputs in which each secret and each ordinary word is unique, so that both can be found again. */
class OutputBuilder {
  private secrets: Secret[] = [];
  private words: string[] = [];

  constructor(private readonly random: () => number) {}

  everyday(): Output {
    const lines = Array.from({ length: 4 }, () => [
      ...this.filler(),
      ...(this.below(25) === 0 ? this.rare() : this.common()),
    ]).flat();
    return this.finish([...lines, ...this.filler()]);
  }

  withLongLine(): Output {
    return this.finish([...this.filler(), ...this.longLine(), ...this.filler()]);
  }

  private finish(lines: readonly string[]): Output {
    const text = `${this.printedByTool(lines).join("\n")}\n`;
    const secrets = this.secrets.filter(({ value }) => isShown(text, value));
    const words = this.words.filter((word) => text.includes(word));
    this.secrets = [];
    this.words = [];
    return { text, secrets, words };
  }

  private below(limit: number): number {
    return Math.floor(this.random() * limit);
  }

  /** The weights follow how often each kind of output occurs. */
  private pickWeighted<T>(entries: readonly (readonly [number, () => T])[]): T {
    const kinds = entries.flatMap(([weight, build]) => Array.from({ length: weight }, () => build));
    return pick(this.random, kinds)();
  }

  private characters(length: number, set = ALPHANUMERIC): string {
    return Array.from({ length }, () => set.charAt(this.below(set.length))).join("");
  }

  private word(): string {
    const word = `v${this.characters(9, LETTERS + DIGITS)}q`;
    this.words.push(word);
    return word;
  }

  private secret(format: string, isCommon = true, value = this.opaque()): string {
    this.secrets.push({ value, format, isCommon });
    return value;
  }

  private opaque(): string {
    return this.characters(24 + this.below(40));
  }

  private password(): string {
    return this.characters(10 + this.below(40), `${ALPHANUMERIC}!$^*_-+.`);
  }

  private jwt(): string {
    return `eyJ${this.characters(20)}.eyJ${this.characters(60 + this.below(300))}.${this.characters(43)}`;
  }

  private knownToken(): string {
    const token = pick(this.random, [
      { prefix: "ghp_", length: 36 },
      { prefix: "sk-proj-", length: 48 },
      { prefix: "xoxb-", length: 36 },
      { prefix: "AIza", length: 35 },
    ]);
    return token.prefix + this.characters(token.length);
  }

  private credential(format: string, isCommon = true): string {
    const scheme = pick(this.random, ["Bearer", "Bearer", "token", "Basic"]);
    const value =
      scheme === "Basic" ? `${this.opaque()}==` : pick(this.random, [this.jwt(), this.opaque()]);
    return `${scheme} ${this.secret(format, isCommon, value)}`;
  }

  private time(): string {
    return `2026-12-24T0${this.below(10)}:${10 + this.below(50)}:${10 + this.below(50)}.${100 + this.below(900)}Z`;
  }

  private filler(): string[] {
    return pick(this.random, [
      () => [`${this.time()} INFO worker ${this.word()} finished in ${this.below(900)} ms`],
      () => [`    at run (/app/src/${this.word()}.ts:${this.below(900)}:${this.below(80)})`],
      () => ["", `## ${this.word()}`, "", `See "docs/${this.word()}.md".`],
      () => [`  const ${this.word()} = await load("${this.word()}", { retries: 3 });`],
      () => [`name: ${this.word()}`, "on: [push]", `  steps: ${this.word()}`],
      () => [`http://localhost:${3000 + this.below(5000)}/${this.word()} -> 200`],
      () => [`-rw-r--r-- 1 user user ${this.below(99_999)} Dec 24 11:42 ${this.word()}.ts`],
      () => [`(pass) handles ${this.word()} [${this.below(90)}.04ms]`],
      () => [`warning: ${this.word()} is deprecated`, `  = note: see ${this.word()}`],
      () => [`{"level":"info","ts":"${this.time()}","msg":"${this.word()}"}`],
    ])();
  }

  private common(): string[] {
    return this.pickWeighted([
      [
        10,
        () => [
          `> Host: ${this.word()}`,
          `> Authorization: ${this.credential("curl -v")}`,
          `> accept: ${this.word()}`,
        ],
      ],
      [
        18,
        () => [
          `curl https://x.test/${this.word()} \\`,
          `  -H '${pick(this.random, ["Authorization", "proxy-authorization"])}: ${this.credential("curl")}' \\`,
          `  -d '{"a":"${this.word()}"}'`,
        ],
      ],
      [
        10,
        () => [
          `  "headers": {`,
          `    "Authorization": "${this.credential("JSON")}",`,
          `    "X-Request-Id": "${this.word()}"`,
          "  },",
        ],
      ],
      [
        10,
        () => [
          `{"headers":{"authorization":"${this.credential("JSON log")}"},"msg":"${this.word()}"}`,
        ],
      ],
      [
        3,
        () => [
          `{"body":"{\\"Authorization\\":\\"${this.credential("JSON in a string")}\\"}","msg":"${this.word()}"}`,
        ],
      ],
      [
        5,
        () => [
          "headers:",
          `  Authorization: ${this.credential("YAML")}`,
          `  X-Env: ${this.word()}`,
        ],
      ],
      [
        3,
        () => [
          "headers:",
          `  Authorization: "${this.credential("YAML")}"`,
          `  X-Env: ${this.word()}`,
        ],
      ],
      [
        8,
        () => [
          `${this.time()} DEBUG Authorization: ${this.credential("log line")}`,
          `${this.time()} INFO response ${this.word()}`,
        ],
      ],
      [
        4,
        () => [`{'Authorization': '${this.credential("Python dict")}', 'Agent': '${this.word()}'}`],
      ],
      [
        4,
        () => [`headers=map[Accept:[${this.word()}] Authorization:[${this.credential("Go map")}]]`],
      ],
      [
        14,
        () => [
          `NODE_ENV=${this.word()}`,
          `${pick(this.random, ["API_TOKEN", "OPENAI_API_KEY", "DB_PASSWORD"])}=${this.secret("environment", true, this.password())}`,
          `export STRIPE_SECRET_KEY="${this.secret("environment")}"`,
          `HOME=/home/${this.word()}`,
        ],
      ],
      [
        8,
        () => [
          `origin\thttps://alice:${this.secret("URL password", true, this.password())}@x.test/${this.word()}.git`,
        ],
      ],
      [
        3,
        () => [
          `fatal: unable to access 'https://user:${this.secret("URL password")}@x.test/${this.word()}.git/'`,
        ],
      ],
      [
        9,
        () => [
          `Location: https://x.test/callback?code=${this.secret("URL query")}&token=${this.secret("URL query")}&next=${this.word()}`,
        ],
      ],
      [
        5,
        () => [
          `Created token ${this.secret("known token", true, this.knownToken())} for ${this.word()}`,
        ],
      ],
    ]);
  }

  private rare(): string[] {
    return this.pickWeighted([
      [
        3,
        () => [
          `Authorization: Digest username="u", nonce="${this.characters(20)}", response="${this.secret("Digest", false)}"`,
          `X: ${this.word()}`,
        ],
      ],
      [
        3,
        () => [
          "  Authorization: >-",
          `    Bearer ${this.secret("YAML folded", false)}`,
          `  Other: ${this.word()}`,
        ],
      ],
      [
        6,
        () => [
          "Authorization: Bearer",
          `  ${this.secret("wrapped header", false, this.jwt())}`,
          `X-Next: ${this.word()}`,
        ],
      ],
      [
        2,
        () => [
          '"Authorization": [',
          `  "${this.credential("JSON array", false)}"`,
          "],",
          `"x": "${this.word()}"`,
        ],
      ],
    ]);
  }

  private longText(length: number): string {
    const parts: string[] = [];
    for (let size = 0; size < length; size += 1000) {
      const part = pick(this.random, [
        () => `{"id":${this.below(99_999)},"at":"${this.time()}"},`,
        () => `${this.characters(7, LETTERS)} `,
        () => this.characters(50, `${ALPHANUMERIC}+/`),
      ])();
      parts.push(`"${this.word()}",`, part.repeat(Math.ceil(1000 / part.length)));
    }
    return parts.join("");
  }

  private longLine(): string[] {
    const before = () => this.longText(66_000 + this.below(70_000));
    const after = () => this.longText(5000 + this.below(70_000));
    return this.pickWeighted([
      [
        8,
        () => [
          Array.from(
            { length: 12 },
            () =>
              `{"authorization":"${this.credential("long JSON")}","host":"${this.word()}","body":"${this.characters(7000)}"},`,
          ).join(""),
        ],
      ],
      [10, () => [`+ curl -H 'Authorization: ${this.credential("long curl")}' -d '${before()}'`]],
      [5, () => [`ERROR body=${before()} Authorization: ${this.credential("long log line")}`]],
      [
        4,
        () => [
          `${before()}"https://user:${this.secret("long URL password", true, this.password())}@x.test",${after()}`,
        ],
      ],
      [
        4,
        () => [
          `${before()}"https://x.test/a?access_token=${this.secret("long URL query")}",${after()}`,
        ],
      ],
      [
        4,
        () => [
          `${before()}"API_TOKEN=${this.secret("long assignment")}","${this.secret("long known token", true, this.knownToken())}",${after()}`,
        ],
      ],
    ]);
  }

  private printedByTool(lines: readonly string[]): readonly string[] {
    return this.pickWeighted([
      [30, () => lines],
      [8, () => lines.map((line, index) => `${`${index + 1}`.padStart(6)}\t${line}`)],
      [32, () => lines.map((line, index) => `a.log:${index + 1}:${line}`)],
      [10, () => lines.map((line) => `\u001b[36mapi-1  | \u001b[0m${line}`)],
      [4, () => lines.map((line) => `${this.time()} ${line}`)],
      [11, () => this.diff(lines)],
    ]);
  }

  /** Like Git, leaves out lines and then repeats the last line that starts with a letter, cut at 80 bytes. */
  private diff(lines: readonly string[]): string[] {
    let heading = "";
    let isAfterGap = true;
    return lines.flatMap((line, index) => {
      const hunk = `@@ -${index + 1},3 +${index + 1},3 @@ ${heading}`.trimEnd();
      if (/^[a-z_$]/i.test(line)) heading = line.slice(0, 80);
      const startsHunk = isAfterGap;
      isAfterGap = this.below(8) === 0;
      if (isAfterGap) return [];
      const printed = pick(this.random, [" ", " ", "+"]) + line;
      return startsHunk ? [hunk, printed] : [printed];
    });
  }
}

function sanitizeInChunks(text: string, chunkBytes: number): string {
  const sanitizer = createBashOutputSanitizer([]);
  const bytes = Buffer.from(text);
  let output = "";
  for (let at = 0; at < bytes.length; at += chunkBytes) {
    output += sanitizer.write(bytes.subarray(at, at + chunkBytes));
  }
  return output + sanitizer.end();
}

/** Eight characters of a secret in a row show it. */
function isShown(text: string, secret: string): boolean {
  for (let at = 0; at + 8 <= secret.length; at += 1) {
    if (text.includes(secret.slice(at, at + 8))) return true;
  }
  return false;
}

function measure(params: {
  readonly seed: number;
  readonly count: number;
  readonly build: (builder: OutputBuilder) => Output;
}) {
  const random = createRandom(params.seed);
  const builder = new OutputBuilder(random);
  const leaks: Secret[] = [];
  let secretCount = 0;
  let wordCount = 0;
  let hiddenWordCount = 0;
  for (let index = 0; index < params.count; index += 1) {
    const { text, secrets, words } = params.build(builder);
    const output = sanitizeInChunks(text, pick(random, [1000, 4096, 65_536]));
    secretCount += secrets.length;
    wordCount += words.length;
    leaks.push(...secrets.filter(({ value }) => isShown(output, value)));
    hiddenWordCount += words.filter((word) => !output.includes(word)).length;
  }
  return { leaks, secretCount, hiddenWords: hiddenWordCount / wordCount };
}

describe("bash output redaction limits", () => {
  it("shows no common secret, under 0.1% of all secrets, and hides under 1% of the other words", () => {
    const everyday = measure({
      seed: 1,
      count: EVERYDAY_OUTPUTS,
      build: (builder) => builder.everyday(),
    });
    const longLines = measure({
      // Draws each long-line format. Other seeds can miss one.
      seed: 3,
      count: LONG_LINE_OUTPUTS,
      build: (builder) => builder.withLongLine(),
    });

    const leaks = [...everyday.leaks, ...longLines.leaks];
    const secretCount = everyday.secretCount + longLines.secretCount;
    // Fewer secrets cannot support a claim of 0.1%.
    expect(secretCount).toBeGreaterThan(3000);
    expect(leaks.filter(({ isCommon }) => isCommon)).toEqual([]);
    expect(leaks.length / secretCount).toBeLessThan(0.001);
    expect(everyday.hiddenWords).toBeLessThan(0.01);
    expect(longLines.hiddenWords).toBeLessThan(0.01);
  });

  it("keeps ordinary output unchanged", () => {
    const output = [
      "apps/web/src/a.tsx:49:  <Row key={item.id} itemKey={(row) => row.id}>",
      "        onKeyDown={(event) => event.stopPropagation()}",
      "      aria-keyshortcuts={",
      "          <Boundary resetKey={text} fallback={fallback}>",
      "        <Login publishableKey={auth.publishableKey} onSignedIn={start} />",
      "  password: string;",
      "  token: z.string().optional(),",
      "  const key = keys.find((item) => item.key === key);",
      "  if (token === undefined) return null;",
      '  "keywords": ["token", "secret"],',
      '  "homepage": "https://github.test/org/repo#readme",',
      "@@ -1,2 +1,2 @@ const url = `http://localhost:${port}`;",
      "Listening on http://localhost:3000",
      "git@github.test:org/repo.git",
      "commit 59e36fb52f0c1d7a9b3e4f5061728394a5b6c7d8",
      "-rw-r--r-- 1 user user 1204 Dec 24 11:42 secret-store.ts",
      "(pass) redacts the access token [0.42ms]",
      "tokens: 1204 in, 88 out",
      "PATH=/usr/local/bin:/usr/bin",
    ].join("\n");

    expect(sanitizeBashOutputText(output)).toBe(output);
  });
});
