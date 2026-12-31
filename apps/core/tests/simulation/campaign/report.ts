import path from "node:path";
import type { CaseFile } from "../engine/case-file";
import { causesOf } from "./findings";
import type { CampaignSettings, CampaignState, CampaignStore, Finding, Variant } from "./state";

const STEPS_SHOWN = 40;
const CONDITIONS_SHOWN = 8;

function table(rows: readonly (readonly [string, string | number])[]): string {
  const lines = rows.map(
    ([name, value]) =>
      `| ${name} | ${typeof value === "number" ? value.toLocaleString("en") : value} |`,
  );
  return ["| Result | Count |", "| --- | ---: |", ...lines].join("\n");
}

function clock(ms: number): string {
  const text = (value: number, digits = 2) => String(value).padStart(digits, "0");
  const seconds = Math.floor(ms / 1_000);
  return `${text(Math.floor(seconds / 3_600))}:${text(Math.floor(seconds / 60) % 60)}:${text(seconds % 60)}.${text(ms % 1_000, 3)}`;
}

/** The events of the smallest example, without answers that only follow from the line before. */
async function steps(file: string): Promise<string[]> {
  // Without its checks, because a report outlives the version of the simulator that can replay its cases.
  const { observed } = (await Bun.file(file).json()) as CaseFile;
  const lines = (observed.trace ?? []).map((line) => {
    const space = line.indexOf(" ");
    return { at: Number(line.slice(0, space)), event: line.slice(space + 1) };
  });
  const shown = lines.filter(({ event }) => !event.endsWith(" executed"));
  const head = shown.slice(0, STEPS_SHOWN);
  const text = head.map(({ at, event }, index) => `${index + 1}. ${clock(at)} ${event}`);
  if (shown.length > head.length) {
    text.push(`${head.length + 1}. ${shown.length - head.length} more events`);
  }
  return text;
}

async function describe(
  store: CampaignStore,
  finding: Finding,
  settings: CampaignSettings,
): Promise<string> {
  const lines = [
    `### ${finding.id} ${finding.key}`,
    "",
    finding.detail,
    "",
    `- Status: ${finding.triage}${finding.confirmed ? ", confirmed on the real implementation" : ""}`,
    ...(finding.note ? [`- Note: ${finding.note}`] : []),
    `- Occurrences: ${finding.occurrences.toLocaleString("en")}`,
    ...causes(finding),
  ];
  const smallest = finding.variants.toSorted((a, b) => a.decisions - b.decisions)[0];
  if (!smallest) return lines.join("\n");
  const smallestFile = path.join(store.directory, smallest.file);
  lines.push(
    `- Original case: ${smallest.originalDecisions} decisions, ${smallest.originalEvents} events`,
    `- Smallest case: ${smallest.decisions} decisions, replayed in ${smallest.replayMs} ms`,
    `- Replay on this checkout: \`bun run fuzz:replay ${smallestFile}\``,
    `- Replay on the original build: \`bun run --cwd ${settings.root} fuzz:replay ${smallestFile} --strict\``,
    "",
    ...(await steps(smallestFile)),
  );
  if (finding.variants.length > 1) {
    lines.push("", "Other ways to reach it:", "");
    for (const variant of finding.variants) {
      if (variant === smallest) continue;
      const cause = variant.cause ? `, ${variant.cause}` : "";
      lines.push(
        `- ${conditionsOf(variant)}${cause} (${variant.occurrences}): \`${variant.file}\``,
      );
    }
  }
  return lines.join("\n");
}

function countOfCauses(findings: readonly Finding[]): [string, number][] {
  const counts = findings.map((finding) => causesOf(finding).length);
  if (counts.every((count) => count === 0)) return [];
  return [
    ["Causes told apart in them", counts.reduce((sum, count) => sum + Math.max(1, count), 0)],
  ];
}

/** One example of each cause, because a second bug can fail the same check. */
function causes(finding: Finding): string[] {
  const found = causesOf(finding);
  if (found.length === 0) return [];
  return [
    `- Causes told apart: ${found.length}, by the last fault and the logs after it`,
    ...found.map((cause) => {
      const examples = finding.variants.filter((variant) => variant.cause === cause);
      const { file } = examples.reduce((a, b) => (b.decisions < a.decisions ? b : a));
      return `  - ${cause}: \`${file}\``;
    }),
  ];
}

function conditionsOf({ conditions }: Variant): string {
  if (conditions.length === 0) return "only the order of events";
  const more = conditions.length - CONDITIONS_SHOWN;
  const shown = conditions.slice(0, CONDITIONS_SHOWN).join(", ");
  return more > 0 ? `${shown} and ${more} more` : shown;
}

export async function report(store: CampaignStore, state: CampaignState): Promise<string> {
  const settings = await store.settings();
  const { totals, findings } = state;
  const suspected = findings.filter((finding) => finding.kind === "violation");
  const count = (matches: (finding: Finding) => boolean) => findings.filter(matches).length;
  const features = state.features
    ? Object.values(state.features).map((list) => list.length)
    : Object.values(state.corpora).map(({ hits }) => hits.length);
  const faults = Object.entries(totals.faults)
    .toSorted(([, a], [, b]) => b - a)
    .map(([kind, times]) => `${kind} ${times.toLocaleString("en")}`)
    .join(", ");
  const parts = [
    `# Campaign ${settings.id}`,
    `Revision ${settings.revision}, seed ${settings.seed}, Bun ${settings.bun}, simulator ${settings.simulator}. ` +
      `Scenarios: ${settings.scenarios.join(", ")}. ${(totals.hostMs / 3_600_000).toFixed(2)} hours of work.`,
    table([
      ["Executions", totals.cases],
      ["Incomplete cases", totals.incomplete],
      ["Cases run twice to compare", totals.repeated],
      ["Simulated days", Number((totals.virtualMs / 86_400_000).toFixed(1))],
      ["Crashes", totals.crashes],
      ["Distinct features", features.reduce((sum, count) => sum + count, 0)],
      ["Invariant violations", totals.violations],
      ["Distinct findings", findings.length],
      ...countOfCauses(findings),
      ["Reproduced and minimized", count((finding) => finding.variants.length > 0)],
      ["Confirmed on the real implementation", count((finding) => finding.confirmed)],
      ["Known before this campaign", count((finding) => finding.triage === "known")],
      ["Suspected harness defects", count((finding) => finding.triage === "harness")],
      ["Infrastructure failures", count((finding) => finding.triage === "infrastructure")],
      ["Awaiting investigation", count((finding) => finding.triage === "awaiting investigation")],
    ]),
    `Deviations chosen: ${faults || "none"}.`,
    ...Object.entries(state.halted).map(
      ([scenario, reason]) => `**Coverage of ${scenario} is incomplete.** ${reason}`,
    ),
  ];
  const order = [...suspected, ...findings.filter((finding) => finding.kind !== "violation")];
  for (const finding of order) parts.push(await describe(store, finding, settings));
  return `${parts.join("\n\n")}\n`;
}
