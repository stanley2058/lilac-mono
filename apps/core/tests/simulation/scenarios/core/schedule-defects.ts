import type { ModelCall } from "../../models/language-model";
import { SCHEDULED_RUN } from "../../models/schedule-rows";
import { NOT_TRIED } from "../../models/schedules";
import type { Request } from "./state";

/** Defects of production that are reported and not yet fixed. Each of these goes away with its defect. */

/**
 * When a message and a scheduled run steer a request together, one prompt message has both, and `sectionKey` of
 * discord-input.ts takes the run for a part of the message. So history does not see that the stored turn has the
 * message, and gives it once more.
 */
export function isGluedToARun({ texts }: ModelCall, name: string): boolean {
  return texts.some((text) => {
    const messageAt = text.search(new RegExp(String.raw`${name}(?!\d)`, "u"));
    return messageAt >= 0 && SCHEDULED_RUN.test(text.slice(messageAt).split("<LILAC_META")[0]!);
  });
}

/**
 * `canRunCommands` in packages/surface-native/src/runtime.ts says no when the database fails, as for a user who may not
 * run commands. So `#check` of schedule-service.ts counts a check as failed without a try, and tells the agent that its
 * conversation can no longer run commands.
 */
export function isFailedWithoutATry(verdict: string): boolean {
  return verdict === NOT_TRIED;
}

/**
 * A request whose stored row is damaged before it is published ends. `#settleFailedPreparation` of coordinator.ts then
 * refuses the same run each time, although it will never have another request, so the schedule tries for nothing. For the
 * wake of the heartbeat itself, KNOWN-LIMITS.md has this.
 */
export function isRefusedForGood({ outcome }: Pick<Request, "outcome">): boolean {
  return outcome?.code === "record-damaged";
}
