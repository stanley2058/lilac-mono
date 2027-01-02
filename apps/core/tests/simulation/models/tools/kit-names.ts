import type { Kit } from "./kits";
import { configKit } from "./plan-config";
import { lookupKit, type IdOf } from "./plan-lookup";
import { mediaKit, type Attached } from "./plan-media";
import { surfaceKit } from "./plan-surface";
import { webKit } from "./plan-web";

/** What the agent of a case does with its tools. The first one works on files and runs commands, as all do a little. */
export const KITS = ["files", "surface", "lookup", "config", "web", "media", "questions"] as const;
export type KitName = (typeof KITS)[number];

export function kitNamed(
  name: KitName,
  known: { readonly idOf: IdOf; readonly attached: () => Attached | undefined },
): Kit | undefined {
  switch (name) {
    // Its model asks its user in some of the steps of the first kit.
    case "questions":
    case "files":
      return undefined;
    case "surface":
      return surfaceKit();
    case "lookup":
      return lookupKit(known.idOf);
    case "config":
      return configKit();
    case "web":
      return webKit();
    case "media":
      return mediaKit(known.attached);
  }
}
