import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { AGENT_MODEL } from "../../models/core-settings";
import type { ToolAgent } from "../../models/tools/agent";
import { saidBy, valueOf } from "../../models/tools/answers";
import {
  CONFIG_COMMENT,
  CONFIG_FILE,
  entryOf,
  MODEL,
  type Patched,
} from "../../models/tools/plan-config";
import type { AskedCall } from "../../models/tools/steps";
import type { Check, CoreState } from "./state";
import { newAnswers, serverUseOf, type ToolAnswer } from "./tool-answers";

/** `writeFileAtomic` in packages/utils/atomic-file.ts names its file so. */
const TEMPORARY = /^\.core-config\.yaml\..*\.tmp$/u;

type Entries = Readonly<Record<string, { readonly model: string }>>;
type Document = { readonly models: { readonly def?: Entries } };
type Described = { readonly revision: string; readonly current?: Entries };

/** Each edit of the configuration is there as a whole or not at all, and none takes another one away. */
export function toolConfigChecks({ simulation, directory }: CoreState, agent: ToolAgent): Check {
  const answers = newAnswers(agent);
  /** The entries that a result has promised, with the event in which the model read that. */
  const promised = new Map<string, number>();
  /** All that the file has ever had. */
  const known = new Set<string>();
  let lastText = "";
  let checked = 0;

  const violate = (invariant: string, operation: string, detail: string): void =>
    simulation.violation({ invariant, operation, detail });

  const patches = (): readonly AskedCall[] =>
    [...agent.steps.asked.values()].filter(
      (asked) => serverUseOf(asked)?.callable === "config.patch",
    );

  const read = (text: string): Entries => {
    let document: Document | undefined;
    try {
      document = Bun.YAML.parse(text) as Document;
    } catch {
      // Judged below, as a file without its comment is.
    }
    if (!document?.models || !text.includes(CONFIG_COMMENT))
      violate("settings-are-whole", "config.patch", `The file says ${JSON.stringify(text)}`);
    return document!.models.def ?? {};
  };

  const requireEntries = (entries: Entries): void => {
    for (const entry of new Set([...known, ...promised.keys()])) {
      if (entries[entry]?.model === MODEL) continue;
      violate("settings-keep-edits", "config.patch", `${entry} is not in the file any more`);
    }
    const changing = patches().filter(
      ({ input, kind }) =>
        kind !== "edits-settings-wrongly" &&
        serverUseOf({ input, toolName: "bash" } as AskedCall)!.input.dryRun !== true,
    );
    const allowed = new Set(changing.map(({ id }) => entryOf(id)));
    for (const entry of Object.keys(entries)) {
      known.add(entry);
      if (entry !== AGENT_MODEL && !allowed.has(entry))
        violate("settings-have-only-edits", "config.patch", `Nobody asked for ${entry}`);
    }
  };

  const requireAnswer = ({ asked, call, said }: ToolAnswer): void => {
    const entry = entryOf(asked.id);
    const patched = valueOf<Patched>(call);
    if (patched?.written) promised.set(entry, simulation.executed);
    const expected = serverUseOf(asked)?.input.expectedRevision;
    if (patched?.written && expected !== undefined && patched.previousRevision !== expected)
      violate("stale-edit-is-refused", asked.kind, `${asked.id} has changed a newer file`);
    if (said.kind === "error" && said.text.includes("changed since") && known.has(entry))
      violate("refused-edit-changes-nothing", asked.kind, `The file has ${entry}: ${said.text}`);
  };

  /** The model asks after it has read the result of an edit. */
  const requireDescribed = ({ asked, call }: ToolAnswer): void => {
    const shown = valueOf<Described>(call);
    if (!shown?.current) return;
    const edits = [...promised].filter(([, since]) => since <= asked.askedIn);
    const missing = edits.find(([entry]) => !shown.current![entry]);
    if (missing)
      violate("agent-sees-its-change", asked.kind, `${asked.id} does not show ${missing[0]}`);
  };

  /** A write that the end of a life has cut off leaves its file. Every other one takes it away. */
  const requireTidy = (): void => {
    const left = readdirSync(directory).filter((name) => TEMPORARY.test(name));
    if (left.length === 0) return;
    // A command whose runner is lost says nothing, and the edit that it asked for goes on.
    const ended = new Set(
      agent.prompts.flatMap(({ calls }) =>
        calls.filter((call) => saidBy(call).kind !== "nothing").map(({ id }) => id),
      ),
    );
    const writers = patches().filter(({ id, generation }) => !generation.alive || !ended.has(id));
    if (left.length > writers.length)
      violate("no-temporary-file-stays", "config.patch", `${left} and no edit runs`);
  };

  return {
    check() {
      const text = readFileSync(path.join(directory, CONFIG_FILE), "utf8");
      const isNew = text !== lastText;
      lastText = text;
      const found = [...answers()];
      found.forEach(requireAnswer);
      if (isNew || found.length > 0) requireEntries(read(text));
      for (const answer of found)
        if (serverUseOf(answer.asked)?.callable === "config.describe") requireDescribed(answer);
      if (checked === agent.prompts.length) return;
      checked = agent.prompts.length;
      requireTidy();
    },
  };
}
