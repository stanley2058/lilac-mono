import type { Domain } from "../../engine/decisions";

/** As `surface.router.sessionModes.*.safetyMode` has it. */
export type SafetyMode = "trusted" | "restricted";
/** By the name of a channel. Those that are missing have no setting, and Core trusts them. */
export type Safety = Readonly<Record<string, SafetyMode>>;

/** `mixed` restricts one channel beside trusted ones, and somebody edits the setting with `changes`. */
export const SAFETIES = ["trusted", "restricted", "mixed", "changes"] as const;
const FIRST: Domain = ["restricted", "trusted"];

/** What the configuration of a case begins with. */
export function firstSafety(
  plan: string,
  channels: number,
  choose: (key: string, domain: Domain) => unknown,
): Safety | undefined {
  const all = (mode: SafetyMode): Safety =>
    Object.fromEntries(
      Array.from({ length: channels }, (_, index) => [`channel-${index + 1}`, mode]),
    );
  switch (plan) {
    case "restricted":
      return all("restricted");
    case "mixed":
      return { "channel-1": "restricted" };
    case "changes":
      return all(choose("safety:first", FIRST) as SafetyMode);
    default:
      return undefined;
  }
}

export function opposite(safety: Safety): Safety {
  return Object.fromEntries(
    Object.entries(safety).map(([channel, mode]) => [
      channel,
      mode === "trusted" ? "restricted" : "trusted",
    ]),
  );
}
