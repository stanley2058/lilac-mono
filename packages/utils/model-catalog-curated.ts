import { decodeCuratedCatalog, type CuratedCatalog } from "./model-catalog-curation";
import bundled from "./model-catalog-curated.v1.json";

/**
 * `model-catalog-curated.v1.json` names the models Lilac presents as current, plus values models.dev
 * lacks or gets wrong. Running installs fetch it from `main`, so a push to GitHub publishes it. At a
 * launch, run `bun run build:model-catalog`, edit the file from its report, set `reviewed` to that
 * day, and raise `revision`.
 *
 * Values there win over models.dev. `inherit` only fills what both lack, so a new model can borrow
 * its predecessor's values until models.dev lists it. An entry also applies to the same model on
 * `codex`, `claude-code`, `openrouter` and `vercel`.
 *
 * Installs skip entries they cannot read. A change that would make an old install misread the file
 * needs a `v2` file, with `v1` left in place.
 */
export const curatedCatalog: CuratedCatalog = decodeCuratedCatalog(bundled) ?? {
  revision: 0,
  reviewed: "",
  models: {},
};

export const CURATED_CATALOG_URL =
  "https://raw.githubusercontent.com/stanley2058/lilac-mono/main/packages/utils/model-catalog-curated.v1.json";
