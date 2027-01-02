import { valueOf } from "./answers";
import { kitOf, last, type Kit } from "./kits";
import { server, type Maker } from "./plan";

export const CONFIG_FILE = "core-config.yaml";
/** Everything else in it stays what it is, also its comment. */
export const CONFIG_COMMENT = "# Kept by every edit.";
export const MODEL = "openai/simulated";

export type Patched = {
  readonly written: boolean;
  readonly changed: boolean;
  readonly revision: string;
  readonly previousRevision: string;
};

/** The entry of the file that a call makes, so that the file tells which calls had an effect. */
export function entryOf(id: string): string {
  return id.replace(/\W+/gu, "-");
}

const patch =
  (more: object = {}): Maker =>
  (id) =>
    server("config.patch", {
      file: "core",
      operations: [{ op: "set", path: `models.def.${entryOf(id)}`, value: { model: MODEL } }],
      ...more,
    });
const describe =
  (path: string): Maker =>
  () =>
    server("config.describe", { file: "core", path });

/** What an agent does to the configuration of Lilac, which other agents change at the same time. */
export function configKit(): Kit {
  return kitOf({
    "edits-settings": [() => [patch()]],
    "edits-settings-twice-at-once": [() => [patch(), patch()]],
    "reads-then-edits-settings": [
      () => [describe("models.def")],
      (done) => {
        const expectedRevision = valueOf<Patched>(last(done))?.revision;
        return expectedRevision ? [patch({ expectedRevision })] : [];
      },
      () => [describe("models.def")],
    ],
    "previews-then-edits-settings": [
      () => [patch({ dryRun: true })],
      (done) => {
        const expectedRevision = valueOf<Patched>(last(done))?.previousRevision;
        return expectedRevision ? [patch({ expectedRevision })] : [];
      },
    ],
    "edits-settings-wrongly": [
      () => [
        (id) =>
          server("config.patch", {
            file: "core",
            operations: [
              { op: "set", path: `models.def.${entryOf(id)}`, value: { model: MODEL } },
              { op: "set", path: "models.nothing", value: 1 },
            ],
          }),
      ],
    ],
  });
}
