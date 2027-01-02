import { afterEach, beforeEach, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { plantFiles, readPlant, runPlants, type Plant } from "./campaign/plants";
import { WorkerPool } from "./campaign/pool";
import { seededRandom } from "./engine/decisions";
import { scenarioNamed, scenarioNames } from "./scenarios";

const PRODUCT = `export const isCorrect = true;
export const isStable = true;
`;
/** A worker that runs no scenario. Its product is one file, and each fourth case looks at it. */
const WORKER = `import { isCorrect, isStable } from "../../../../../product";
const fails = (operation) => ({ kind: "violation", violation: { invariant: "is", operation, detail: "" } });
const outcomeOf = (index, forced) => {
  if (forced?.place === "nowhere") return { kind: "passed" };
  if (index % 4 !== 3) return { kind: "passed" };
  if (!isStable) return { kind: "defect", detail: "broken" };
  return isCorrect ? { kind: "passed" } : fails("correct");
};
process.on("message", ({ jobs }) => {
  for (const { index, forced } of jobs) {
    process.send({ kind: "started", index });
    process.send({ kind: "case", index, report: { outcome: outcomeOf(index, forced), decisions: {} } });
    process.send({ kind: "done", index });
  }
});
process.send({ kind: "ready" });
`;

function patch(header: string, name: string): string {
  const other =
    name === "isCorrect" ? " export const isStable = true;" : " export const isCorrect = true;";
  const lines = [`-export const ${name} = true;`, `+export const ${name} = false;`];
  const body = name === "isCorrect" ? [...lines, other] : [other, ...lines];
  return `${header}\ndiff --git a/product.ts b/product.ts\n--- a/product.ts\n+++ b/product.ts\n@@ -1,2 +1,2 @@\n${body.join("\n")}\n`;
}

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "lilac-plants-"));
});
afterEach(() => rm(directory, { recursive: true, force: true }));

async function run(product: string, patches: Readonly<Record<string, string>>) {
  const control = path.join(directory, "control");
  const plants = path.join(directory, "plants");
  await Bun.write(path.join(control, "product.ts"), product);
  await Bun.write(path.join(control, "apps/core/tests/simulation/campaign/worker.ts"), WORKER);
  await mkdir(plants, { recursive: true });
  for (const [name, text] of Object.entries(patches)) {
    await Bun.write(path.join(plants, `${name}.patch`), text);
  }
  const lines: string[] = [];
  const isGood = await runPlants({
    plants: await Promise.all((await plantFiles(plants, [])).map(readPlant)),
    control,
    copies: path.join(directory, "copies"),
    copy: (copy) => cp(control, copy, { recursive: true }),
    pools: (root) => new WorkerPool(root, 2, directory),
    log: (line) => lines.push(line),
  });
  return { isGood, lines };
}

const HEADER = "scenario: any\ncases: 40";
const MISSED = `${HEADER}\nexpected: missed`;
const HARMLESS = patch(HEADER, "isCorrect").replace("= false;", "= true; // same");
/** The workers have the lowest priority, so they hardly run while the machine is busy with other work. */
const TIMEOUT_MS = 30_000;

test(
  "a plant is caught only by a check that passes without it",
  async () => {
    const good = await run(PRODUCT, {
      caught: patch(HEADER, "isCorrect"),
      "no-longer-missed": patch(MISSED, "isCorrect"),
      "still-missed": patch(MISSED, "isStable"),
    });
    expect(good.lines).toEqual([
      "caught: caught by any/is/correct, after 4 of 40 cases",
      'no-longer-missed: caught by any/is/correct, after 4 of 40 cases. Remove its line "expected: missed"',
      "still-missed: missed, as expected, 40 cases",
      "  no check, but any/defect/broken in case 4",
    ]);
    expect(good.isGood).toBe(true);
  },
  TIMEOUT_MS,
);

test(
  "a missed plant, one that does not apply, and a failure without a plant are errors",
  async () => {
    const missed = await run(PRODUCT, { missed: HARMLESS });
    expect(missed.lines.at(-1)).toBe("missed: MISSED, 40 cases");
    expect(missed.isGood).toBe(false);

    const stale = await run(PRODUCT, {
      stale: patch(MISSED, "isCorrect").replace("isCorrect = true", "isRenamed = true"),
    });
    expect(stale.lines).toContainEqual(expect.stringContaining("stale: DOES NOT APPLY"));
    expect(stale.isGood).toBe(false);

    const old = await run(PRODUCT.replace("isCorrect = true", "isCorrect = false"), {
      unseen: HARMLESS.replaceAll("isCorrect = true", "isCorrect = false"),
    });
    expect(old.lines.slice(-2)).toEqual([
      "unseen: MISSED, 40 cases",
      "  any/is/correct FAILS without the plant too, in case 4",
    ]);
    expect(old.isGood).toBe(false);
  },
  TIMEOUT_MS,
);

test(
  "a plant names the parameters of its cases",
  async () => {
    const { lines } = await run(PRODUCT, {
      elsewhere: patch(`${HEADER}\nparameters: place=nowhere, count=2`, "isCorrect"),
      here: patch(`${HEADER}\nparameters: place=here`, "isCorrect"),
    });
    expect(lines).toEqual([
      "elsewhere: MISSED, 40 cases",
      "here: caught by any/is/correct, after 4 of 40 cases",
    ]);
  },
  TIMEOUT_MS,
);

test("every plant of the repository can be read", async () => {
  const plants: Plant[] = await Promise.all(
    (await plantFiles(path.join(import.meta.dir, "plants"), [])).map(readPlant),
  );
  expect(plants.length).toBeGreaterThan(0);
  for (const { name, scenario, parameters } of plants) {
    expect(scenarioNames()).toContain(scenario);
    // The worker applies overrides after conductFor has picked a model for the original extra.
    if (scenario === "core" && parameters.extra === "tools")
      expect(parameters.conduct, name).toBe("plain");
    // Some parameters are drawn only with others.
    const drawn = new Set(
      Array.from({ length: 200 }, (_, seed) =>
        Object.keys(scenarioNamed(scenario).parameters(seededRandom(seed))),
      ).flat(),
    );
    for (const parameter of Object.keys(parameters)) expect(drawn, name).toContain(parameter);
  }
});
