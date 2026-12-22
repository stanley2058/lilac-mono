import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ModelPacing } from "../e2e/harness";
import { Lane, verdicts, type Finding, type StressCase } from "./harness/audit";
import { KNOWN } from "./harness/known";
import { ladder } from "./harness/ladder";
import { payload, type Shape } from "./harness/payload";

const KIB = 1024;
const MIB = 1024 * KIB;
const FULL = process.env.LILAC_STRESS_TIER === "full";
const FAST: ModelPacing = { delta: 24 };

let lane: Lane;
beforeAll(async () => {
  lane = await Lane.open("reply");
}, 90_000);

function check(id: string, findings: readonly Finding[]): void {
  expect({ id, verdicts: verdicts(findings) }).toEqual({ id, verdicts: [...(KNOWN[id] ?? [])] });
}

function reply(id: string, shape: Shape, bytes: number, pace: ModelPacing = FAST): StressCase {
  const expected = payload(shape, bytes);
  return { id, expected, modelCalls: 1, script: () => ({ text: expected.text, pace }) };
}

for (const shape of ["lines", "paragraphs", "cjk", "emoji", "markup", "fences"] as const)
  test(`control: ${shape}`, async () => {
    const id = `small-${shape}`;
    check(id, (await lane.run(reply(id, shape, 4 * KIB))).findings);
  });

test("a reply of ordinary length with many paragraphs", async () => {
  const id = "paragraphs-64k";
  check(id, (await lane.run(reply(id, "paragraphs", 64 * KIB))).findings);
});

async function checkRun(id: string, whitespace: string): Promise<void> {
  const before = payload("paragraphs", 1 * KIB, 2);
  const first = `${before.text}${whitespace}word`;
  const { findings } = await lane.run({
    id,
    expected: { text: `${first}after`, records: before.records },
    modelCalls: 2,
    budgetMs: 180_000,
    script: (_request, model) =>
      model.step === 0
        ? {
            text: first,
            pace: FAST,
            toolCalls: [{ name: "bash", args: { command: "echo done" } }],
          }
        : { text: "after", pace: FAST },
  });
  check(id, findings);
}

test("a run of lines that hold one space, then a new text part", () =>
  checkRun("space-line-run", "\n ".repeat(2_200)));

test.skipIf(!FULL)("a run of empty lines, then a new text part", () =>
  checkRun("empty-line-run", "\n".repeat(4_000)),
);

test("a long reply without a blank line", async () => {
  const id = "no-blank-line";
  check(id, (await lane.run(reply(id, "lines", FULL ? 1 * MIB : 768 * KIB))).findings);
});

test("long reasoning", async () => {
  const id = "long-reasoning";
  const expected = payload("paragraphs", 1 * KIB);
  const reasoning = payload("lines", FULL ? 64 * KIB : 24 * KIB).text;
  check(
    id,
    (
      await lane.run({
        id,
        expected,
        payloadBytes: Buffer.byteLength(reasoning) + Buffer.byteLength(expected.text),
        modelCalls: 1,
        budgetMs: 120_000,
        script: () => ({
          text: expected.text,
          reasoning,
          pace: { delta: 8, durationMs: FULL ? 60_000 : 10_000 },
        }),
      })
    ).findings,
  );
});

test("replies with paragraphs at doubling sizes", async () => {
  const id = "paragraphs-growth";
  const sizes = FULL ? [2 * MIB, 4 * MIB, 8 * MIB] : [512 * KIB, 1 * MIB, 2 * MIB];
  const findings = await ladder(
    lane,
    sizes,
    (bytes) => ({
      ...reply(`${id}-${bytes / KIB}k`, "long-paragraphs", bytes, { delta: 4 * KIB }),
      budgetMs: 300_000,
    }),
    FULL ? 600_000 : 120_000,
  );
  check(id, findings);
});

afterAll(async () => {
  const id = "close";
  if (lane) check(id, await lane.close());
}, 120_000);
