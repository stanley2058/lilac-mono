import { valueOf } from "./answers";
import { kitOf, last, type Kit, type Stage } from "./kits";
import { server, type Maker } from "./plan";
import { PAGE } from "./plan-surface";
import type { PromptedCall } from "./prompt";

/** So short that the texts of users need several reads. */
const PIECE = 12;
const PIECES = 4;
const PAGES = 3;
export const SKILL = "counting";
/** More than two pages of the catalog, whose pages have 20. */
export const CATALOG_MODELS = 45;
export const CATALOG_SEARCH = "listed-";

const FIND_CATALOG = { query: "select:model_catalog", max_results: 5 };

type ContextPage = {
  readonly before?: string;
  readonly after?: string;
  readonly items: ReadonlyArray<{ readonly id: string; readonly nextTextOffset?: number }>;
};
type CatalogPage = { readonly omittedModels: number };
/** Discord's ID for a name of the simulation. */
export type IdOf = (name: string) => string;

const context = (input: object): Maker => {
  return () => ({ toolName: "context", input });
};
/** The same read again, from a place that its result names. */
const again =
  (pick: (page: Partial<ContextPage>) => object | undefined): Stage =>
  (done) => {
    const cursor = pick(valueOf<ContextPage>(last(done)) ?? {});
    return cursor ? [context({ ...(done[0]!.input as object), ...cursor })] : [];
  };
const older = again(({ before }) => (before ? { before } : undefined));
const newer = again(({ after }) => (after ? { after } : undefined));
const nextPiece: Stage = (done) => {
  const offset = valueOf<ContextPage>(last(done))?.items?.at(-1)?.nextTextOffset;
  return offset ? [context({ ...(done[0]!.input as object), textOffset: offset })] : [];
};
const times = (count: number, stage: Stage): readonly Stage[] =>
  Array.from({ length: count }, () => stage);

/** The names in an ID of a call: `channel-1/message-1/tool-1/2`. */
function placeOf(id: string, idOf: IdOf): { readonly channel: string; readonly message: string } {
  const [channel = "", message = ""] = id.split("/");
  return { channel: idOf(channel), message: idOf(message) };
}

const catalogPage = (done: readonly PromptedCall[]): readonly Maker[] => {
  const pages = done.slice(1);
  const omitted = pages.length === 0 ? 1 : valueOf<CatalogPage>(last(pages))?.omittedModels;
  const input = { search: CATALOG_SEARCH, offset: 20 * pages.length };
  return omitted ? [() => ({ toolName: "model_catalog", input })] : [];
};

/** What an agent does to learn of earlier conversations, and of what it could use. */
export function lookupKit(idOf: IdOf): Kit {
  return kitOf(
    {
      "reads-its-channel": [
        () => [
          (id) =>
            context({
              action: "read",
              ref: `discord:${placeOf(id, idOf).channel}`,
              limit: PAGE,
            })(id),
        ],
        ...times(PAGES, older),
        newer,
      ],
      "reads-its-thread": [
        () => [
          (id) => {
            const { channel, message } = placeOf(id, idOf);
            const ref = `discord:${channel}:${message}`;
            return context({ action: "read", ref, limit: 2 })(id);
          },
        ],
        ...times(PAGES, older),
      ],
      "reads-a-message-in-pieces": [
        () => [
          (id) => {
            const { channel, message } = placeOf(id, idOf);
            const ref = `discord:${channel}#${message}`;
            return context({ action: "read", ref, textOffset: 0, maxCharsPerItem: PIECE })(id);
          },
        ],
        ...times(PIECES, nextPiece),
      ],
      "asks-for-hidden-activity": [
        () => [
          (id) =>
            context({
              action: "read",
              ref: `discord:${placeOf(id, idOf).channel}`,
              view: "activity",
            })(id),
        ],
      ],
      "searches-its-channel": [
        () => [
          (id) =>
            context({
              action: "search",
              query: "message",
              in: `discord:${placeOf(id, idOf).channel}`,
              maxCharsPerItem: 40,
            })(id),
        ],
      ],
      "searches-everywhere": [
        () => [context({ action: "search", query: "message", client: "discord", limit: 2 })],
      ],
      "searches-by-topic": [() => [context({ action: "search", about: "What users wrote" })]],
      "lists-models": [
        () => [() => ({ toolName: "find_tools", input: FIND_CATALOG })],
        ...times(4, catalogPage),
      ],
      "uses-a-skill": [
        () => [() => server("skills.list", {})],
        () => [() => server("skills.read", { name: SKILL })],
      ],
    },
    ["lists-context", "sends-a-message", "runs-slow"],
  );
}
