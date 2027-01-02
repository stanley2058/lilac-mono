import type { ToolAgent } from "../../models/tools/agent";
import { valueOf } from "../../models/tools/answers";
import { CATALOG_MODELS, SKILL } from "../../models/tools/plan-lookup";
import type { Check, CoreState } from "./state";
import { isNotLoaded, newAnswers, serverUseOf, type ToolAnswer } from "./tool-answers";

/** `offset + 20` in local-tools.ts */
const CATALOG_PAGE = 20;

type Found = { readonly matches: ReadonlyArray<{ readonly name: string }> };
type Catalog = {
  readonly models: ReadonlyArray<{ readonly id: string }>;
  readonly omittedModels: number;
};
type Skills = { readonly skills: ReadonlyArray<{ readonly name: string }> };
type Match = { readonly snippet: string; readonly ref: string };

/** The lists that an agent chooses from are whole, and a search gives what it was asked for. */
export function toolCatalogChecks({ simulation, chat }: CoreState, agent: ToolAgent): Check {
  const answers = newAnswers(agent);
  /** By step, the page that each model was on. A step asks again for a page that an interruption took. */
  const listed = new Map<string, Map<string, number>>();

  const violate = (invariant: string, { asked, call }: ToolAnswer, detail: string): void =>
    simulation.violation({
      invariant,
      operation: asked.kind,
      detail: `${asked.id}: ${detail}, and the result is ${chat.named(call.output!).slice(0, 1_000)}`,
    });

  const requireCatalog = (answer: ToolAnswer): void => {
    const { models = [], omittedModels = 0 } = valueOf<Catalog>(answer.call) ?? {};
    const offset = Number(Reflect.get(answer.asked.input, "offset"));
    const step = answer.asked.id.slice(0, answer.asked.id.lastIndexOf("/"));
    const seen = listed.get(step) ?? new Map<string, number>();
    listed.set(step, seen);
    const left = CATALOG_MODELS - offset;
    const isWhole =
      models.length === Math.min(CATALOG_PAGE, left) &&
      omittedModels === Math.max(0, left - CATALOG_PAGE);
    if (!isWhole) violate("catalog-is-whole", answer, `${left} models are left`);
    for (const { id } of models) {
      if ((seen.get(id) ?? offset) !== offset)
        violate("catalog-is-whole", answer, `${id} was on a page before`);
      seen.set(id, offset);
    }
  };

  /** Each match has a word of the query, and comes from the channel that the query names. */
  const requireMatches = (answer: ToolAnswer): void => {
    const { in: channel } = answer.asked.input as { readonly in?: string };
    const { items = [] } = valueOf<{ items: readonly Match[] }>(answer.call) ?? {};
    const wrong = items.find(
      ({ ref, snippet }) =>
        !snippet.toLowerCase().includes("message") || (channel && !ref.startsWith(`${channel}#`)),
    );
    if (wrong) violate("search-finds-its-words", answer, `${wrong.ref} says ${wrong.snippet}`);
  };

  const requireAnswer = (answer: ToolAnswer): void => {
    const { asked, call } = answer;
    if (asked.toolName === "find_tools") {
      const names = valueOf<Found>(call)?.matches?.map(({ name }) => name);
      if (names?.join() !== "model_catalog")
        violate("deferred-tool-is-found", answer, "The agent has the tool model_catalog");
      return;
    }
    if (asked.toolName === "model_catalog")
      return isNotLoaded(answer) ? undefined : requireCatalog(answer);
    if (asked.toolName === "context") {
      if (Reflect.get(asked.input, "action") === "search") requireMatches(answer);
      return;
    }
    const use = serverUseOf(asked)?.callable;
    if (use === "skills.list") {
      const { skills } = valueOf<Skills>(call) ?? {};
      if (skills?.some(({ name }) => name === SKILL) === false)
        violate("skill-is-listed", answer, `There is the skill ${SKILL}`);
    }
    if (
      use === "skills.read" &&
      !valueOf<{ content: string }>(call)?.content?.includes("one by one")
    )
      violate("skill-is-listed", answer, `There is the skill ${SKILL}`);
  };

  return {
    check() {
      for (const answer of answers()) if (answer.said.kind !== "nothing") requireAnswer(answer);
    },
  };
}
